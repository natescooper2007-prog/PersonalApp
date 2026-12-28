-- Multi-user, part 3: a monthly cap on Claude calls per person. A month is the
-- calendar month in the person's own time zone.
CREATE TABLE claude_usage (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month DATE NOT NULL,
  feature TEXT NOT NULL CHECK (feature IN (
    'syllabus', 'course_review', 'email', 'grocery', 'job_extract', 'resume'
  )),
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  PRIMARY KEY (user_id, month, feature)
);

-- A cap set for one person on the Admin page. NULL = the default: 1,000 for an owner
-- (a safety net, not unlimited), otherwise app_settings 'claude_default_cap' (100).
ALTER TABLE users ADD COLUMN claude_monthly_cap INTEGER CHECK (claude_monthly_cap IS NULL OR claude_monthly_cap BETWEEN 0 AND 100000);
INSERT INTO app_settings (key, value) VALUES ('claude_default_cap', '100'::jsonb) ON CONFLICT (key) DO NOTHING;
