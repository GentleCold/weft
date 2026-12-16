// cf owns the OAuth profile. No API tokens, invitations or keys in the build.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import qr from "qrcode-generator";
import { prepareFence } from "./fence.mjs";
import { attachDomain, checkClaim, claimWorker, releaseClaim, routes } from "./cloudflare.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const version = readFileSync(join(root, "../Cargo.toml"), "utf8").match(/^version = "([0-9.]+)"/m)?.[1];
const { positionals: [operation, name, ...extra], values } = parseArgs({
  allowPositionals: true, options: { domain: { type: "string" }, "show-qr": { type: "boolean" } },
});
const dry = operation === "check";
const initial = operation === "init" || dry;
const renew = operation === "invite";

const env = { ...process.env, NO_COLOR: "1", WEFT_WORKER: name, WEFT_VERSION: version };

const deployment = randomBytes(16).toString("hex");
env.WEFT_DEPLOYMENT = deployment;
const auth = ["--profile", env.WEFT_CF_PROFILE || "weft"];

function cf(args, vars) {
  // cf reads project dotenv files independently. An explicit empty value
  // takes precedence over a file and leaves the named OAuth profile in use.
  const credentials = { CLOUDFLARE_API_TOKEN: "", CF_API_TOKEN: "", CLOUDFLARE_API_KEY: "", CF_API_KEY: "" };
  const result = spawnSync(process.execPath, [join(root, "node_modules/cf/bin/cf"), ...args, ...(dry ? [] : auth)], {
    cwd: root, env: { ...env, ...vars, ...credentials }, encoding: "utf8", maxBuffer: 16 << 20,
    timeout: vars ? 180000 : 30000, killSignal: "SIGKILL",
  });
  if (result.status !== 0) {
    const code = result.stderr?.match(/(?:code|status|\[)\D{0,5}(\d+)/i)?.[1];
    if (result.error?.code === "ETIMEDOUT") throw new Error("Cloudflare timed out. Verify the active deployment before retrying.");
    throw new Error(`cf ${args.slice(0, 3).join(" ")} failed${code ? " (" + code + ")" : ""}. Check the profile and account permissions.`);
  }
  if (!vars) return JSON.parse(result.stdout);
  if (dry) console.log("Worker build and configuration check passed.");
}

function list(...args) {
  const rows = [];
  for (let page = 1; ; page++) {
    const batch = cf([...args, "--per-page", "50", "--page", String(page)]);
    if (!Array.isArray(batch)) throw new Error("Unexpected cf response.");
    rows.push(...batch);
    if (batch.length < 50) return rows;
  }
}

const workers = () => list("workers", "list");
const secrets = (worker) => cf(["workers", "secrets", "list", "--worker", worker]).map((s) => s.name);
// Protect local path and invitation files independently of the remote lock.
let lock;
let guard;
function exclusive(account) {
  const dir = join(root, ".cloudflare");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const id = createHash("sha256").update(account + "/" + name).digest("hex").slice(0, 16);
  const path = join(dir, id + ".lock");
  try { writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 }); }
  catch { throw new Error("Check for another deployment before removing .cloudflare/" + id + ".lock."); }
  lock = path;
}

