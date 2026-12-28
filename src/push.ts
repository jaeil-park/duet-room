/**
 * Web Push (phone / desktop notifications) for new room messages.
 *
 * Configured with one Worker secret (never hardcode it):
 *   VAPID_PRIVATE_JWK  the VAPID key pair as an EC P-256 private JWK
 *                      ({"kty":"EC","crv":"P-256","x","y","d"}).
 * The public key is derived from its x/y, so there is nothing else to
 * keep in sync. When the secret is unset every route reports push as
 * unavailable and sending is a no-op.
 *
 * Browsers subscribe from the chat page (POST /api/push/subscribe);
 * each new message is pushed to the other room members' subscriptions,
 * encrypted per RFC 8291 (aes128gcm) and signed per RFC 8292 (VAPID).
 * Endpoints are limited to the big browser push services so a token
 * holder cannot make the Worker POST to arbitrary hosts. A push
 * service answering 404/410 means the subscription is gone; it is
 * deleted.
 */

import type { Env, Message, Participant } from "./types.js";
import { RoomError } from "./rooms.js";

const PREVIEW_CHARS = 140;
const ALLOWED_PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)notify\.windows\.com$/,
  /(^|\.)push\.apple\.com$/,
];

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(text: string): Uint8Array {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

interface VapidKeys {
  jwk: JsonWebKey;
  publicKey: string; // base64url of the 65-byte uncompressed point
}

function vapidKeys(env: Env): VapidKeys | null {
  const raw = env.VAPID_PRIVATE_JWK;
  if (!raw) return null;
  try {
    const jwk = JSON.parse(raw) as JsonWebKey;
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y || !jwk.d) {
      return null;
    }
    const point = concat(new Uint8Array([4]), fromB64url(jwk.x), fromB64url(jwk.y));
    return { jwk, publicKey: b64url(point) };
  } catch {
    return null;
  }
}

/** Public VAPID key for PushManager.subscribe, or null if push is off. */
export function vapidPublicKey(env: Env): string | null {
  return vapidKeys(env)?.publicKey ?? null;
}

async function vapidAuthorization(
  keys: VapidKeys,
  endpoint: string,
  subject: string,
): Promise<string> {
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(
    enc.encode(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  );
  const key = await crypto.subtle.importKey(
    "jwk",
    { ...keys.jwk, key_ops: ["sign"], ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      enc.encode(`${header}.${claims}`),
    ),
  );
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${keys.publicKey}`;
}

async function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info },
      key,
      length * 8,
    ),
  );
}

/** RFC 8291 aes128gcm encryption of one payload for one subscription. */
async function encryptPayload(
  payload: Uint8Array,
  p256dh: string,
  auth: string,
): Promise<Uint8Array> {
  const uaPublic = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  const local = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const asPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", local.publicKey)) as ArrayBuffer,
  );
  const uaKey = await crypto.subtle.importKey(
    "raw",
    uaPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      local.privateKey,
      256,
    ),
  );
  const ikm = await hkdf(
    authSecret,
    ecdhSecret,
    concat(enc.encode("WebPush: info\0"), uaPublic, asPublic),
    32,
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, [
    "encrypt",
  ]);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      aesKey,
      concat(payload, new Uint8Array([2])),
    ),
  );
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

function allowedEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      ALLOWED_PUSH_HOSTS.some((re) => re.test(u.hostname))
    );
  } catch {
    return false;
  }
}

interface SubscriptionRow {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Store (or refresh) a browser's push subscription for this participant. */
export async function saveSubscription(
  env: Env,
  participant: Participant,
  body: unknown,
): Promise<{ ok: true }> {
  if (!vapidKeys(env)) throw new RoomError("이 방은 알림이 아직 설정되지 않았어요.", 503);
  const sub = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const endpoint = sub?.endpoint;
  const p256dh = sub?.keys?.p256dh;
  const auth = sub?.keys?.auth;
  if (
    typeof endpoint !== "string" ||
    endpoint.length > 1024 ||
    typeof p256dh !== "string" ||
    typeof auth !== "string" ||
    p256dh.length > 200 ||
    auth.length > 100
  ) {
    throw new RoomError("Body must be a PushSubscription JSON.");
  }
  if (!allowedEndpoint(endpoint)) {
    throw new RoomError("지원하지 않는 푸시 서비스 주소예요.");
  }
  if (fromB64url(p256dh).length !== 65 || fromB64url(auth).length !== 16) {
    throw new RoomError("Push subscription keys have the wrong size.");
  }
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (endpoint, participant_id, p256dh, auth)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       participant_id = excluded.participant_id,
       p256dh = excluded.p256dh,
       auth = excluded.auth`,
  )
    .bind(endpoint, participant.id, p256dh, auth)
    .run();
  return { ok: true };
}

