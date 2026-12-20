-- Work: the Applications tab becomes two-way (core/work-applications-sync.js).
-- sheet_values: each cell as last seen in (or written to) the sheet, canonical form, so a
-- sync can tell what was edited in the sheet since. NULL = never synced (a new app row).
-- in_sheet: false when the row was deleted in the sheet; the application stays in the app
-- and isn't added back until "Put back in the sheet".
ALTER TABLE work_applications
  ADD COLUMN sheet_values JSONB,
  ADD COLUMN in_sheet BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE work_sheet_state
  ADD COLUMN apps_last_read_at TIMESTAMPTZ,
  -- Rows the last sync couldn't use ("Row 7 needs both a Company and a Role").
  ADD COLUMN apps_notes TEXT[] NOT NULL DEFAULT '{}';
