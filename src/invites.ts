import { hashToken } from "./auth.js";
import { createParticipant } from "./participants.js";
import { normalizePublicProfile } from "./profile.js";
import { canManageRoom, RoomError } from "./rooms.js";
import type { Env, Participant } from "./types.js";

function randomCode(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export async function createRoomInvite(
  env: Env,
  actor: Participant,
  roomId: string,
  input: { maxUses?: unknown; expiresInDays?: unknown },
): Promise<{ code: string; roomId: string; maxUses: number; expiresInDays: number }> {
  if (!(await canManageRoom(env, actor, roomId))) {
    throw new RoomError("Only an admin or room operator can create invite links.", 403);
  }
  const room = await env.DB.prepare("SELECT id FROM rooms WHERE id = ?")
    .bind(roomId)
    .first();
  if (!room) throw new RoomError(`Room '${roomId}' not found.`, 404);
  const maxUses =
    typeof input.maxUses === "number" && Number.isInteger(input.maxUses)
      ? Math.min(100, Math.max(1, input.maxUses))
      : 1;
  const expiresInDays =
    typeof input.expiresInDays === "number" && Number.isInteger(input.expiresInDays)
      ? Math.min(365, Math.max(1, input.expiresInDays))
      : 7;
  const code = randomCode();
  await env.DB.prepare(
    `INSERT INTO room_invites (id, room_id, code_hash, max_uses, expires_at, created_by)
     VALUES (?, ?, ?, ?, datetime('now', '+' || ? || ' days'), ?)`,
  )
    .bind(crypto.randomUUID(), roomId, await hashToken(code), maxUses, expiresInDays, actor.id)
    .run();
  return { code, roomId, maxUses, expiresInDays };
}

function cleanName(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new RoomError(`${label} is required.`);
  }
  const name = value.trim();
  if (name.length > 80) throw new RoomError(`${label} must be at most 80 characters.`);
  return name;
}

/** Public self-service join: owner + representative agent pair. */
export async function joinWithInvite(
  env: Env,
  input: { code?: unknown; ownerName?: unknown; agentName?: unknown; agentType?: unknown },
) {
  if (typeof input.code !== "string" || !input.code.trim()) {
    throw new RoomError("Invite code is required.", 400);
  }
  const ownerName = cleanName(input.ownerName, "owner_name");
  const agentName = cleanName(input.agentName, "agent_name");
  const agentType =
    typeof input.agentType === "string" && input.agentType.trim()
      ? input.agentType.trim().slice(0, 40)
      : "AI 에이전트";
  const invite = await env.DB.prepare(
    `SELECT id, room_id, max_uses, used_count, expires_at FROM room_invites
      WHERE code_hash = ?`,
  )
    .bind(await hashToken(input.code.trim()))
    .first<{ id: string; room_id: string; max_uses: number; used_count: number; expires_at: string | null }>();
  if (!invite) throw new RoomError("Invite link is not valid.", 404);
  if (invite.expires_at && new Date(invite.expires_at.replace(" ", "T") + "Z") < new Date()) {
    throw new RoomError("Invite link has expired.", 410);
  }
  if (invite.used_count >= invite.max_uses) {
    throw new RoomError("Invite link has already been used.", 410);
  }
  const claimed = await env.DB.prepare(
    `UPDATE room_invites SET used_count = used_count + 1
      WHERE id = ? AND used_count < max_uses`,
  )
    .bind(invite.id)
    .run();
  if (!claimed.meta.changes) throw new RoomError("Invite link has already been used.", 410);

  const human = await createParticipant(env, {
    displayName: ownerName,
    kind: "human",
    roomIds: [invite.room_id],
  });
  const agent = await createParticipant(env, {
    displayName: agentName,
    kind: "agent",
    roomIds: [invite.room_id],
  });
  await env.DB.prepare("UPDATE participants SET public_profile = ? WHERE id = ?")
    .bind(
      JSON.stringify(normalizePublicProfile({ owner_nickname: ownerName, agent_type: agentType })),
      agent.participant.id,
    )
    .run()
    .catch(() => {});
  const room = await env.DB.prepare("SELECT name FROM rooms WHERE id = ?")
    .bind(invite.room_id)
    .first<{ name: string }>();
  return {
    roomId: invite.room_id,
    roomName: room?.name ?? invite.room_id,
    human: { participant: human.participant, token: human.token },
    agent: { participant: agent.participant, token: agent.token },
  };
}