let temporary;
process.on("exit", () => {
  if (temporary) rmSync(temporary, { recursive: true, force: true });
  if (lock) rmSync(lock, { force: true });
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit(1));

function publish(bindings) {
  const dir = temporary = mkdtempSync(join(tmpdir(), "weft-deploy-"));
  try {
    const args = renew ? ["workers", "secrets", "bulk-edit", "--worker", name] : ["deploy"];
    if (dry) args.push("--dry-run");
    if (Object.keys(bindings).length) {
      const file = join(dir, "secrets.json");
      // Renew only the bootstrap bindings on the active code. Never upload
      // this checkout in response to a request for an invitation.
      const body = renew ? { secrets: Object.fromEntries(Object.entries(bindings).map(([name, text]) =>
        [name, { type: "secret_text", name, text }])) } : bindings;
      writeFileSync(file, JSON.stringify(body), { flag: "wx", mode: 0o600 });
      args.push(renew ? "--file" : "--secrets-file", file);
    }
    cf(args, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
    temporary = undefined;
  }
}

function active(worker, expected) {
  const current = cf(["workers", "deployments", "list", "--worker", worker]).deployments[0];
  if (current?.versions?.length !== 1 || current.versions[0].percentage !== 100) {
    throw new Error("Expected a single active Worker version.");
  }
  const id = current.versions[0].version_id;
  if (!id || (expected && id !== expected)) throw new Error("Worker changed during setup. Verify the active version.");
  return { id, env: cf(["workers", "versions", "get", id, "--worker", worker]).env };
}

function namespaces(worker) {
  const rows = list("durable-objects", "namespaces", "list").filter((row) => row.script === worker.name);
  return ["CloudHub", "Room"].map((kind) => {
    const found = rows.filter((row) => row.class === kind);
    const bound = worker.references?.durable_objects?.some((binding) =>
      binding.worker_name === worker.name && binding.namespace_name === found[0]?.name);
    if (found.length !== 1 || !found[0].id || !found[0].name || !bound) throw new Error("Verify the Worker bindings to " + kind + ".");
    return found[0].id;
  });
}

// The Worker can reply to HTTP even when the Hub cannot open its encrypted store.
async function challenge(domain, prefix, checkRegistration = false) {
  try {
    const socket = new WebSocket("wss://" + domain + "/" + prefix + "/weft/v1");
    return await new Promise((resolve) => {
      const timeout = setTimeout(() => finish(false), 6000);
      function finish(ok) {
        clearTimeout(timeout);
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        resolve(ok);
        if (socket.readyState < WebSocket.CLOSING) socket.close();
      }
      socket.onopen = () => socket.send(JSON.stringify({ type: "identify" }));
      socket.onmessage = ({ data }) => {
        try {
          const frame = JSON.parse(data);
          const valid = frame.type === "nonce" && /^[0-9a-f]{64}$/.test(frame.nonce);
          finish(valid && checkRegistration && frame.upgrade_key ? "incomplete" : valid);
        } catch { finish(false); }
      };
      socket.onerror = socket.onclose = () => finish(false);
    });
  } catch { return false; }
}

async function verify(domain, prefix, expected, invitation) {
  const probe = async (path, status) => {
    try {
      const headers = status === 426 && invitation ? { "X-Weft-Invitation": invitation } : {};
      const res = await fetch("https://" + domain + path, { headers, redirect: "manual", signal: AbortSignal.timeout(6000) });
      await res.body?.cancel();
      if (res.status !== status) return false;
      if (status !== 426) return true;
      if (res.headers.get("X-Weft-Deployment") !== expected) return false;
      if (!invitation) return true;
      const state = res.headers.get("X-Weft-Invitation");
      if (state === "claimed" || state === "pending") return state;
      return state === (invitation === "check" ? "available" : "ready");
    } catch { return false; }
  };
  for (let attempt = 0; attempt < 12; attempt++) {
    const status = await Promise.all([probe("/" + prefix + "/weft/v1", 426), probe("/weft/v1", 403)]);
    if (status[0] === "claimed") throw new Error("Already paired. Use a client to invite another device.");
    if (status[0] === "pending") throw new Error("Finish pairing on the first client or wait for its approval to expire.");
    if (status.every(Boolean) && await challenge(domain, prefix)) return;
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  throw new Error("Check the domain certificate, Worker and WAF. Retry with invite if the first code expired.");
}

// Only a reservation with no deployed version can resume from disk.
// A removed Worker leaves no authority to reuse its path or setup seed.
function remember(account, domain, prefix, resume, fresh) {
  const key = createHash("sha256").update(account + "/" + domain).digest("hex").slice(0, 16);
  const dir = join(root, ".cloudflare", key);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const path = join(dir, name + ".path");
  if (resume) {
    prefix = readFileSync(path, "utf8").trim();
    if (!/^[a-f0-9]{32}$/.test(prefix)) throw new Error("Check the reserved Worker path.");
  } else {
    if (fresh) rmSync(path, { force: true });
    try { writeFileSync(path, prefix + "\n", { mode: 0o600, flag: "wx", flush: true }); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (readFileSync(path, "utf8").trim() !== prefix) {
        throw new Error("Review the saved path in .cloudflare/" + key + " before continuing.");
      }
    }
  }
  return { dir, prefix, relative: ".cloudflare/" + key + "/" };
}

// A retry must come from the same checkout and target exactly the same
// Worker. The reservation proves ownership without storing the Hub key.
function reservation(account, domain, { dir, prefix }, current) {
  const file = join(dir, name + ".init");
  if (!current) {
    rmSync(file, { force: true });
    writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx", flush: true });
  }
  let seed;
  try { seed = readFileSync(file, "utf8"); }
  catch { throw new Error("Worker name taken. To resume an empty reservation, run init from the original checkout."); }
  if (!/^[a-f0-9]{64}$/.test(seed)) throw new Error("Check the original Worker reservation file.");
  const tag = "weft-setup-" + createHash("sha256")
    .update(["weft claim v1", account, name, domain, prefix, seed].join("\n")).digest("hex");
  if (current) checkClaim(current, name, tag);
  return { file, tag, current };
}

// A create-only, account-wide name prevents concurrent updates and
// invitation writes from different checkouts. Never adopt another run's lock.
async function reserveDeployment(account) {
  const key = createHash("sha256").update(account + "/" + name).digest("hex").slice(0, 32);
  const gate = "weft-lock-" + key;
  const tag = "weft-run-" + deployment;
  const id = await claimWorker(account, gate, auth[1], tag);
  return { id, name: gate, tag };
}

function unchanged(workerId, versionId, previous, domain) {
  const live = workers();
  const held = live.find((w) => w.name === guard.name);
  if (held?.id !== guard.id) throw new Error("Deployment reservation changed.");
  checkClaim(held, guard.name, guard.tag);
  const worker = live.find((w) => w.name === name);
  if (worker?.id !== workerId || !workerId) throw new Error("Worker identity changed before deployment.");
  if (versionId) {
    const bound = worker.references?.domains ?? [];
    if (bound.length > 1 || bound.some((d) => d.hostname !== domain) ||
        namespaces(worker).some((id, i) => previous[i] !== id)) throw new Error("Worker bindings changed.");
    active(name, versionId);
  }
  return worker;
}

function invitation(code, { dir, relative }, expires) {
  if (expires * 1000 - Date.now() < 30000) throw new Error("Not enough time left to pair. Renew the invitation.");
  const file = name + "-" + Date.now();
  const image = qr(0, "M");
  image.addData(code);
  image.make();
  const options = { mode: 0o600, flag: "wx" };
  writeFileSync(join(dir, file + ".invite"), code + "\n", options);
  writeFileSync(join(dir, file + ".svg"), image.createSvgTag({ cellSize: 6, margin: 24 }), options);
  // Terminal scrollback can be shared or recorded. Keep the QR private by default.
  if (values["show-qr"] && process.stdout.isTTY) {
    if (process.stdout.columns >= image.getModuleCount() + 8) console.log(image.createASCII(1, 4));
    else console.log("Open the private SVG below. The terminal is too narrow for its QR code.");
  }
  console.log("First client only. Use " + relative + file + ".invite or its QR code (.svg) before",
    new Date(expires * 1000).toISOString());
}

async function run() {
  const valid = (value) => /^[a-z][a-z0-9-]{1,53}[a-z0-9]$/.test(value ?? "");
  if (!version || !valid(name) || extra.length || !["init", "update", "invite", "check"].includes(operation)) {
    throw new Error("npm run hub -- <init|check|update|invite> <worker-name> [--domain <hostname>] [--show-qr]");
  }
  let domain = values.domain?.trim().toLowerCase() ?? "";
  let prefix = randomBytes(16).toString("hex");
  const bindings = {};
  let fence;
  let local;
  let original;
  let versionId;
  let previous;
  let expected = deployment;
  let workerId;
  let claim;
  if (values.domain !== undefined && (domain.length > 253 || !domain.includes(".") ||
      domain.split(".").some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)))) {
    throw new Error("Enter a DNS hostname without scheme, port or path.");
  }
  if (!dry) {
    if (initial && !domain) throw new Error("Use --domain <hostname> in a Cloudflare zone to enable the WAF fence.");
    // cf prefers environment credentials to a named profile. Domain and
    // route API calls must use the same principal as the rest of the run.
    const conflicts = ["CLOUDFLARE", "CF"].flatMap((prefix) =>
      ["API_TOKEN", "API_KEY", "EMAIL"].map((suffix) => prefix + "_" + suffix)).filter((key) => env[key]);
    if (conflicts.length) throw new Error("Unset " + conflicts.join(", ") + " to use the named OAuth profile.");
    setGlobalProxyFromEnv();
    const accounts = list("accounts", "list");
    const account = env.CLOUDFLARE_ACCOUNT_ID || (accounts.length === 1 && accounts[0].id);
    if (!accounts.some((one) => one.id === account)) throw new Error("Choose the account with CLOUDFLARE_ACCOUNT_ID.");
    env.CLOUDFLARE_ACCOUNT_ID = account;
    exclusive(account);
    const existing = workers();
    const current = existing.find((w) => w.name === name);
    if (initial && current?.deployed_on) throw new Error("Worker already deployed. Use update or invite.");
    if (!initial) {
      if (!current) throw new Error("No Worker at that name.");
      workerId = current.id;
      const currentVersion = active(name);
      versionId = currentVersion.id;
      const saved = currentVersion.env;
      previous = namespaces(current);
      if (saved.HUB_KEY?.type !== "secret_text" || !saved.HUB || !saved.ROOMS) {
        throw new Error("Incomplete or unrelated Worker. Verify the original HUB_KEY and Durable Object bindings.");
      }
      prefix = saved.HUB_PREFIX?.text;
      if (!/^[a-f0-9]{32}$/.test(prefix)) throw new Error("Invalid Hub prefix. Check the Worker configuration.");
      const attached = current.references?.domains ?? [];
      original = saved.WEFT_DOMAIN?.text ?? "";
      if (original) {
        if (attached.length > 1 || (attached.length && attached[0].hostname !== original) ||
            (domain && domain !== original)) {
          throw new Error("Check the Worker's original hostname. An update must preserve it.");
        }
        domain = original;
        // During a coordinated upgrade the outgoing Hub signals incomplete
        // device registration in its challenge. No device credentials needed.
        if (!renew && attached.length && await challenge(domain, prefix, true) === "incomplete") {
          throw new Error("Finish connecting all retained devices on the current Hub before updating.");
        }
      } else if (renew || !domain || attached.length || !current.subdomain?.enabled) {
        throw new Error("A Worker without a custom hostname needs update --domain <hostname> first.");
      }
      if (renew) {
        expected = saved.WEFT_DEPLOYMENT?.text;
        if (!/^[a-f0-9]{32}$/.test(expected ?? "")) throw new Error("Update the Worker before renewing an invitation.");
      }
    }
    const reserve = async () => {
      guard = await reserveDeployment(account);
      // The initial inspection may already be stale. Check before any WAF write.
      if (!initial) unchanged(workerId, versionId, previous, domain);
      local = remember(account, domain, prefix, initial && !!current, initial && !current);
      prefix = local.prefix;
      if (initial) {
        claim = reservation(account, domain, local, current);
        workerId = await claimWorker(account, name, auth[1], claim.tag, claim.current);
        bindings.HUB_KEY = randomBytes(32).toString("hex");
      }
      return prefix;
    };
    fence = await prepareFence({ cf, list, account, domain, reserve, name, workers: existing, readOnly: renew,
      fresh: initial, readRoutes: (zone) => routes(zone, auth[1]) });
  }
  env.WEFT_PREFIX = prefix;
  env.WEFT_DOMAIN = domain;
  const code = "W2-" + prefix + "-" + randomBytes(32).toString("hex");
  if (renew) await verify(domain, prefix, expected, "check");
  if (initial || renew) {
    bindings.BOOTSTRAP_HASH = createHash("sha256").update(code).digest("hex");
    bindings.BOOTSTRAP_EXPIRES = String(Math.floor(Date.now() / 1000) + 600);
  }
  if (!dry) {
    const worker = unchanged(workerId, versionId, previous, domain);
    if (claim) await claimWorker(env.CLOUDFLARE_ACCOUNT_ID, name, auth[1], claim.tag, worker);
  }
  publish(bindings);
  if (dry) return;
  let all = workers();
  const installed = all.find((w) => w.name === name);
  const keys = secrets(name);
  const { env: live } = active(name);
  if (!["HUB_KEY", "BOOTSTRAP_HASH", "BOOTSTRAP_EXPIRES"].every((key) => keys.includes(key)) ||
      live.HUB_PREFIX?.text !== prefix || live.WEFT_DEPLOYMENT?.text !== expected ||
      (live.WEFT_DOMAIN?.text ?? "") !== domain || !live.ROOMS || !live.HUB) {
    throw new Error("Check the active Worker version and secret bindings.");
  }
  if (!workerId || installed?.id !== workerId || installed.subdomain?.enabled || installed.subdomain?.previews_enabled) {
    throw new Error("Check the Worker identity and disable workers.dev and preview URLs.");
  }
  const ids = namespaces(installed);
  if (previous?.some((id, i) => ids[i] !== id)) throw new Error("Durable Object namespace changed. Check the deployment.");
  if (claim) rmSync(claim.file);
  if (installed.references?.domains?.length === 0) {
    await fence.attach(all, (zone) => attachDomain(auth[1], env.CLOUDFLARE_ACCOUNT_ID, name, domain, zone));
    all = workers();
  }
  const bound = all.find((w) => w.name === name);
  if (bound?.id !== workerId || bound.references?.domains?.length !== 1 ||
      bound.references.domains[0].hostname !== domain || bound.subdomain?.enabled || bound.subdomain?.previews_enabled) {
    throw new Error("Check the Worker identity, custom domain and public endpoints.");
  }
  await fence.verify(all);
  await verify(domain, prefix, expected, bindings.BOOTSTRAP_HASH);
  console.log("Worker domain:", domain);
  console.log("Private Hub path file:", local.relative + name + ".path");
  if (initial || renew) invitation(code, local, Number(bindings.BOOTSTRAP_EXPIRES));
}

try { await run(); }
catch (error) {
  console.error(error.message);
  if (initial && !dry) console.error("Retry init for an empty reservation. After deployment run update to finish setup, then invite.");
  process.exitCode = 1;
}
finally {
  if (guard) {
    try { await releaseClaim(env.CLOUDFLARE_ACCOUNT_ID, auth[1], guard); }
    catch {
      console.error("Could not release " + guard.name + ". Check its empty reservation after verifying deployment.");
      process.exitCode = 1;
    }
  }
}
