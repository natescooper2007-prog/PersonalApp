-- DragonVale: rift dragons with their traits, "Got it" records for Undo, and favorites.

-- The dragons you have in the Rift, one row per dragon and trait (trait NULL =
-- no trait), with how many. A dragon's trait never changes: a different trait is a
-- different row.
CREATE TABLE dv_rift_dragons (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dragon_id BIGINT NOT NULL REFERENCES dv_dragons(id) ON DELETE CASCADE,
  trait TEXT CHECK (trait IN ('Plant', 'Fire', 'Earth', 'Cold', 'Lightning', 'Water', 'Air', 'Metal', 'Light', 'Dark')),
  count INTEGER NOT NULL DEFAULT 1 CHECK (count BETWEEN 1 AND 999),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX dv_rift_dragons_one ON dv_rift_dragons (user_id, dragon_id, COALESCE(trait, ''));

-- "Got it" on Rift breeding: what it added, so Undo can put it back exactly.
CREATE TABLE dv_rift_got (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dragon_id BIGINT NOT NULL REFERENCES dv_dragons(id) ON DELETE CASCADE,
  trait TEXT CHECK (trait IN ('Plant', 'Fire', 'Earth', 'Cold', 'Lightning', 'Water', 'Air', 'Metal', 'Light', 'Dark')),
  was_owned BOOLEAN NOT NULL,
  undone_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX dv_rift_got_user ON dv_rift_got (user_id, created_at DESC);

CREATE TABLE dv_favorites (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dragon_id BIGINT NOT NULL REFERENCES dv_dragons(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, dragon_id)
);
