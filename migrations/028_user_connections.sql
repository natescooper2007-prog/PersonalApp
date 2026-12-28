-- Multi-user, part 2: each person's own connections (Brightspace feed, Garmin key,
-- recipe site, Google Sheets, portfolio, Gmail intake), replacing the per-person
-- environment variables. Google Calendar stays in oauth_connections.
CREATE TABLE user_connections (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (
    'brightspace', 'garmin', 'recipe_site', 'work_sheet', 'dragonvale_sheet', 'portfolio', 'email_intake'
  )),
  -- Settings that aren't secret: a sheet ID, tab names, a site address.
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- The secret (feed URL, API key), encrypted with core/token-crypto.js. Never sent to the browser.
  secret_encrypted TEXT,
  -- Shown as "saved, ends in …".
  secret_hint TEXT CHECK (secret_hint IS NULL OR length(secret_hint) <= 8),
  -- Gmail intake: SHA-256 of the webhook token, to find whose email it is.
  lookup_hash TEXT UNIQUE,
  last_ok_at TIMESTAMPTZ,
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 500),
  last_attempt_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, kind)
);
CREATE INDEX user_connections_kind_idx ON user_connections (kind);

-- Settings for the whole hub (not per person), e.g. the default Claude cap and
-- which environment variables were already moved into the owner's connections.
CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
