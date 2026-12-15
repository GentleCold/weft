// cf owns the OAuth profile. No API tokens, invitations or keys in the build.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const version = readFileSync(join(root, "../Cargo.toml"), "utf8").match(/^version = "([0-9.]+)"/m)?.[1];
const [operation, name, ...extra] = process.argv.slice(2);
const dry = operation === "check";
const initial = operation === "init" || dry;
const renew = initial || operation === "invite";
const email = process.env.WEFT_APPROVER?.trim().toLowerCase();
const env = { ...process.env, NO_COLOR: "1", WEFT_WORKER: name, WEFT_VERSION: version };
delete env.WEFT_APPROVER;
const auth = ["--profile", env.WEFT_CF_PROFILE || "weft"];

function cf(args, vars) {
  const result = spawnSync(process.execPath, [join(root, "node_modules/cf/bin/cf"), ...args, ...(dry ? [] : auth)], {
    cwd: root, env: { ...env, ...vars }, encoding: "utf8", maxBuffer: 16 << 20, stdio: vars ? "inherit" : "pipe",
  });
  if (result.status !== 0) {
    const code = result.stderr?.match(/(?:code|status)\D{0,5}(\d+)/i)?.[1];
    throw new Error(`cf ${args.slice(0, 3).join(" ")} failed${code ? " (" + code + ")" : ""}. Check the profile and account permissions.`);
  }
  if (!vars) return JSON.parse(result.stdout);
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

function deploy(bindings) {
  const dir = mkdtempSync(join(tmpdir(), "weft-deploy-"));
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
  }
}

function access(domain) {
  const path = domain + "/weft/approve";
  const team = cf(["zero-trust", "organization", "get"]).auth_domain;
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team)) throw new Error("Check the Zero Trust team domain.");
  const otp = cf(["zero-trust", "identity-providers", "list"]).find((provider) => provider.type === "onetimepin");
  if (!otp) throw new Error("Enable One-time PIN in Cloudflare Zero Trust first.");
  const command = ["zero-trust", "access", "applications"];
  const find = () => list(...command, "list").filter((app) =>
    app.domain === path || app.destinations?.some((d) => d.uri === path));
  let apps = find();
  if (email && !apps.length) {
    const body = {
      type: "self_hosted", name: name + " device approval", session_duration: "15m", app_launcher_visible: false,
      allowed_idps: [otp.id], domain: path,
      policies: [{ name: "Verify owner email", decision: "allow", precedence: 1, include: [{ email: { email } }] }],
    };
    cf([...command, "create", "--body", JSON.stringify(body)]);
    apps = find();
  }
  const app = apps[0];
  const rule = app?.policies?.[0];
  const allowed = rule?.include?.[0]?.email?.email?.toLowerCase();
  if (apps.length !== 1 || !app.aud || app.destinations?.length !== 1 ||
      app.destinations[0].type !== "public" || app.destinations[0].uri !== path || app.allowed_idps?.length !== 1 ||
      app.allowed_idps[0] !== otp.id || app.policies?.length !== 1 || rule.decision !== "allow" ||
      rule.include?.length !== 1 || rule.exclude?.length || rule.require?.length || !allowed || (email && allowed !== email)) {
    throw new Error("Check Access on /weft/approve. Allow one exact email and One-time PIN only.");
  }
  return {
    ACCESS_AUD: app.aud, ACCESS_ISSUER: "https://" + team,
    ...(email ? { WEFT_APPROVER_EMAIL: email } : {}),
  };
}

