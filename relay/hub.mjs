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
import { prepareFence, routes } from "./fence.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const version = readFileSync(join(root, "../Cargo.toml"), "utf8").match(/^version = "([0-9.]+)"/m)?.[1];
const { positionals: [operation, name, ...extra], values } = parseArgs({
  allowPositionals: true, options: {
    domain: { type: "string" }, alongside: { type: "string" }, "move-from-dev": { type: "boolean" }, finish: { type: "boolean" },
  },
});
const dry = operation === "check";
const initial = operation === "init" || dry;
const renew = initial || operation === "invite";

const env = { ...process.env, NO_COLOR: "1", WEFT_WORKER: name, WEFT_VERSION: version };

const deployment = randomBytes(16).toString("hex");
env.WEFT_DEPLOYMENT = deployment;
const auth = ["--profile", env.WEFT_CF_PROFILE || "weft"];

function cf(args, vars) {
  const result = spawnSync(process.execPath, [join(root, "node_modules/cf/bin/cf"), ...args, ...(dry ? [] : auth)], {
    cwd: root, env: { ...env, ...vars }, encoding: "utf8", maxBuffer: 16 << 20,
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
const host = (worker) => {
  if (!worker?.subdomain?.enabled) throw new Error("Enable workers.dev on the Worker.");
  const url = new URL(worker.subdomain.url);
  if (url.protocol !== "https:" || !url.hostname.startsWith(worker.name + ".") || !url.hostname.endsWith(".workers.dev")) {
    throw new Error("Unexpected workers.dev hostname.");
  }
  return url.hostname;
};

// Prevent two installers in this checkout from initializing the same
// Worker with different encryption keys. Re-check the account just before
// upload as well. A failed setup must never rotate an existing HUB_KEY.
let lock;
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

function deploy(bindings) {
  const dir = temporary = mkdtempSync(join(tmpdir(), "weft-deploy-"));
  try {
    const args = ["deploy"];
    if (dry) args.push("--dry-run");
    if (Object.keys(bindings).length) {
      const file = join(dir, "secrets.json");
      writeFileSync(file, JSON.stringify(bindings), { flag: "wx", mode: 0o600 });
      args.push("--secrets-file", file);
    }
    cf(args, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
    temporary = undefined;
  }
}

function active(worker) {
  const current = cf(["workers", "deployments", "list", "--worker", worker]).deployments[0];
  if (current?.versions?.length !== 1 || current.versions[0].percentage !== 100) {
    throw new Error("Expected a single active Worker version.");
  }
  const id = current.versions[0].version_id;
  return cf(["workers", "versions", "get", id, "--worker", worker]).env;
}

async function verify(domain, prefix, fenced) {
  const probe = async (path, status) => {
    try {
      const res = await fetch("https://" + domain + path, { redirect: "manual", signal: AbortSignal.timeout(6000) });
      await res.body?.cancel();
      return res.status === status && (status !== 426 || res.headers.get("X-Weft-Deployment") === deployment);
    } catch { return false; }
  };
  for (let attempt = 0; attempt < 12; attempt++) {
    const status = await Promise.all([probe("/" + prefix + "/weft/v1", 426), probe("/weft/v1", fenced ? 403 : 404)]);
    if (status.every(Boolean)) return;
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  throw new Error("Check the domain certificate, Worker and WAF. Retry with invite if the first code expired.");
}

// Keep the path before the first remote write. A failed init can then
// reuse a fence even if Worker creation never reached the account.
function remember(account, domain, prefix, allocated) {
  const key = createHash("sha256").update(account + "/" + domain).digest("hex").slice(0, 16);
  const dir = join(root, ".cloudflare", key);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const path = join(dir, name + ".path");
  try { writeFileSync(path, prefix + "\n", { mode: 0o600, flag: "wx" }); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const saved = readFileSync(path, "utf8").trim();
    if (!/^[a-f0-9]{32}$/.test(saved) || (allocated && saved !== prefix)) {
      throw new Error("Review the saved path in .cloudflare/" + key + " before continuing.");
    }
    prefix = saved;
  }
  return { dir, prefix, relative: ".cloudflare/" + key + "/" };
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
  console.log("First client only. Use " + relative + file + ".invite or its QR code (.svg) before",
    new Date(expires * 1000).toISOString());
}

async function run() {
  const valid = (value) => /^[a-z][a-z0-9-]{1,53}[a-z0-9]$/.test(value ?? "");
  if (!version || !valid(name) || extra.length || !["init", "update", "invite", "check"].includes(operation) ||
      (values.alongside !== undefined && !valid(values.alongside))) {
    throw new Error("npm run hub -- <init|check|update|invite> <worker-name> [--domain <hostname>] [--alongside <old-worker> | --finish] [--move-from-dev]");
  }
  let domain = values.domain?.trim().toLowerCase() ?? "";
  let prefix = randomBytes(16).toString("hex");
  const bindings = {};
  let fence;
  let local;
  let allocated = false;
  if (values.domain !== undefined && (domain.length > 253 || !domain.includes(".") ||
      domain.split(".").some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)))) {
    throw new Error("Enter a DNS hostname without scheme, port or path.");
  }
  if (values.finish && (operation !== "update" || values.alongside || !domain)) {
    throw new Error("Finalize with update --domain <hostname> --finish after transferring domain ownership.");
  }
  if (!dry) {
    setGlobalProxyFromEnv();
    const accounts = list("accounts", "list");
    const account = env.CLOUDFLARE_ACCOUNT_ID || (accounts.length === 1 && accounts[0].id);
    if (!accounts.some((one) => one.id === account)) throw new Error("Choose the account with CLOUDFLARE_ACCOUNT_ID.");
    env.CLOUDFLARE_ACCOUNT_ID = account;
    exclusive(account);
    const existing = workers();
    const current = existing.find((w) => w.name === name);
    if (initial && current) throw new Error("Worker name taken. For an interrupted Weft setup use invite with the same domain and staging options.");
    if (values["move-from-dev"] && (!domain || !current || operation !== "invite")) {
      throw new Error("Use --move-from-dev only with invite and a custom domain for an unpaired Hub.");
    }
    if (initial) bindings.HUB_KEY = randomBytes(32).toString("hex");
    else {
      if (!current) throw new Error("No Worker at that name.");
      const saved = active(name);
      if (saved.HUB_KEY?.type !== "secret_text" || !saved.HUB || !saved.ROOMS) {
        throw new Error("Incomplete or unrelated Worker. Verify the original HUB_KEY and Durable Object bindings.");
      }
      if (saved.HUB_PREFIX) {
        allocated = true;
        prefix = saved.HUB_PREFIX.text;
        if (!/^[a-f0-9]{32}$/.test(prefix)) throw new Error("Invalid Hub prefix. Check the Worker configuration.");
      } else if (!renew) throw new Error("Use invite for the first deployment with a URL prefix.");
      const attached = current.references?.domains ?? [];
      const original = saved.WEFT_DOMAIN?.text ?? "";
      if (attached.length > 1 || (attached.length && original && attached[0].hostname !== original)) {
        throw new Error("Review the Worker's existing domains before migrating.");
      }
      const known = original || attached[0]?.hostname;
      const moved = values["move-from-dev"] && current.subdomain?.enabled && !known && !saved.HUB_PREFIX;
      if (values["move-from-dev"] && !moved) throw new Error("Expected an unprefixed workers.dev deployment.");
      if ((known && domain && known !== domain) || (!known && !moved && (domain || !current.subdomain?.enabled))) {
        throw new Error("Changing the Hub hostname requires an explicit migration.");
      }
      domain ||= known || "";
    }
    if (values["move-from-dev"]) console.warn("Moving a workers.dev endpoint disconnects any paired devices.");
    local = remember(account, domain, prefix, allocated);
    prefix = local.prefix;
    if (domain) {
      fence = await prepareFence({ cf, list, account, domain, prefix, name, workers: existing,
        alongside: values.alongside, finish: values.finish, migrating: !!current && !allocated && !values["move-from-dev"],
        readRoutes: (zone) => routes(zone, auth[1]) });
    } else if (values.alongside) throw new Error("A staged migration requires --domain.");
  }
  env.WEFT_PREFIX = prefix;
  env.WEFT_DOMAIN = domain;
  env.WEFT_ALONGSIDE = values.alongside ? "1" : "";
  fence?.before();
  if (initial && !dry && workers().some((worker) => worker.name === name)) {
    throw new Error("The Worker was just created elsewhere. Do not overwrite its key.");
  }
  const code = "W2-" + prefix + "-" + randomBytes(32).toString("hex");
  if (renew) {
    bindings.BOOTSTRAP_HASH = createHash("sha256").update(code).digest("hex");
    bindings.BOOTSTRAP_EXPIRES = String(Math.floor(Date.now() / 1000) + 600);
  }
  deploy(bindings);
  if (dry) return;
  const all = workers();
  const installed = all.find((w) => w.name === name);
  const keys = secrets(name);
  const live = active(name);
  if (!["HUB_KEY", "BOOTSTRAP_HASH", "BOOTSTRAP_EXPIRES"].every((key) => keys.includes(key)) ||
      live.HUB_PREFIX?.text !== prefix || live.WEFT_DEPLOYMENT?.text !== deployment ||
      (live.WEFT_DOMAIN?.text ?? "") !== domain || !live.ROOMS || !live.HUB) {
    throw new Error("Check the active Worker version and secret bindings.");
  }
  if (domain && (installed.subdomain?.enabled || installed.subdomain?.previews_enabled ||
      (!values.alongside && !installed.references.domains.some((d) => d.hostname === domain)))) {
    throw new Error("Check the custom domain and disable workers.dev and preview URLs.");
  }
  try {
    await fence?.after(all);
    domain ||= host(installed);
    await verify(domain, prefix, !!fence);
  } catch (error) {
    fence?.rollback();
    throw error;
  }
  console.log("Worker domain:", domain);
  console.log("Private Hub path file:", local.relative + name + ".path");
  if (renew) invitation(code, local, Number(bindings.BOOTSTRAP_EXPIRES));
}

try { await run(); }
catch (error) {
  console.error(error.message);
  if (renew && !dry) console.error("If the Hub was created but no client joined, retry invite with the same --domain and --alongside.");
  process.exitCode = 1;
}
