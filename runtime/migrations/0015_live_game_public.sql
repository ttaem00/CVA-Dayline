-- Only explicitly approved public facts and opaque publication/control metadata.
CREATE TABLE live_game_channels (
  uid TEXT PRIMARY KEY, channel_id TEXT NOT NULL,
  policy_generation INTEGER NOT NULL CHECK(policy_generation > 0),
  visible INTEGER NOT NULL CHECK(visible IN (0,1)),
  active_epoch INTEGER NOT NULL DEFAULT 0, active_broadcast_id TEXT,
  public_revision INTEGER NOT NULL DEFAULT 1, updated_at_ms INTEGER NOT NULL
);
CREATE TABLE live_game_receipts (
  uid TEXT NOT NULL, kind TEXT NOT NULL, semantic_id TEXT NOT NULL,
  action_hash TEXT NOT NULL, operation_token TEXT NOT NULL,
  receipt_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
  PRIMARY KEY(uid,kind,semantic_id)
);
CREATE TABLE live_game_activations (
  uid TEXT NOT NULL, policy_generation INTEGER NOT NULL,
  broadcast_id TEXT NOT NULL, broadcast_epoch INTEGER NOT NULL,
  activation_id TEXT NOT NULL, receipt_json TEXT NOT NULL,
  PRIMARY KEY(uid,policy_generation,broadcast_id),
  UNIQUE(uid,policy_generation,broadcast_epoch)
);
CREATE TABLE live_game_snapshots (
  uid TEXT NOT NULL, policy_generation INTEGER NOT NULL,
  broadcast_id TEXT NOT NULL, broadcast_epoch INTEGER NOT NULL,
  publication_seq INTEGER NOT NULL, publication_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL, grants_json TEXT NOT NULL,
  invalidated INTEGER NOT NULL DEFAULT 0 CHECK(invalidated IN (0,1)),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(uid,policy_generation,broadcast_id)
);
CREATE TABLE live_game_revoked_grants (
  uid TEXT NOT NULL, policy_generation INTEGER NOT NULL,
  broadcast_id TEXT NOT NULL, grant_id TEXT NOT NULL,
  PRIMARY KEY(uid,policy_generation,broadcast_id,grant_id)
);
CREATE TABLE live_game_nonces (capability TEXT NOT NULL, nonce TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL, PRIMARY KEY(capability,nonce));
CREATE TABLE live_game_health (
  uid TEXT NOT NULL, policy_generation INTEGER NOT NULL,
  broadcast_id TEXT NOT NULL, broadcast_epoch INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('OPEN','CLOSE','UNKNOWN')),
  checked_at_ms INTEGER NOT NULL,
  PRIMARY KEY(uid,policy_generation,broadcast_id)
);
