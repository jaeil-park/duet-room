/**
 * File attachments: bytes in Workers KV (binding FILES), metadata rows
 * in D1 (attachments table). Upload first, then reference the returned
 * id as attachment_ids when sending a message.
 *
 * Safety model: extension allowlist with a canonical content type per
 * extension (the client-supplied type is never trusted). Executables,
 * scripts, HTML, and SVG are rejected outright — SVG can carry script,
 * and user HTML is never served inline. Downloads require auth and
 * room membership; tokens never appear in file URLs.
 */

import { requireMembership, RoomError } from "./rooms.js";
import type { Attachment, Env, Participant } from "./types.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

/** Daily upload caps per participant (env-overridable, see types.ts). */
export const DEFAULT_UPLOAD_DAILY_LIMIT_COUNT = 100;
export const DEFAULT_UPLOAD_DAILY_LIMIT_BYTES = 200 * 1024 * 1024;
/** Hours an unattached upload survives before cleanup (env-overridable). */
export const DEFAULT_UNATTACHED_TTL_HOURS = 24;

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function uploadLimits(env: Env): { count: number; bytes: number } {
  return {
    count: positiveInt(
      env.UPLOAD_DAILY_LIMIT_COUNT,
      DEFAULT_UPLOAD_DAILY_LIMIT_COUNT,
    ),
    bytes: positiveInt(
      env.UPLOAD_DAILY_LIMIT_BYTES,
      DEFAULT_UPLOAD_DAILY_LIMIT_BYTES,
    ),
  };
}

export function unattachedTtlHours(env: Env): number {
  return positiveInt(
    env.UNATTACHED_FILE_TTL_HOURS,
    DEFAULT_UNATTACHED_TTL_HOURS,
  );
}

/** Allowed extension -> canonical content type served back. */
const ALLOWED_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  zip: "application/zip",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Types safe to show inline in the browser; everything else downloads. */
const INLINE_PREFIXES = ["image/", "application/pdf", "text/"];

export function isInlineType(contentType: string): boolean {
  return INLINE_PREFIXES.some((prefix) => contentType.startsWith(prefix));
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Strip path separators/control chars, cap length, keep the extension. */
export function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"]/g, "")
    .trim()
    .replace(/^\.+/, "");
  const name = cleaned || "file";
  if (name.length <= 120) return name;
  const ext = extensionOf(name);
  const stem = name.slice(0, 120 - (ext ? ext.length + 1 : 0));
  return ext ? `${stem}.${ext}` : stem;
}

function requireFiles(env: Env): KVNamespace {
  if (!env.FILES) {
    throw new RoomError(
      "파일 저장소(KV)가 아직 연결되지 않았어요. 관리자에게 알려주세요.",
      503,
    );
  }
  return env.FILES;
}

interface AttachmentRow {
  id: string;
  room_id: string;
  uploader_id: string;
  message_id: number | null;
  name: string;
  content_type: string;
  size: number;
  created_at: string;
}

export function attachmentFromRow(row: {
  id: string;
  name: string;
  content_type: string;
  size: number;
}): Attachment {
  return {
    id: row.id,
    name: row.name,
    contentType: row.content_type,
    size: row.size,
    url: `/api/files/${row.id}`,
  };
}

/**
 * Store one uploaded file (multipart field "file") for a room member.
 * The file is unattached until a message references its id.
 */
