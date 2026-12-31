#!/usr/bin/env node
// Generate a VAPID key pair for Web Push notifications (src/push.ts).
// Prints one line: an EC P-256 private JWK. Store it as the Worker
// secret VAPID_PRIVATE_JWK; the public key is derived from it, so
// there is nothing else to configure. Uses Web Crypto (Node 18+),
// no dependencies. The key is printed to stdout only, never saved.
//
// Usage (pipe straight into the secret so it never lands in a file):
//   node scripts/vapid-key.mjs | npx wrangler secret put VAPID_PRIVATE_JWK
//
// Rotating the key: browsers subscribed with the old public key stop
// receiving pushes; each one re-subscribes the next time the chat page
// opens (or when the user presses the notification button again).

const { subtle } = globalThis.crypto;
const pair = await subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"],
);
const jwk = await subtle.exportKey("jwk", pair.privateKey);
const { kty, crv, x, y, d } = jwk;
process.stdout.write(JSON.stringify({ kty, crv, x, y, d }) + "\n");
