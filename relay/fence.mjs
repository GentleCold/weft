// Manage one host-scoped block rule. Never replace a zone's ruleset.

import { createHash } from "node:crypto";

const phase = "http_request_firewall_custom";
const start = (prefix) => 'starts_with(http.request.uri.path, "/' + prefix + '/")';
const host = (domain) => '(lower(http.host) eq "' + domain + '" and not ';
const fence = (domain, prefix) => host(domain) + start(prefix) + ")";

export async function prepareFence({ cf, list, account, domain, name, reserve, workers, readRoutes, readOnly = false, fresh = false }) {
  const zone = list("zones", "list")
    .filter((z) => z.status === "active" && (domain === z.name || domain.endsWith("." + z.name)))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (!zone || zone.account?.id !== account || zone.name === domain) {
    throw new Error("Choose a subdomain of an active zone in this account.");
  }
  const scope = ["--zone", zone.id];
  const checkOwner = async (all, deployed) => {
    const owner = all.find((w) => w.references?.domains?.some((d) => d.hostname === domain));
    if ((owner || deployed) && owner?.name !== name) {
      throw new Error("Check which Worker owns the custom domain.");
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
    if (matching.length) throw new Error("Check conflicting Worker routes for this hostname.");
  };
  await checkOwner(workers, false);

  const read = () => cf(["rulesets", "entrypoint", "get", phase, ...scope]);
  const sets = cf(["rulesets", "list", ...scope, "--per-page", "50"]);
  const exists = sets.some((r) => r.phase === phase && r.kind === "zone");
  // cf lists at most 50 sets and does not return a cursor. A full
  // page requires a direct lookup, never a speculative create.
  const set = exists || sets.length === 50 ? read() : null;
  // One unique rule reference per hostname, even when two Worker names race.
  const ref = "weft_host_" + createHash("sha256").update(domain).digest("hex").slice(0, 32);
  const rules = set?.rules ?? [];
  // Preserve the immutable Cloudflare rule reference on updates.
  const description = "Weft Hub access fence (" + name + ")";
  const owned = rules.filter((r) => r.ref === ref || r.description === description);
  if (owned.length > 1) throw new Error("More than one WAF rule identifies this Worker.");
  const managed = owned[0];
  const conflicts = (rules, ours) => rules.some((r) => r !== ours && r.enabled !== false && r.action === "block" &&
    r.expression.toLowerCase().includes('"' + domain + '"') && r.expression.includes("http.request.uri.path"));
  if ((managed && managed.description !== description) || conflicts(rules, managed)) {
    throw new Error("Check conflicting WAF path rules for this hostname before deploying.");
  }
  // A leftover rule is never a source of identity. Only the exact
  // rule on an unused origin may be rotated for a fresh reservation.
  const old = managed?.expression.match(/"\/([0-9a-f]{32})\/"/)?.[1];
  if (managed && (!old || !managed.enabled || managed.action !== "block" ||
      managed.expression !== fence(domain, old))) throw new Error("Verify the existing WAF rule before retrying setup.");
  if (fresh && workers.some((w) => w.references?.domains?.some((d) => d.hostname === domain))) {
    throw new Error("An existing domain cannot be reinitialized.");
  }
  const expression = fence(domain, await reserve());
  if (managed && managed.expression !== expression && (!fresh || managed.ref !== ref)) {
    throw new Error("The managed rule has changed. Review its host and expression.");
  }
  const rule = { ref: managed?.ref || ref, description, action: "block", expression, enabled: true };
  const matches = (r) => r?.ref === rule.ref && r.description === description && r.enabled &&
    r.action === "block" && r.expression === expression;
  // A conditional skip can bypass a later custom rule even if a probe
  // from the deploying machine succeeds. Leave unrelated rules in order.
  const canSkip = (r) => r.enabled !== false && r.action === "skip" && r.action_parameters?.ruleset === "current";
  const prior = (rules, index) => rules.slice(0, index < 0 ? rules.length : index).some(canSkip);
  const moveFirst = prior(rules, rules.indexOf(managed));
  const verify = () => {
    const current = read().rules;
    const index = current.findIndex(matches);
    if (conflicts(current, current[index])) throw new Error("Check conflicting WAF path rules before continuing.");
    if (index < 0 || prior(current, index)) throw new Error("The Weft WAF rule or its priority could not be verified.");
  };
  if (readOnly && (!set || !matches(managed) || moveFirst)) {
    throw new Error("Update the Worker to repair the WAF rule before issuing an invitation.");
  }
  // Install the fence before attaching DNS. An unsuccessful deployment
  // leaves the domain protected and can safely be retried.
  if (set && read().version !== set.version) throw new Error("The WAF changed. Check its rules and retry.");
  if (!set) {
    const body = { name: "Custom rules", kind: "zone", phase, rules: [rule] };
    cf(["rulesets", "create", ...scope, "--body", JSON.stringify(body)]);
  } else if (!matches(managed) || moveFirst) {
    const action = managed ? ["update", managed.id, "--ruleset-id", set.id] : ["create", set.id];
    const body = moveFirst ? { ...rule, position: { index: 1 } } : rule;
    cf(["rulesets", "rules", ...action, ...scope, "--body", JSON.stringify(body)]);
  }
  verify();
  return {
    async attach(all, bind) {
      await checkOwner(all, false);
      verify();
      await bind(zone.id);
    },
    async verify(all) {
      await checkOwner(all, true);
      verify();
    },
  };
}
