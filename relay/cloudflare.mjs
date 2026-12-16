// Operations unavailable as cf commands. Share cf's named OAuth profile.
import { createCfAuth } from "@cloudflare/workers-auth/cf";

// Use cf's credential store (including the system keyring) and expiry
// handling. Never open an interactive login or print credential diagnostics.
const loginRequired = () => { throw new Error("Log in to the deployment profile first."); };
async function authorization(profile) {
  const auth = createCfAuth({
    userAgent: "weft-hub",
    logger: { debug() {}, log() {}, warn() {}, error() {} },
    prompt: loginRequired, select: loginRequired, isNoDefaultValueProvidedError: () => false,
  });
  auth.setProfile(profile);
  const token = await auth.getOAuthTokenFromLocalState().catch(loginRequired);
  if (!token) loginRequired();
  return "Bearer " + token;
}

async function api(profile, path, body, method = body ? "POST" : "GET") {
  const res = await fetch("https://api.cloudflare.com/client/v4/" + path, {
    method,
    headers: { Authorization: await authorization(profile), "Content-Type": "application/json" },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (res.status === 409 && method === "PUT") throw new Error("Custom domain conflict. Check DNS and Worker bindings.");
  if (res.status === 409) throw new Error("Worker name taken. Check the existing deployment before retrying.");
  if (!res.ok) throw new Error("Cloudflare request failed (" + res.status + "). Check account permissions.");
  const data = await res.json();
  if (!data.success) throw new Error("Cloudflare did not confirm the request.");
  return data;
}

// POST conflicts on an existing name. A retry also needs the original
// install tag, an unchanged Worker ID and proof that no version exists.
export function checkClaim(worker, name, tag) {
  if (!/^[0-9a-f]{32}$/.test(worker?.id ?? "") || worker.name !== name || worker.deployed_on != null ||
      worker.tags?.length !== 1 || worker.tags[0] !== tag || worker.subdomain?.enabled || worker.subdomain?.previews_enabled ||
      !worker.references || Object.values(worker.references).some((refs) => !Array.isArray(refs) || refs.length) ||
      worker.tail_consumers?.length) {
    throw new Error("Cannot confirm an empty Worker from this setup. Check the existing deployment.");
  }
}

export async function claimWorker(account, name, profile, tag, current) {
  if (!/^[0-9a-f]{32}$/.test(account)) throw new Error("Check the Cloudflare account.");
  const url = "accounts/" + account + "/workers/workers";
  if (!current) {
    const { result } = await api(profile, url, {
      name, tags: [tag], subdomain: { enabled: false, previews_enabled: false },
    });
    checkClaim(result, name, tag);
    return result.id;
  }
  checkClaim(current, name, tag);
  const path = url + "/" + current.id;
  const { result: versions } = await api(profile, path + "/versions");
  if (!Array.isArray(versions) || versions.length) throw new Error("Worker already has versions. Inspect them before continuing.");
  const { result } = await api(profile, path);
  checkClaim(result, name, tag);
  if (result.id !== current.id) throw new Error("Worker identity changed. Check the deployment.");
  return result.id;
}

// A name reserved for one deployment has no script, public URL,
// version or resources. Never delete by name or force removal.
export async function releaseClaim(account, profile, guard) {
  const path = "accounts/" + account + "/workers/workers/" + guard.id;
  const { result } = await api(profile, path);
  checkClaim(result, guard.name, guard.tag);
  if (result.id !== guard.id) throw new Error("Reservation changed. Check the Worker identity.");
  await claimWorker(account, guard.name, profile, guard.tag, result);
  await api(profile, path, undefined, "DELETE");
}

export async function routes(zone, profile) {
  if (!/^[0-9a-f]{32}$/.test(zone)) throw new Error("Check the deployment zone.");
  const data = await api(profile, "zones/" + zone + "/workers/routes");
  if (!Array.isArray(data.result) || data.result_info?.total_pages > 1) {
    throw new Error("Could not verify zone routes. Grant workers-routes.read.");
  }
  return data.result;
}

// cf deploy can overwrite a conflicting DNS record in noninteractive mode.
// Attach only this origin and let Cloudflare reject concurrent claims.
export async function attachDomain(profile, account, name, hostname, zone) {
  if (![account, zone].every((id) => /^[0-9a-f]{32}$/.test(id))) throw new Error("Check the account and zone.");
  await api(profile, "accounts/" + account + "/workers/scripts/" + encodeURIComponent(name) + "/domains/records", {
    override_scope: false, override_existing_origin: false, override_existing_dns_record: false,
    origins: [{ hostname, zone_id: zone, enabled: true, previews_enabled: false }],
  }, "PUT");
}