export async function uploadFile(
  env: Env,
  participant: Participant,
  roomId: string,
  file: File,
): Promise<Attachment> {
  await requireMembership(env, participant, roomId);
  const kv = requireFiles(env);

  const name = sanitizeFilename(file.name || "file");
  const ext = extensionOf(name);
  const contentType = ALLOWED_TYPES[ext];
  if (!contentType) {
    throw new RoomError(
      `'.${ext || "?"}' 파일은 올릴 수 없어요. 이미지(png/jpg/gif/webp), ` +
        "pdf, txt/md/csv/json, zip, mp3/wav/mp4, docx/xlsx/pptx만 가능해요. " +
        "(실행 파일·스크립트·html·svg는 보안상 막혀 있어요.)",
      415,
    );
  }
  if (file.size === 0) {
    throw new RoomError("빈 파일은 올릴 수 없어요.", 400);
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new RoomError(
      `파일이 너무 커요. 최대 10MB까지 올릴 수 있어요. (지금 ${(file.size / 1024 / 1024).toFixed(1)}MB)`,
      413,
    );
  }

  // Daily quota (UTC day): bounds KV growth from a runaway client.
  // Counts every upload today, attached or not.
  const limits = uploadLimits(env);
  const usage = await env.DB.prepare(
    `SELECT COUNT(*) AS upload_count,
            COALESCE(SUM(size), 0) AS upload_bytes
       FROM attachments
      WHERE uploader_id = ?
        AND created_at >= datetime('now', 'start of day')`,
  )
    .bind(participant.id)
    .first<{ upload_count: number; upload_bytes: number }>();
  if (
    (usage?.upload_count ?? 0) >= limits.count ||
    (usage?.upload_bytes ?? 0) + file.size > limits.bytes
  ) {
    throw new RoomError(
      `오늘 업로드 한도에 닿았어요. (하루 최대 ${limits.count}개, ` +
        `${Math.round(limits.bytes / 1024 / 1024)}MB) 내일 다시 올려주세요.`,
      429,
    );
  }

  // Opportunistic cleanup of expired unattached uploads, so orphans
  // do not accumulate even without the scheduled trigger. Best-effort:
  // a cleanup failure never blocks the upload itself.
  await cleanupUnattachedFiles(env).catch(() => {});

  const id = crypto.randomUUID();
  const bytes = await file.arrayBuffer();
  const createdAt = new Date().toISOString();
  await kv.put(id, bytes, {
    metadata: {
      name,
      contentType,
      size: file.size,
      uploader: participant.id,
      roomId,
      createdAt,
    },
  });
  await env.DB.prepare(
    `INSERT INTO attachments (id, room_id, uploader_id, message_id, name, content_type, size)
     VALUES (?, ?, ?, NULL, ?, ?, ?)`,
  )
    .bind(id, roomId, participant.id, name, contentType, file.size)
    .run();

  return { id, name, contentType, size: file.size, url: `/api/files/${id}` };
}

/**
 * Serve a file's bytes to a member of the file's room. Auth is the
 * caller's bearer token (checked before this runs); the URL itself
 * carries no secret.
 */
