-- DragonVale: owned dragons -> column A ("1") of the checklist Google Sheet
-- (DRAGONVALE_SHEET_ID). Nothing per row is stored: every sync reads the sheet again.
-- confirmed_at: set when the first (previewed) sync is applied; automatic syncs
-- run only after that. imported_at: the last "Import from sheet".
CREATE TABLE dv_sheet_state (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  confirmed_at TIMESTAMPTZ,
  imported_at TIMESTAMPTZ,
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  last_result JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