/** Remove one of this participant's subscriptions. */
export async function deleteSubscription(
  env: Env,
  participant: Participant,
  body: unknown,
): Promise<{ ok: true }> {
  const endpoint = (body as { endpoint?: unknown } | null)?.endpoint;
  if (typeof endpoint !== "string") throw new RoomError('Body must be JSON: { "endpoint": "..." }');
  await env.DB.prepare(
    `DELETE FROM push_subscriptions WHERE endpoint = ? AND participant_id = ?`,
  )
    .bind(endpoint, participant.id)
    .run();
  return { ok: true };
}

interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
}

async function sendOne(
  env: Env,
  keys: VapidKeys,
  row: SubscriptionRow,
  payload: PushPayload,
): Promise<boolean> {
  try {
    const body = await encryptPayload(
      enc.encode(JSON.stringify(payload)),
      row.p256dh,
      row.auth,
    );
    const res = await fetch(row.endpoint, {
      method: "POST",
      headers: {
        authorization: await vapidAuthorization(
          keys,
          row.endpoint,
          env.VAPID_SUBJECT ?? "https://github.com/jaeil-park/duet-room",
        ),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "86400",
        urgency: "high",
      },
      body,
    });
    if (res.status === 404 || res.status === 410) {
      await env.DB.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`)
        .bind(row.endpoint)
        .run();
    } else if (!res.ok) {
      // Status only: the endpoint URL is a per-device capability.
      console.error(`duet-room: push send failed with status ${res.status}.`);
    }
    return res.ok;
  } catch {
    console.error("duet-room: push send request failed.");
    return false;
  }
}

function previewText(message: Message): string {
  if (message.deleted) return "";
  const text = message.body.trim();
  if (!text) return message.attachments?.length ? "(파일)" : "";
  const chars = [...text];
  return chars.length <= PREVIEW_CHARS
    ? text
    : chars.slice(0, PREVIEW_CHARS).join("") + "…";
}

/**
 * Push a new message to every other member of its room who has a
 * subscription. Runs in the background; never fails the send.
 */
export function notifyPush(
  env: Env,
  ctx: ExecutionContext | undefined,
  message: Message,
): void {
  const keys = vapidKeys(env);
  if (!keys) return;
  const task = (async () => {
    const rows = await env.DB.prepare(
      `SELECT ps.endpoint, ps.p256dh, ps.auth
         FROM push_subscriptions ps
         JOIN room_members rm
           ON rm.participant_id = ps.participant_id AND rm.room_id = ?
        WHERE ps.participant_id != ?`,
    )
      .bind(message.roomId, message.authorId)
      .all<SubscriptionRow>();
    const payload: PushPayload = {
      title: message.authorName,
      body: previewText(message),
      url: "/",
      tag: `room-${message.roomId}`,
    };
    await Promise.all(
      (rows.results ?? []).map((row) => sendOne(env, keys, row, payload)),
    );
  })().catch(() => {
    console.error("duet-room: push dispatch failed.");
  });
  if (ctx) ctx.waitUntil(task);
}

/** Send a test notification to the caller's own subscriptions. */
export async function sendTestPush(
  env: Env,
  participant: Participant,
): Promise<{ sent: number }> {
  const keys = vapidKeys(env);
  if (!keys) throw new RoomError("이 방은 알림이 아직 설정되지 않았어요.", 503);
  const rows = await env.DB.prepare(
    `SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE participant_id = ?`,
  )
    .bind(participant.id)
    .all<SubscriptionRow>();
  const results = await Promise.all(
    (rows.results ?? []).map((row) =>
      sendOne(env, keys, row, {
        title: "듀엣방",
        body: "알림이 켜졌어요. 새 메시지가 오면 이렇게 알려드릴게요.",
        url: "/",
        tag: "duet-room-test",
      }),
    ),
  );
  return { sent: results.filter(Boolean).length };
}