async function verify(domain, issuer) {
  setGlobalProxyFromEnv();
  for (let attempt = 0; attempt < 8; attempt++) {
    const status = await Promise.all(["/weft/approve", "/weft/v1"].map(async (path) => {
      try {
        const res = await fetch("https://" + domain + path, { redirect: "manual", signal: AbortSignal.timeout(5000) });
        await res.body?.cancel();
        if (path === "/weft/v1") return res.status === 426;
        return res.status === 302 && new URL(res.headers.get("Location")).origin === issuer;
      } catch { return false; }
    }));
    if (status.every(Boolean)) return;
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  throw new Error("Check Access on /weft/approve and public WebSocket reachability. Retry with invite after setup.");
}

async function run() {
  if (!version || !/^[a-z][a-z0-9-]{1,53}[a-z0-9]$/.test(name ?? "") ||
      extra.length || !["init", "update", "invite", "check"].includes(operation)) {
    throw new Error("npm run hub -- <init|check|update|invite> <worker-name>");
  }
  let domain;
  const bindings = {};
  if (!dry) {
    if ((initial || email) && !/^[^@\s*]+@[^@\s*]+\.[^@\s*]+$/.test(email || "")) {
      throw new Error("Set WEFT_APPROVER to your exact email address.");
    }
    const accounts = list("accounts", "list");
    const account = env.CLOUDFLARE_ACCOUNT_ID || (accounts.length === 1 && accounts[0].id);
    if (!accounts.some((one) => one.id === account)) throw new Error("Choose the account with CLOUDFLARE_ACCOUNT_ID.");
    env.CLOUDFLARE_ACCOUNT_ID = account;
    const existing = workers();
    const current = existing.find((w) => w.name === name);
    const keys = current ? secrets(name) : [];
    if (keys.includes("HUB_KEY") && !keys.includes("BOOTSTRAP_HASH") && (operation !== "invite" || !email)) {
      throw new Error(`Setup incomplete. Resume with WEFT_APPROVER=owner@example.com npm run hub -- invite ${name}`);
    }
    if (initial && current) throw new Error("Worker name already taken. Use update for an existing Weft Hub.");
    if (!initial) {
      if (!email && !keys.includes("WEFT_APPROVER_EMAIL")) {
        throw new Error("Set WEFT_APPROVER to the owner email when enabling Access.");
      }
      if (!keys.includes("HUB_KEY") || (!renew && !keys.includes("BOOTSTRAP_HASH"))) {
        throw new Error("No configured Hub at that name.");
      }
    }
    // A new account without a workers.dev URL needs a first deployment
    // to discover its hostname. Without Access bindings pairing stays shut.
    const sibling = existing.find((w) => w.subdomain?.enabled);
    if (initial) bindings.HUB_KEY = randomBytes(32).toString("hex");
    if (!current && !sibling) {
      deploy(bindings);
      domain = host(workers().find((w) => w.name === name));
    } else {
      domain = current ? host(current) : name + host(sibling).slice(sibling.name.length);
    }
    Object.assign(bindings, access(domain));
  }
  const code = "W1-" + randomBytes(16).toString("hex");
  if (renew) {
    bindings.BOOTSTRAP_HASH = createHash("sha256").update(code).digest("hex");
    bindings.BOOTSTRAP_EXPIRES = String(Math.floor(Date.now() / 1000) + 600);
  }
  deploy(bindings);
  if (dry) return;
  const deployed = new Set(secrets(name));
  if (host(workers().find((w) => w.name === name)) !== domain ||
      !["HUB_KEY", "BOOTSTRAP_HASH", "BOOTSTRAP_EXPIRES", "ACCESS_AUD", "ACCESS_ISSUER", "WEFT_APPROVER_EMAIL"]
        .every((key) => deployed.has(key))) throw new Error("Check Worker domain and secret bindings.");
  await verify(domain, bindings.ACCESS_ISSUER);
  console.log("Worker domain:", domain);
  if (renew) {
    const dir = join(root, ".cloudflare");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const file = name + "-" + Date.now() + ".invite";
    writeFileSync(join(dir, file), code + "\n", { mode: 0o600, flag: "wx" });
    console.log("First device only. Enter the Worker domain and use the private code in .cloudflare/" + file);
  }
}

try { await run(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
