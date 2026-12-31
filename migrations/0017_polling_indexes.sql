-- Hot polling paths: each member's last message time in room_status,
-- and the edited/deleted set in sync (partial index). Both are read
-- on every web poll; without them each poll scans the room's
-- messages once per member (D1 bills rows read).
CREATE INDEX IF NOT EXISTS idx_messages_room_author
  ON messages (room_id, author_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_changed
  ON messages (room_id)
  WHERE edited_at IS NOT NULL OR deleted_at IS NOT NULL;
