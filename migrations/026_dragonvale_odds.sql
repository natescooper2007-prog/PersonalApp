-- DragonVale breeding odds (shared wiki facts, no user_id), from the wiki's
-- Data:BreedingOdds.json: each dragon's own chance to hatch when the hint is
-- followed, by how many you already own (breed[1] = 0 owned, [2] = 1, [3] = 2+;
-- shorter arrays repeat their last value), and its cloning chance when one or
-- both parents are a copy of it, per cave type (Normal, Rift, Coop).
-- The wiki gives no odds for primaries and hybrids, and no numbers for parent
-- level or the Epic Breeding Island, so neither is stored.
CREATE TABLE dv_breeding_odds (
  dragon_id BIGINT PRIMARY KEY REFERENCES dv_dragons(id) ON DELETE CASCADE,
  breed NUMERIC[] NOT NULL DEFAULT '{}',
  clone_single JSONB NOT NULL DEFAULT '{}',
  clone_double JSONB NOT NULL DEFAULT '{}'
);

-- Breeding time in seconds from the wiki's BreedingTime ("8 H", "1 H 30 M",
-- "Instant" = 0); NULL when the wiki doesn't give one. Only a tie-breaker.
ALTER TABLE dv_dragons ADD COLUMN breeding_seconds INTEGER CHECK (breeding_seconds >= 0);
