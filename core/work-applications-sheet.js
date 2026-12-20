// One-way copy of job applications to an "Applications" tab in the Google Sheet
// (core/sheet-mirror.js): typed edits there are replaced, rows are never deleted,
// and a deleted application's row gets the status "Deleted in app".
const { ensureTab, mirrorRows } = require("./sheet-mirror");
const { STATUSES, WORK_MODES } = require("./work-applications");
const { dateKindLabel, statusLabel, workModeLabel } = require("./work-applications");
const { assertOnlyUser } = require("./work-sync");
const { localDate } = require("./time");

const APPS_TAB = () => process.env.WORK_APPLICATIONS_TAB || "Applications";
const DELETED = "Deleted in app";
const ROLE_LABELS = { referred: "referred me", recruiter: "recruiter", interviewer: "interviewer", other: "contact" };

const COLUMNS = [
  ["company", "Company"],
  ["role", "Role"],
  ["status", "Status"],
  ["applied", "Date applied"],
  ["location", "Location"],
  ["mode", "Work mode"],
  ["salary", "Salary"],
  ["next", "Next date"],
  ["contacts", "Contacts"],
  ["activity", "Last activity"],
  ["link", "Posting link"],
  ["notes", "Notes"],
  ["description", "Job description"],
  ["appId", "App ID"]
];

async function loadApplications(db, userId, today, { forSync = false } = {}) {
  const [apps, dates, contacts] = await Promise.all([
    db.query(
      `SELECT id::text AS id, sheet_key, company, role, status, to_char(applied_on, 'YYYY-MM-DD') AS applied_on, location, work_mode,
              salary, posting_url, notes, description, last_activity_at${forSync ? ", sheet_values, in_sheet" : ""}
       FROM work_applications WHERE user_id = $1 ORDER BY created_at, id`,
      [userId]
    ),
    db.query(
      `SELECT DISTINCT ON (application_id) application_id::text AS id, kind, to_char(due_on, 'YYYY-MM-DD') AS due_on,
              to_char(due_time, 'HH24:MI') AS due_time
       FROM work_application_dates WHERE user_id = $1 AND NOT done AND due_on >= $2
       ORDER BY application_id, due_on, due_time NULLS FIRST, id`,
      [userId, today]
    ),
    db.query(
      `SELECT ac.application_id::text AS id, c.name, ac.role FROM work_application_contacts ac
       JOIN work_contacts c ON c.id = ac.contact_id AND c.user_id = ac.user_id
       WHERE ac.user_id = $1 ORDER BY ac.created_at`,
      [userId]
    )
  ]);
  const next = new Map(dates.rows.map((row) => [row.id, row]));
  const people = new Map();
  for (const row of contacts.rows) {
    if (!people.has(row.id)) people.set(row.id, []);
    people.get(row.id).push(`${row.name} (${ROLE_LABELS[row.role] || "contact"})`);
  }
  return apps.rows.map((app) => ({ ...app, next: next.get(app.id) || null, people: people.get(app.id) || [] }));
}

function cellsFor(app, timeZone) {
  const next = app.next ? `${dateKindLabel(app.next.kind)} ${app.next.due_on}${app.next.due_time ? ` ${app.next.due_time}` : ""}` : "";
  return {
    company: app.company,
    role: app.role,
    status: statusLabel(app.status),
    applied: app.applied_on || "",
    location: app.location || "",
    mode: workModeLabel(app.work_mode),
    salary: app.salary || "",
    next,
    contacts: app.people.join(", "),
    activity: localDate(timeZone, new Date(app.last_activity_at)),
    link: app.posting_url || "",
    notes: app.notes || "",
    description: (app.description || "").slice(0, 45000),
    appId: app.sheet_key
  };
}

// How the tab is laid out when it's created.
const LAYOUT = {
  widths: { company: 180, role: 230, status: 140, applied: 105, location: 150, mode: 95, salary: 170, next: 210, contacts: 210, activity: 105, link: 230, notes: 260, description: 320, appId: 110 },
  dropdowns: {
    status: [...STATUSES.map((s) => s.label), DELETED],
    mode: WORK_MODES.map((m) => workModeLabel(m))
  }
};

const ensureApplicationsTab = (sheets) => ensureTab(sheets, APPS_TAB(), COLUMNS, LAYOUT);

async function mirrorApplications({ database, sheets, userId, timeZone, today }) {
  await assertOnlyUser(database, userId);
  const apps = await loadApplications(database, userId, today);
  const result = await mirrorRows({
    sheets,
    tabName: APPS_TAB(),
    columns: COLUMNS,
    rows: apps.map((app) => cellsFor(app, timeZone)),
    deleted: { column: "status", value: DELETED },
    layout: LAYOUT
  });
  await database.query(
    `INSERT INTO work_sheet_state (user_id, apps_last_sync_at, apps_last_error) VALUES ($1, NOW(), NULL)
     ON CONFLICT (user_id) DO UPDATE SET apps_last_sync_at = NOW(), apps_last_error = NULL`,
    [userId]
  );
  return { cellsWritten: result.cellsWritten, applications: apps.length };
}

async function recordMirrorFailure(database, userId, error) {
  await database.query(
    `INSERT INTO work_sheet_state (user_id, apps_last_sync_at, apps_last_error) VALUES ($1, NOW(), $2)
     ON CONFLICT (user_id) DO UPDATE SET apps_last_sync_at = NOW(), apps_last_error = $2`,
    [userId, String(error.message || error).slice(0, 500)]
  ).catch(() => {});
}

module.exports = { APPS_TAB, COLUMNS, DELETED, LAYOUT, cellsFor, ensureApplicationsTab, loadApplications, mirrorApplications, recordMirrorFailure };
