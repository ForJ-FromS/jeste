// VAPID 키 생성 (Node 18+): node gen-vapid.mjs
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
console.log("VAPID_PUBLIC  (wrangler.toml [vars]에):", pub);
console.log("VAPID_PRIVATE (npx wrangler secret put VAPID_PRIVATE 에 붙여넣기):", jwk.d);
