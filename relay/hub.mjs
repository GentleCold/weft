// Use Wrangler's own login. A deployment receives only the selected bindings.
// Bootstrap credentials are never command-line arguments or build output.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const version = readFileSync(join(root, "../Cargo.toml"), "utf8").match(/^version = "([0-9.]+)"/m)?.[1];
const [operation, name, mailFile, ...extra] = process.argv.slice(2);
const dry = operation === "check";
const initial = operation === "init" || dry;
const renew = initial || operation === "invite";
const usage = "npm run hub -- <init|check|update|invite|mail> <worker-name> [private-mail.json]";

function wrangler(args, capture = false) {
  const result = spawnSync(process.execPath, [
    join(root, "node_modules/wrangler/bin/wrangler.js"), ...args, "--config", "wrangler.hub.jsonc", "--name", name,
  ], { cwd: root, stdio: capture ? "pipe" : "inherit", encoding: "utf8" });
  if (result.status !== 0) {
    if (capture && /\b10007\b/.test(result.stderr + result.stdout)) return null;
    throw new Error("Wrangler failed. Check the login, account, Worker name and network.");
  }
  return result.stdout;
}

function smtp(file) {
  let input = process.env;
  if (file) {
    try { input = JSON.parse(readFileSync(file, "utf8")); }
    catch { throw new Error("Cannot read the private mail JSON file."); }
  }
  const output = {};
  for (const key of ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "WEFT_VERIFY_EMAIL"]) {
    if (typeof input?.[key] !== "string" || !input[key] || /[\r\n\0]/.test(input[key])) {
      throw new Error("Missing or invalid " + key);
    }
    output[key] = input[key];
  }
  output.SMTP_PORT = String(input.SMTP_PORT ?? 465);
  const address = /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
  if (!/^[\w.-]+$/.test(output.SMTP_HOST) || !address.test(output.SMTP_FROM) ||
      !address.test(output.WEFT_VERIFY_EMAIL) || !/^\d+$/.test(output.SMTP_PORT) ||
      Number(output.SMTP_PORT) < 1 || Number(output.SMTP_PORT) > 65535) {
    throw new Error("Check the SMTP host, implicit TLS port, sender and verification address.");
  }
  return output;
}

function run() {
  if (!version || !/^[a-z][a-z0-9-]{1,61}[a-z0-9]$/.test(name ?? "") || extra.length ||
      !["init", "update", "invite", "mail", "check"].includes(operation) ||
      (mailFile && !initial && operation !== "mail")) throw new Error(usage);
  const secrets = initial || operation === "mail" ? smtp(mailFile) : {};
  if (!dry) {
    const list = wrangler(["secret", "list", "--format", "json"], true);
    if (initial && list !== null) throw new Error("Worker already exists. Choose a new name or use update.");
    if (!initial && !JSON.parse(list ?? "[]").some((entry) => entry.name === "HUB_KEY")) {
      throw new Error("No configured Hub at that name. Check the active account.");
    }
  }
  const args = ["deploy", "--var", "WEFT_VERSION:" + version];
  if (dry) args.push("--dry-run");
  if (initial) secrets.HUB_KEY = randomBytes(32).toString("hex");
  const code = "W1-" + randomBytes(16).toString("hex");
  if (renew) {
    secrets.BOOTSTRAP_HASH = createHash("sha256").update(code).digest("hex");
    secrets.BOOTSTRAP_EXPIRES = String(Math.floor(Date.now() / 1000) + 600);
  }
  const tmp = mkdtempSync(join(tmpdir(), "weft-deploy-"));
  try {
    if (Object.keys(secrets).length) {
      const path = join(tmp, "bindings.json");
      writeFileSync(path, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
      args.push("--secrets-file", path);
    }
    wrangler(args);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (renew && !dry) {
    const dir = join(root, ".wrangler");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const file = name + "-" + Date.now() + ".invite";
    writeFileSync(join(dir, file), code + "\n", { mode: 0o600, flag: "wx" });
    console.log("First device only. Enter the Worker domain and use the private code in .wrangler/" + file);
  }
}
try { run(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
