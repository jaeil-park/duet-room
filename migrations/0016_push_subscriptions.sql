-- Web Push subscriptions (phone/desktop notifications for new
-- messages). One row per browser; endpoint is the push service URL
-- the browser handed out (see src/push.ts).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint       TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  p256dh         TEXT NOT NULL,
  auth           TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_participant
  ON push_subscriptions(participant_id);
