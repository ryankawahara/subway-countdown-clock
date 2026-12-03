-- A clock (one Pi, or one browser tab acting as a clock), identified by a long
-- random id that only the clock knows. Its config is JSON set from /setup.
CREATE TABLE devices (
  device_id  TEXT PRIMARY KEY,
  config     TEXT,               -- JSON, null until first paired
  updated_at INTEGER NOT NULL    -- epoch ms
);

-- Short codes a clock shows while waiting to be paired. Single use, 10 min.
CREATE TABLE pair_codes (
  code       TEXT PRIMARY KEY,
  device_id  TEXT NOT NULL,
  expires_at INTEGER NOT NULL    -- epoch ms
);
CREATE INDEX pair_codes_device ON pair_codes (device_id);

-- Keys handed to a browser when it pairs; they let it edit that clock's config.
CREATE TABLE edit_keys (
  edit_key   TEXT PRIMARY KEY,
  device_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL    -- epoch ms
);
