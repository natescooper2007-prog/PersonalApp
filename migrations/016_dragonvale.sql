-- DragonVale (steps 13–15). The dv_* wiki tables are shared reference data
-- (no user_id): facts only (names, sections, elements, rarity, availability and
-- breeding requirements), imported from the DragonVale wiki's data files by
-- core/dragonvale-import.js. No descriptions, flavour text, prices or images.
-- dv_user_state, dv_owned and dv_breeding_list are personal.

CREATE TABLE dv_dragons (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 120),
  wiki_order INTEGER,
  rarity TEXT,
  elements TEXT[] NOT NULL DEFAULT '{}',
  breeding_elements TEXT[] NOT NULL DEFAULT '{}',
  is_limited BOOLEAN NOT NULL DEFAULT FALSE,
  traits JSONB,
  tags TEXT[] NOT NULL DEFAULT '{}',
  -- Only used to tell which dragons can be bought for DragonCash (the primaries).
  buy_currency TEXT,
  level_requirement INTEGER,
  alias TEXT,
  -- Wiki page title, checked against the wiki at import; NULL = not found.
  wiki_title TEXT,
  -- FALSE when a later import no longer lists it (kept so owned rows survive).
  in_wiki BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX dv_dragons_name_search ON dv_dragons (lower(name));

-- Dragonarium sections in game order, and the dragons of each in order.
CREATE TABLE dv_sections (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  position INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('elemental', 'epic', 'special'))
);

CREATE TABLE dv_section_dragons (
  section_id BIGINT NOT NULL REFERENCES dv_sections(id) ON DELETE CASCADE,
  dragon_id BIGINT NOT NULL REFERENCES dv_dragons(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (section_id, position),
  UNIQUE (section_id, dragon_id)
);
CREATE INDEX dv_section_dragons_dragon ON dv_section_dragons (dragon_id);

-- One breeding hint per dragon (Data:BreedingHints.json). Unknown future keys
-- go to extra so a refresh never fails on them.
CREATE TABLE dv_breeding_hints (
  dragon_id BIGINT PRIMARY KEY REFERENCES dv_dragons(id) ON DELETE CASCADE,
  required_dragons TEXT[] NOT NULL DEFAULT '{}',
  required_elements TEXT[] NOT NULL DEFAULT '{}',
  both_parents_elements TEXT[] NOT NULL DEFAULT '{}',
  minimum_elements INTEGER,
  any_pair BOOLEAN NOT NULL DEFAULT FALSE,
  required_traits TEXT[] NOT NULL DEFAULT '{}',
  required_dragon_traits TEXT[] NOT NULL DEFAULT '{}',
  rift_alignment TEXT,
  required_cave TEXT,
  required_clone_cave TEXT,
  required_weather TEXT,
  required_time TEXT,
  required_artifacts TEXT[] NOT NULL DEFAULT '{}',
  required_decorations TEXT[] NOT NULL DEFAULT '{}',
  is_evolution BOOLEAN NOT NULL DEFAULT FALSE,
  prerequisites JSONB,
  extra JSONB
);

-- Limited dragons on sale now outside events (Data:Limited.json "dragons").
CREATE TABLE dv_limited (
  dragon_id BIGINT PRIMARY KEY REFERENCES dv_dragons(id) ON DELETE CASCADE,
  ends_on DATE
);

-- Events seen in Data:Limited.json; kept after they end so the picker can offer them.
CREATE TABLE dv_events (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  ends_on DATE,
  is_current BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- An event's dragons as the wiki names them; dragon_id NULL = name not matched.
CREATE TABLE dv_event_dragons (
  event_id BIGINT NOT NULL REFERENCES dv_events(id) ON DELETE CASCADE,
  wiki_name TEXT NOT NULL,
  dragon_id BIGINT REFERENCES dv_dragons(id) ON DELETE SET NULL,
  breedable BOOLEAN NOT NULL DEFAULT TRUE,
  ends_on DATE,
  PRIMARY KEY (event_id, wiki_name)
);

CREATE TABLE dv_import_runs (
  id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed')),
  source TEXT NOT NULL CHECK (source IN ('wiki', 'csv')),
  report JSONB,
  error TEXT
);

-- ---- Personal ----

-- The current event: a wiki event, a name you typed, or neither (no event).
CREATE TABLE dv_user_state (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  event_id BIGINT REFERENCES dv_events(id) ON DELETE SET NULL,
  custom_event TEXT CHECK (custom_event IS NULL OR length(custom_event) BETWEEN 1 AND 120),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (event_id IS NULL OR custom_event IS NULL)
);

CREATE TABLE dv_owned (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dragon_id BIGINT NOT NULL REFERENCES dv_dragons(id) ON DELETE CASCADE,
  owned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, dragon_id)
);

-- Breeding list. kind 'event' rows carry the event's name and show only while
-- that event is the current one. got_it rows move to dv_owned when you leave the
-- Breeding page (moved_at set, was_owned remembers whether Undo should un-own).
CREATE TABLE dv_breeding_list (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dragon_id BIGINT NOT NULL REFERENCES dv_dragons(id) ON DELETE CASCADE,
  parent_a TEXT CHECK (parent_a IS NULL OR length(parent_a) BETWEEN 1 AND 120),
  parent_b TEXT CHECK (parent_b IS NULL OR length(parent_b) BETWEEN 1 AND 120),
  kind TEXT NOT NULL CHECK (kind IN ('event', 'permanent')),
  event_name TEXT,
  path_key TEXT,
  path_step INTEGER,
  got_it BOOLEAN NOT NULL DEFAULT FALSE,
  moved_at TIMESTAMPTZ,
  was_owned BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((kind = 'event') = (event_name IS NOT NULL))
);
-- One open entry per dragon.
CREATE UNIQUE INDEX dv_breeding_list_open ON dv_breeding_list (user_id, dragon_id) WHERE moved_at IS NULL;
CREATE INDEX dv_breeding_list_user ON dv_breeding_list (user_id, created_at);
