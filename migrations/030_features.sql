-- Features: the owner chooses what each account gets (Admin → a person's page), and
-- each person can hide features they were given (Settings → Sections). The list of
-- features is core/features.js; feature_id values are its ids ("school.syllabus").
--
-- granted: NULL = the default (owners get every feature, everyone else none), so a
-- feature added later is on for owners only until it's given to someone.
-- hidden: switched off by the person themselves; only means something while granted.
CREATE TABLE user_features (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feature_id TEXT NOT NULL CHECK (feature_id ~ '^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)?$' AND length(feature_id) <= 64),
  granted BOOLEAN,
  hidden BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, feature_id)
);

-- The 3 sections pinned to the bottom bar between Home and More, in order. No row =
-- the first enabled sections in registry order. can_reorder: the person may reorder
-- their own bar (Admin turns it on; off by default).
CREATE TABLE user_nav (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  items TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(items) <= 3),
  can_reorder BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- App-wide, per feature. restricted = "only for selected users": presets, "select all"
-- and Copy from never turn it on; only ticking it for a person does.
CREATE TABLE feature_settings (
  feature_id TEXT PRIMARY KEY CHECK (length(feature_id) <= 64),
  restricted BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- "Last active" on the Admin list; written at most every few minutes.
ALTER TABLE users ADD COLUMN last_seen_at TIMESTAMPTZ;

-- Move the old per-person section list (user_settings 'sections', from migration 027's
-- Settings → Sections) into user_features. The features as of this migration:
CREATE TEMP TABLE feature_ids_030 (feature_id TEXT PRIMARY KEY, section_id TEXT NOT NULL);
INSERT INTO feature_ids_030 (feature_id, section_id) VALUES
  ('school', 'school'),
  ('school.brightspace', 'school'),
  ('school.calendar', 'school'),
  ('school.syllabus', 'school'),
  ('school.email', 'school'),
  ('workouts', 'workouts'),
  ('workouts.manual', 'workouts'),
  ('workouts.garmin', 'workouts'),
  ('cooking', 'cooking'),
  ('cooking.grocery', 'cooking'),
  ('cooking.sometimes', 'cooking'),
  ('cooking.board', 'cooking'),
  ('triathlon', 'triathlon'),
  ('dragonvale', 'dragonvale'),
  ('dragonvale.dragonarium', 'dragonvale'),
  ('dragonvale.breeding', 'dragonvale'),
  ('dragonvale.rift', 'dragonvale'),
  ('dragonvale.pathways', 'dragonvale'),
  ('dragonvale.available', 'dragonvale'),
  ('dragonvale.checklist', 'dragonvale'),
  ('ideas', 'ideas'),
  ('work', 'work'),
  ('work.contacts', 'work'),
  ('work.applications', 'work'),
  ('work.resumes', 'work');

-- Members keep exactly what they had: every feature of the sections on their list
-- (sections were all-or-nothing before), and nothing else.
INSERT INTO user_features (user_id, feature_id, granted)
SELECT s.user_id, f.feature_id, (s.value ? f.section_id)
FROM user_settings s
JOIN users u ON u.id = s.user_id AND u.role <> 'owner'
CROSS JOIN feature_ids_030 f
WHERE s.key = 'sections' AND jsonb_typeof(s.value) = 'array';

-- Members from before multi-user (no list) had everything.
INSERT INTO user_features (user_id, feature_id, granted)
SELECT u.id, f.feature_id, TRUE
FROM users u CROSS JOIN feature_ids_030 f
WHERE u.role <> 'owner'
  AND NOT EXISTS (SELECT 1 FROM user_settings s WHERE s.user_id = u.id AND s.key = 'sections')
ON CONFLICT DO NOTHING;

-- Owners get every feature (no rows needed); a section they had switched off stays
-- hidden, so what they see doesn't change.
INSERT INTO user_features (user_id, feature_id, hidden)
SELECT s.user_id, f.feature_id, TRUE
FROM user_settings s
JOIN users u ON u.id = s.user_id AND u.role = 'owner'
JOIN feature_ids_030 f ON f.feature_id = f.section_id
WHERE s.key = 'sections' AND jsonb_typeof(s.value) = 'array' AND NOT (s.value ? f.section_id);

DROP TABLE feature_ids_030;
-- user_settings 'sections' rows are left in place and no longer read.