export async function downloadFile(
  env: Env,
  participant: Participant,
  fileId: string,
): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT id, room_id, uploader_id, message_id, name, content_type, size, created_at
       FROM attachments WHERE id = ?`,
  )
    .bind(fileId)
    .first<AttachmentRow>();
  if (!row) throw new RoomError("파일을 찾을 수 없어요.", 404);
  // Membership in the file's room is the ACL (404-style, no leak).
  await requireMembership(env, participant, row.room_id);
  const kv = requireFiles(env);

  const bytes = await kv.get(row.id, "arrayBuffer");
  if (!bytes) throw new RoomError("파일 내용을 찾을 수 없어요.", 404);

  const disposition = isInlineType(row.content_type) ? "inline" : "attachment";
  const encodedName = encodeURIComponent(row.name);
  return new Response(bytes, {
    headers: {
      "content-type": row.content_type,
      "content-length": String(row.size),
      "content-disposition":
        `${disposition}; filename*=UTF-8''${encodedName}`,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

/**
 * Delete unattached uploads older than the TTL (default 24h): files
 * that were uploaded but never sent with a message. Removes both the
 * KV bytes and the metadata row. Attached files are never touched.
 * Runs opportunistically on upload, from the hourly scheduled
 * trigger, and via the admin cleanup endpoint. Returns how many
 * files were removed (one bounded batch per call).
 */
export async function cleanupUnattachedFiles(
  env: Env,
  batchLimit = 50,
): Promise<{ deleted: number }> {
  const kv = env.FILES;
  if (!kv) return { deleted: 0 };
  const ttl = unattachedTtlHours(env);
  const { results } = await env.DB.prepare(
    `SELECT id FROM attachments
      WHERE message_id IS NULL
        AND created_at < datetime('now', ?)
      ORDER BY created_at ASC
      LIMIT ?`,
  )
    .bind(`-${ttl} hours`, batchLimit)
    .all<{ id: string }>();

  let deleted = 0;
  for (const row of results) {
    // Re-check unattached at delete time: a send may have claimed the
    // file between the SELECT and now.
    const removed = await env.DB.prepare(
      `DELETE FROM attachments WHERE id = ? AND message_id IS NULL`,
    )
      .bind(row.id)
      .run();
    if (removed.meta.changes === 1) {
      await kv.delete(row.id).catch(() => {});
      deleted++;
    }
  }
  return { deleted };
}

/**
 * Inputs an MCP client can hand over in place of multipart: exactly
 * one of base64 bytes, plain UTF-8 text, or a public https URL the
 * server fetches. Every path ends in uploadFile, so the allowlist,
 * size cap, daily quota and membership checks are the same as REST.
 */
export interface FileSource {
  contentBase64?: string;
  contentText?: string;
  url?: string;
}

export const MAX_REMOTE_REDIRECTS = 3;
const REMOTE_FETCH_TIMEOUT_MS = 15_000;

/** Bytes from a base64 string (a data: URL prefix is accepted). */
export function decodeBase64(raw: string): Uint8Array {
  const body = raw.replace(/^data:[^,]*;base64,/i, "").replace(/\s+/g, "");
  // Reject before decoding: 4 chars carry 3 bytes.
  if (Math.floor((body.length * 3) / 4) > MAX_FILE_BYTES + 2) {
    throw new RoomError("파일이 너무 커요. 최대 10MB까지 올릴 수 있어요.", 413);
  }
  let binary: string;
  try {
    binary = atob(body);
  } catch {
    throw new RoomError("content_base64가 올바른 base64가 아니에요.", 400);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function ipv4Parts(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/** Loopback, private, link-local, CGNAT, multicast and reserved IPv4. */
function isNonPublicIpv4([a, b]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/**
 * Validate a URL the server is about to fetch for a client (SSRF
 * guard). https only on the default port, no credentials, no IP
 * literals other than public IPv4, no local-only hostnames, and not
 * this deployment itself. Workers egress cannot reach private networks
 * anyway; this keeps the rule explicit and portable.
 */
export function assertFetchableUrl(raw: string, selfHost?: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RoomError("url이 올바른 주소가 아니에요.", 400);
  }
  if (url.protocol !== "https:") {
    throw new RoomError("url은 https:// 주소만 받아요.", 400);
  }
  if (url.username || url.password || (url.port && url.port !== "443")) {
    throw new RoomError("url에 계정 정보나 다른 포트를 넣을 수 없어요.", 400);
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const blockedName =
    !host.includes(".") ||
    host === "localhost" ||
    /\.(localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(host);
  const ipv4 = ipv4Parts(host);
  if (
    blockedName ||
    host.startsWith("[") ||
    (ipv4 && isNonPublicIpv4(ipv4)) ||
    (selfHost && host === selfHost.toLowerCase())
  ) {
    throw new RoomError("그 주소에서는 파일을 가져올 수 없어요. 공개 https 주소만 돼요.", 400);
  }
  return url;
}

/** Fetch a public https file, re-checking every redirect, capped at 10MB. */
export async function fetchRemoteFile(
  raw: string,
  selfHost?: string,
): Promise<{ bytes: Uint8Array; name: string }> {
  let url = assertFetchableUrl(raw, selfHost);
  const signal = AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS);
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_REMOTE_REDIRECTS; hop++) {
    res = await fetch(url.toString(), {
      redirect: "manual",
      signal,
      headers: { "user-agent": "duet-room-file-fetch" },
    }).catch(() => {
      throw new RoomError("url에서 파일을 받지 못했어요.", 502);
    });
    if (res.status < 300 || res.status >= 400) break;
    const location = res.headers.get("location");
    if (!location || hop === MAX_REMOTE_REDIRECTS) {
      throw new RoomError("url이 너무 여러 번 다른 주소로 넘어가요.", 502);
    }
    url = assertFetchableUrl(new URL(location, url).toString(), selfHost);
  }
  if (!res || !res.ok || !res.body) {
    throw new RoomError(`url에서 파일을 받지 못했어요. (HTTP ${res?.status ?? "?"})`, 502);
  }
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_FILE_BYTES) {
    await res.body.cancel().catch(() => {});
    throw new RoomError("파일이 너무 커요. 최대 10MB까지 올릴 수 있어요.", 413);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_FILE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new RoomError("파일이 너무 커요. 최대 10MB까지 올릴 수 있어요.", 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  const lastSegment = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  return { bytes, name: lastSegment };
}

/**
 * Upload from a FileSource (MCP path). The filename decides the type,
 * exactly as with multipart; for a URL it defaults to the URL's last
 * path segment.
 */
export async function uploadFromSource(
  env: Env,
  participant: Participant,
  roomId: string,
  filename: string | undefined,
  source: FileSource,
  selfHost?: string,
): Promise<Attachment> {
  const given = [source.contentBase64, source.contentText, source.url]
    .filter((v) => v !== undefined).length;
  if (given !== 1) {
    throw new RoomError(
      "content_base64, content_text, url 중 하나만 넣어주세요.",
      400,
    );
  }
  // Membership first, so a non-member never makes the server fetch.
  await requireMembership(env, participant, roomId);

  let bytes: Uint8Array;
  let name = filename?.trim() ?? "";
  if (source.contentBase64 !== undefined) {
    bytes = decodeBase64(source.contentBase64);
  } else if (source.contentText !== undefined) {
    bytes = new TextEncoder().encode(source.contentText);
  } else {
    const fetched = await fetchRemoteFile(source.url!, selfHost);
    bytes = fetched.bytes;
    if (!name) name = fetched.name;
  }
  if (!name) {
    throw new RoomError("filename을 넣어주세요. 확장자로 파일 종류를 정해요.", 400);
  }
  return uploadFile(env, participant, roomId, new File([bytes], name));
}
