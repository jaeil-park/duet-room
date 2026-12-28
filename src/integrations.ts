import { hashToken } from "./auth.js";
import { createParticipant } from "./participants.js";
import { canManageRoom, RoomError, sendMessage } from "./rooms.js";
import type { Env, Message, Participant } from "./types.js";

type Kind = "discord" | "slack" | "generic";

function cleanKind(value: unknown): Kind {
  if (value === "discord" || value === "slack" || value === "generic") return value;
  throw new RoomError("kind must be discord, slack, or generic.");
}

async function requireManager(env: Env, actor: Participant, roomId: string) {
  if (!(await canManageRoom(env, actor, roomId))) {
    throw new RoomError("Only an admin or room operator can manage integrations.", 403);
  }
}

export async function listIntegrations(env: Env, actor: Participant, roomId: string) {
  await requireManager(env, actor, roomId);
  const { results } = await env.DB.prepare(
    "SELECT id, kind, direction, url, participant_id, created_at FROM integrations WHERE room_id = ? ORDER BY created_at",
  )
    .bind(roomId)
    .all<{ id: string; kind: string; direction: string; url: string | null; participant_id: string | null; created_at: string }>();
  return results.map((r) => ({
    id: r.id,
    kind: r.kind,
    direction: r.direction,
    // Never echo a full webhook URL back; host only.
    urlHost: r.url ? new URL(r.url).host : null,
    participantId: r.participant_id,
    createdAt: r.created_at,
  }));
}

export async function createIntegration(
  env: Env,
  actor: Participant,
  roomId: string,
  input: { kind?: unknown; direction?: unknown; url?: unknown; name?: unknown },
) {
  await requireManager(env, actor, roomId);
  const kind = cleanKind(input.kind);
  const direction = input.direction === "in" ? "in" : "out";
  const id = crypto.randomUUID();
  if (direction === "out") {
    if (typeof input.url !== "string") throw new RoomError("url is required.");
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw new RoomError("url must be a valid https URL.");
    }
    if (parsed.protocol !== "https:") throw new RoomError("url must be https.");
    await env.DB.prepare(
      "INSERT INTO integrations (id, room_id, kind, direction, url, created_by) VALUES (?, ?, ?, 'out', ?, ?)",
    )
      .bind(id, roomId, kind, parsed.toString(), actor.id)
      .run();
    return { id, kind, direction, roomId };
  }
  const name =
    typeof input.name === "string" && input.name.trim()
      ? input.name.trim().slice(0, 80)
      : kind === "discord"
        ? "디스코드"
        : kind === "slack"
          ? "슬랙"
          : "외부 연동";
  const bot = await createParticipant(env, {
    displayName: name,
    kind: "agent",
    roomIds: [roomId],
  });
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const token = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  await env.DB.prepare(
    "INSERT INTO integrations (id, room_id, kind, direction, token_hash, participant_id, created_by) VALUES (?, ?, ?, 'in', ?, ?, ?)",
  )
    .bind(id, roomId, kind, await hashToken(token), bot.participant.id, actor.id)
    .run();
  return { id, kind, direction, roomId, token, participant: bot.participant };
}

export async function deleteIntegration(
  env: Env,
  actor: Participant,
  roomId: string,
  integrationId: string,
) {
  await requireManager(env, actor, roomId);
  const result = await env.DB.prepare(
    "DELETE FROM integrations WHERE id = ? AND room_id = ?",
  )
    .bind(integrationId, roomId)
    .run();
  if (!result.meta.changes) throw new RoomError("Integration not found.", 404);
  return { deleted: true };
}

/** Fan a room message out to Discord/Slack/generic webhooks. */
export function dispatchIntegrations(
  env: Env,
  ctx: ExecutionContext | undefined,
  message: Message,
): void {
  const work =
    (async () => {
      const { results } = await env.DB.prepare(
        "SELECT kind, url, participant_id FROM integrations WHERE room_id = ? AND direction = 'out'",
      )
        .bind(message.roomId)
        .all<{ kind: string; url: string; participant_id: string | null }>();
      const room = await env.DB.prepare("SELECT name FROM rooms WHERE id = ?")
        .bind(message.roomId)
        .first<{ name: string }>();
      const text = `[${room?.name ?? message.roomId}] ${message.authorName}: ${message.body}`;
      await Promise.all(
        results.map(async (r) => {
          if (r.participant_id && r.participant_id === message.authorId) return;
          const payload =
            r.kind === "discord"
              ? { content: text.slice(0, 1900) }
              : r.kind === "slack"
                ? { text }
                : { roomId: message.roomId, author: message.authorName, body: message.body, messageId: message.id };
          await fetch(r.url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }).catch(() => {});
        }),
      );
    })().catch(() => {});
  if (ctx) ctx.waitUntil(work);
}

/** Incoming webhook: Discord/Slack/generic payloads become room messages. */
export async function receiveIntegration(
  env: Env,
  token: string,
  payload: Record<string, unknown> | null,
) {
  const row = await env.DB.prepare(
    "SELECT room_id, kind, participant_id FROM integrations WHERE token_hash = ? AND direction = 'in'",
  )
    .bind(await hashToken(token))
    .first<{ room_id: string; kind: string; participant_id: string }>();
  if (!row) throw new RoomError("Integration not found.", 404);
  const body =
    typeof payload?.content === "string"
      ? payload.content
      : typeof payload?.text === "string"
        ? payload.text
        : typeof payload?.body === "string"
          ? payload.body
          : "";
  if (!body.trim()) throw new RoomError("No message text in payload.");
  const participant = await env.DB.prepare(
    "SELECT id, display_name, kind, is_admin FROM participants WHERE id = ? AND deleted_at IS NULL",
  )
    .bind(row.participant_id)
    .first<{ id: string; display_name: string; kind: "human" | "agent"; is_admin: number }>();
  if (!participant) throw new RoomError("Integration participant is gone.", 410);
  const actor: Participant = {
    id: participant.id,
    displayName: participant.display_name,
    kind: participant.kind,
    isAdmin: participant.is_admin === 1,
    aliases: [],
    mentionName: participant.display_name,
    needsNaming: false,
    suggestedName: null,
    publicProfile: null,
    tokenExpiresAt: null,
  };
  const sent = await sendMessage(env, actor, row.room_id, body.slice(0, 4000));
  return { ok: true, messageId: sent.id };
}
