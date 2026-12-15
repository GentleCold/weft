import { createRemoteJWKSet, jwtVerify } from "jose";

export interface Approval {
  ACCESS_ISSUER: string;
  ACCESS_AUD: string;
  WEFT_APPROVER_EMAIL: string;
}

let keys: ReturnType<typeof createRemoteJWKSet> | undefined;
let issuer: string | undefined;

async function authorized(request: Request, env: Approval) {
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!jwt || jwt.length > 16384 || !env.ACCESS_AUD || !env.WEFT_APPROVER_EMAIL ||
      !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.ACCESS_ISSUER)) return false;
  // Pin the key source to deployment configuration. Reuse the JWKS cache
  // across requests, including its cooldown when an unknown kid arrives.
  if (!keys || issuer !== env.ACCESS_ISSUER) {
    issuer = env.ACCESS_ISSUER;
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
  }
  try {
    const { payload } = await jwtVerify(jwt, keys, {
      issuer, audience: env.ACCESS_AUD, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "email"],
    });
    return payload.type === "app" && typeof payload.email === "string" &&
      payload.email.trim().toLowerCase() === env.WEFT_APPROVER_EMAIL;
  } catch {
    return false;
  }
}

export async function approve(request: Request, env: Approval, hub: Fetcher) {
  const url = new URL(request.url);
  if (!await authorized(request, env)) {
    return new Response("Sign in through Cloudflare Access. Check the application path and allowed email.", {
      status: 403, headers: { "Cache-Control": "no-store" },
    });
  }
  if (request.method === "GET") return approvalPage();
  if (request.method !== "POST" || request.headers.get("Origin") !== url.origin ||
      request.headers.get("X-Weft-Approval") !== "1" || request.headers.get("Content-Length") !== "32") {
    return new Response(null, { status: 403 });
  }
  const id = await request.text();
  if (!/^[a-f0-9]{32}$/.test(id)) return new Response(null, { status: 400 });
  return hub.fetch("https://internal/weft/approve", { method: "POST", body: id });
}

function approvalPage() {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Weft · Pair a device</title>
<style nonce="${nonce}">body{max-width:27rem;margin:12vh auto;padding:1.5rem;color:#202222;font:17px/1.55 system-ui}
strong{color:#00695b}button,input{display:block;font:inherit;padding:.65rem;border:1px solid;border-radius:6px}
input{box-sizing:border-box;font:14px monospace;width:100%;margin:1rem 0}button{background:#cdf0e3;cursor:pointer}
output{display:block;margin-top:2rem;font-weight:bold}</style>
<strong>Weft</strong><h1>Pair a device</h1>
<p>Check that the request ID matches the one on your device. Only continue if you started this request.</p>
<form><label>Request ID<input required pattern="[a-f0-9]{32}" maxlength="32" autocomplete="off"></label>
<button>Approve device</button></form><output aria-live="polite"></output>
<p>Approval grants this device access to your machines. Never approve a request from someone else.</p>
<script nonce="${nonce}">
const field=document.querySelector('input'), result=document.querySelector('output');
field.value=location.hash.slice(1);
history.replaceState(null,'',location.pathname);
document.querySelector('form').onsubmit=async event=>{
  event.preventDefault();
  const button=document.querySelector('button');
  button.disabled=true;
  try {
    const reply=await fetch(location.pathname,{method:'POST',headers:{'X-Weft-Approval':'1'},body:field.value});
    if(!reply.ok || await reply.text()!=='approved') throw Error();
    result.textContent='Approved. Return to Weft.';
  } catch {
    result.textContent='Check the ID or start a new request.';
    button.disabled=false;
  }
};
</script></html>`, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store",
    "Content-Security-Policy": `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  } });
}
