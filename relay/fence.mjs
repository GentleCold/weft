// Manage one host-scoped block rule. Never replace a zone's ruleset.
import { readAuthConfigFile } from "@cloudflare/workers-auth/cf";

const phase = "http_request_firewall_custom";
const start = (prefix) => 'starts_with(http.request.uri.path, "/' + prefix + '/")';
const host = (domain) => '(lower(http.host) eq "' + domain + '" and not ';
const fence = (domain, prefix) => host(domain) + start(prefix) + ")";
const dual = (domain, old, prefix) => host(domain) + "(" + start(old) + " or " + start(prefix) + "))";

// cf deploy manages triggers, but cf has no command to list a zone's
// routes. Use the same named OAuth profile for this read-only API call.
export async function routes(zone, profile) {
  const token = readAuthConfigFile(profile)?.oauth_token;
  if (!token || !/^[0-9a-f]{32}$/.test(zone)) throw new Error("Check the deployment profile and zone.");
  const res = await fetch("https://api.cloudflare.com/client/v4/zones/" + zone + "/workers/routes", {
    headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  const data = await res.json();
  if (!res.ok || !data.success || !Array.isArray(data.result) || data.result_info?.total_pages > 1) {
    throw new Error("Could not verify zone routes. Grant workers-routes.read.");
  }
  return data.result;
}

export async function prepareFence({ cf, list, account, domain, name, prefix, workers, alongside, finish, migrating, readRoutes }) {
  const zone = list("zones", "list")
    .filter((z) => z.account.id === account && z.status === "active" && domain.endsWith("." + z.name))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (!zone) throw new Error("Choose a subdomain of an active zone in this account.");
  const scope = ["--zone", zone.id];
  const checkOwner = async (all, deployed) => {
    const owner = all.find((w) => w.references?.domains?.some((d) => d.hostname === domain));
    if ((owner || alongside || deployed || finish) && (owner?.name !== (alongside || name) || name === alongside)) {
      throw new Error("Check which Worker owns the custom domain. Preserve --alongside while staging.");
    }
    const dns = cf(["dns", "records", "list", ...scope, "--name", domain]);
    if ((owner && !dns.length) || dns.some((r) => !owner?.references.domains.some((d) =>
      d.hostname === domain && d.id === r.meta?.origin_worker_id))) {
      throw new Error("Unexpected DNS records. Choose an unused subdomain.");
    }
    if (!owner) {
      let suffix = domain;
      while (suffix !== zone.name) {
        suffix = suffix.slice(suffix.indexOf(".") + 1);
        if (cf(["dns", "records", "list", ...scope, "--name", "*." + suffix]).length) {
          throw new Error("A wildcard DNS record may serve this hostname. Check the zone before deploying.");
        }
      }
    }
    const matching = (await readRoutes(zone.id)).filter(({ pattern, script }) => {
      const hostname = pattern.replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
      return script === name || (hostname.startsWith("*") ? domain.endsWith(hostname.slice(1)) : hostname === domain);
    });
    const allowed = domain + "/" + prefix + "/*";
    if (matching.some((r) => r.pattern !== allowed || r.script !== name) ||
        (deployed && matching.length !== Number(!!alongside))) {
      throw new Error("Unexpected Worker route. Check the zone before changing this domain.");
    }
    if (matching.length && !alongside && !finish) {
      throw new Error("Keep --alongside or explicitly use --finish after moving the custom domain.");
    }
  };
  await checkOwner(workers, false);

  const read = () => cf(["rulesets", "entrypoint", "get", phase, ...scope]);
  const sets = cf(["rulesets", "list", ...scope, "--per-page", "50"]);
  const exists = sets.some((r) => r.phase === phase && r.kind === "zone");
  // cf lists at most 50 sets and does not return a cursor. A full
  // page requires a direct lookup, never a speculative create.
  const set = exists || sets.length === 50 ? read() : null;
  const ref = "weft_" + name.replaceAll("-", "_") + "_fence";
  const rules = set?.rules ?? [];
  // Cloudflare does not allow changing the reference of an existing
  // rule. Adopt a legacy room fence by exact shape, then keep its ref.
  const description = "Weft Hub access fence (" + name + ")";
  const owned = rules.filter((r) => r.ref === ref || r.description === description);
  if (owned.length > 1) throw new Error("More than one WAF rule identifies this Worker.");
  const managed = owned[0];
  const related = rules.filter((r) => r.enabled && r.action === "block" &&
    r.expression.toLowerCase().includes('"' + domain + '"') && r.expression.includes("http.request.uri.path"));
  if (related.length > 1 || (related.length && !alongside && related[0] !== managed)) {
    throw new Error("Check conflicting WAF path rules for this hostname before deploying.");
  }
  const single = fence(domain, prefix);
  let previous = managed;
  let expression = single;
  const oldRoom = (r) => r.expression.match(/"\/([0-9a-f]{32})\/"/)?.[1];
  if (alongside) {
    const candidates = rules.filter((r) => {
      const old = oldRoom(r);
      return old && old !== prefix && r.action === "block" && r.enabled &&
        ((!managed && r.expression === fence(domain, old)) ||
          (managed?.id === r.id && r.expression === dual(domain, old, prefix)));
    });
    if (candidates.length !== 1) throw new Error("Expected one existing Weft room fence for the legacy domain.");
    previous = candidates[0];
    expression = dual(domain, oldRoom(previous), prefix);
  } else if (managed && (!managed.enabled || managed.action !== "block" ||
      (managed.expression !== single && (!finish || !oldRoom(managed) ||
          managed.expression !== dual(domain, oldRoom(managed), prefix))))) {
    throw new Error("The managed rule has changed. Review its host and expression.");
  }
  const rule = { ref: previous?.ref || ref, description, action: "block", expression, enabled: true };
  const matches = (r) => r?.ref === rule.ref && r.description === description && r.enabled && r.action === "block" && r.expression === expression;
  const verify = () => {
    if (!read().rules.some(matches)) throw new Error("The Weft WAF rule could not be verified.");
  };
  let widened = false;
  const apply = () => {
    if (set && read().version !== set.version) throw new Error("The WAF changed. Check its rules and retry.");
    if (matches(previous)) return;
    if (!set) {
      const body = { name: "Custom rules", kind: "zone", phase, rules: [rule] };
      cf(["rulesets", "create", ...scope, "--body", JSON.stringify(body)]);
    } else {
      const action = previous ? ["update", previous.id, "--ruleset-id", set.id] : ["create", set.id];
      cf(["rulesets", "rules", ...action, ...scope, "--body", JSON.stringify(rule)]);
      widened = !!alongside && previous.expression === fence(domain, oldRoom(previous));
    }
    verify();
  };
  // Fence a new domain before publication. During migration keep the
  // original rule closed until the new route has a verified owner.
  const deferred = alongside || migrating;
  return {
    before() { if (!deferred) apply(); },
    async after(all) {
      await checkOwner(all, true);
      if (deferred) apply();
      else verify();
    },
    rollback() {
      if (!widened) return;
      const active = read().rules.find((r) => r.id === previous.id);
      if (!matches(active)) throw new Error("WAF changed during verification. Review the legacy room fence.");
      const { ref, description, expression, action, enabled } = previous;
      cf(["rulesets", "rules", "update", previous.id, "--ruleset-id", set.id,
        ...scope, "--body", JSON.stringify({ ref, description, expression, action, enabled })]);
      if (!read().rules.some((r) => r.id === previous.id && r.enabled && r.action === "block" &&
          r.expression === expression)) throw new Error("Check the previous WAF rule before retrying.");
    },
  };
}
