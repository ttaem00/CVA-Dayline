-- Preserve existing all-schedule change notifications; prestart remains confirmed-only.
ALTER TABLE push_subscriptions ADD COLUMN notify_tentative INTEGER NOT NULL DEFAULT 1 CHECK (notify_tentative IN (0, 1));
