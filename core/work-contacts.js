// Networking contacts: stages, the sheet's columns, and how each field is read
// from and written to a row of the "Networking contacts" tab. Pure functions.

const STAGES = [
  { key: "prospect", label: "Prospects" },
  { key: "reach_out", label: "To reach out" },
  { key: "conversation", label: "In conversation" },
  { key: "done", label: "Done" }
];
const STAGE_KEYS = STAGES.map((stage) => stage.key);
const STAGE_BY_LABEL = new Map(STAGES.map((stage) => [stage.label.toLowerCase(), stage.key]));
const stageLabel = (key) => STAGES.find((stage) => stage.key === key)?.label || "";

// The sheet's old Stage dropdown, mapped once at setup (agreed Dec 19, 2026).
// tag keeps what the old value said; last puts it at the bottom of its stage.
const OLD_STAGES = {
  "research first": { stage: "prospect", tag: "research first" },
  "other lead": { stage: "prospect", tag: "other lead" },
  "linkedin random message": { stage: "prospect", tag: "linkedin message", last: true },
  "to contact": { stage: "reach_out" },
  "intro email sent": { stage: "reach_out", tag: "waiting for reply" },
  // "Talked to": in conversation while a next step is open, else done.
  "talked to": { stage: null }
};

const KINDS = [
  { key: "call", label: "Call" },
  { key: "message", label: "Message" },
  { key: "coffee", label: "Coffee chat" },
  { key: "event", label: "Event" },
  { key: "email", label: "Email" },
  { key: "other", label: "Other" }
];
const KIND_KEYS = KINDS.map((kind) => kind.key);
const kindLabel = (key) => KINDS.find((kind) => kind.key === key)?.label || "Note";

// Columns by header text (not letter), so columns can be moved in the sheet.
const COLUMNS = {
  name: "Name",
  stage: "Stage",
  orgRole: "Organization / role",
  connected: "How we're connected",
  company: "Linked company",
  contacted: "Date contacted",
  talked: "What we talked about",
  nextStep: "Next step",
  nextStepDone: "Next step done?",
  contact: "LinkedIn / contact",
  notes: "Notes",
  followUp: "Next follow-up",
  tags: "Tags",
  appId: "App ID"
};
// Added by "Set up the sheet", at the right of the existing columns.
const NEW_COLUMNS = ["followUp", "tags", "appId"];

const normalizeHeader = (value) => String(value ?? "").toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9'/?]+/g, " ").trim();

// Header row -> { columns: { key: index }, missing: [key] }
function mapHeader(headerRow) {
  const index = new Map((headerRow || []).map((cell, i) => [normalizeHeader(cell), i]));
  const columns = {};
  const missing = [];
  for (const [key, header] of Object.entries(COLUMNS)) {
    const found = index.get(normalizeHeader(header));
    if (found === undefined) missing.push(key);
    else columns[key] = found;
  }
  return { columns, missing };
}

// ---- Reading cells ----

const text = (value) => (value === undefined || value === null ? "" : String(value)).replace(/\r\n/g, "\n").trim();
const oneLine = (value) => text(value).replace(/\s+/g, " ");
const textOrNull = (value) => text(value) || null;

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// "2026-12-19", "2026/12/19" or "12/19/2026" -> "2026-12-19"; anything else -> null.
function parseDate(value) {
  const raw = text(value);
  let match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(raw);
  if (match) {
    const iso = `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
    return isValidDate(iso) ? iso : null;
  }
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (match) {
    const iso = `${match[3]}-${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`;
    return isValidDate(iso) ? iso : null;
  }
  return null;
}

function parseTags(value) {
  const seen = new Set();
  const tags = [];
  for (const raw of text(value).split(/[,;\n]/)) {
    const tag = oneLine(raw).slice(0, 40);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  return tags;
}

// "LinkedIn / contact": a LinkedIn link, an email, and anything else kept as typed.
function parseContact(value) {
  const raw = text(value);
  let linkedin = null;
  let email = null;
  const rest = [];
  for (const token of raw.split(/[\s,;]+/).filter(Boolean)) {
    if (!linkedin && /linkedin\.com\//i.test(token)) linkedin = /^https?:\/\//i.test(token) ? token : `https://${token}`;
    else if (!email && /^[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}$/i.test(token.replace(/^mailto:/i, ""))) email = token.replace(/^mailto:/i, "");
    else rest.push(token);
  }
  return { linkedin, email, other: rest.join(" ") || null };
}

// "Organization / role" is written "Role, Company". Linked company wins for the company.
function parseOrg(orgRole, linkedCompany) {
  const raw = oneLine(orgRole);
  const linked = oneLine(linkedCompany);
  const comma = raw.lastIndexOf(", ");
  let company = linked || null;
  let role = null;
  if (comma > 0) {
    role = raw.slice(0, comma).trim() || null;
    company ||= raw.slice(comma + 2).trim() || null;
  } else if (raw) {
    const same = linked && raw.toLowerCase() === linked.toLowerCase();
    if (!same) {
      if (company) role = raw;
      else company = raw;
    }
  }
  return { company, role };
}

function composeOrg({ company, role }) {
  return [role, company].filter(Boolean).join(", ");
}

function parseStage(value) {
  const raw = oneLine(value).toLowerCase();
  if (!raw) return null;
  if (STAGE_BY_LABEL.has(raw)) return STAGE_BY_LABEL.get(raw);
  return null;
}

// ---- Fields: read from a row, read from the database, write back ----
// value(row): the parsed sheet value; db(contact): the app's value; patch(value):
// database columns to set; cells(value): { column: cell value } to write.

const FIELDS = {
  name: {
    value: (row) => oneLine(row.name).slice(0, 200),
    db: (c) => c.name,
    patch: (v) => ({ name: v }),
    cells: (v) => ({ name: v })
  },
  stage: {
    value: (row) => parseStage(row.stage),
    db: (c) => c.stage,
    patch: (v) => (v ? { stage: v } : {}),
    cells: (v) => ({ stage: stageLabel(v) })
  },
  org: {
    value: (row) => parseOrg(row.orgRole, row.company),
    db: (c) => ({ company: c.company || null, role: c.role || null }),
    patch: (v) => ({ company: v.company, role: v.role }),
    cells: (v) => ({ orgRole: composeOrg(v), company: v.company || "" })
  },
  connected: {
    value: (row) => textOrNull(row.connected),
    db: (c) => c.connected_via || null,
    patch: (v) => ({ connected_via: v }),
    cells: (v) => ({ connected: v || "" })
  },
  contacted: {
    value: (row) => ({ date: parseDate(row.contacted), text: parseDate(row.contacted) ? null : textOrNull(row.contacted) }),
    db: (c) => ({ date: c.last_contacted || null, text: c.last_contacted ? null : c.last_contacted_text || null }),
    patch: (v) => ({ last_contacted: v.date, last_contacted_text: v.text }),
    cells: (v) => ({ contacted: v.date || v.text || "" })
  },
  nextStep: {
    value: (row) => textOrNull(row.nextStep),
    db: (c) => c.next_step || null,
    patch: (v) => ({ next_step: v }),
    cells: (v) => ({ nextStep: v || "" })
  },
  nextStepDone: {
    value: (row) => row.nextStepDone === true || String(row.nextStepDone).toUpperCase() === "TRUE",
    db: (c) => Boolean(c.next_step_done),
    patch: (v) => ({ next_step_done: v }),
    cells: (v) => ({ nextStepDone: Boolean(v) })
  },
  contact: {
    value: (row) => parseContact(row.contact),
    db: (c) => ({ linkedin: c.linkedin_url || null, email: c.email || null, other: c.contact_other || null }),
    patch: (v) => ({ linkedin_url: v.linkedin, email: v.email, contact_other: v.other }),
    cells: (v) => ({ contact: [v.linkedin, v.email, v.other].filter(Boolean).join("\n") })
  },
  notes: {
    value: (row) => textOrNull(row.notes),
    db: (c) => c.notes || null,
    patch: (v) => ({ notes: v }),
    cells: (v) => ({ notes: v || "" })
  },
  followUp: {
    value: (row) => parseDate(row.followUp),
    db: (c) => c.next_follow_up || null,
    patch: (v) => ({ next_follow_up: v }),
    cells: (v) => ({ followUp: v || "" })
  },
  tags: {
    value: (row) => parseTags(row.tags),
    db: (c) => c.tags || [],
    patch: (v) => ({ tags: v }),
    cells: (v) => ({ tags: v.join(", ") })
  }
};
const FIELD_KEYS = Object.keys(FIELDS);

// Equal values; object key order doesn't matter (JSONB stores keys in its own order).
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value ?? null;
}
const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

// A sheet row (array of cells) -> { key: cell } using the mapped columns.
function rowCells(cells, columns) {
  const row = {};
  for (const [key, index] of Object.entries(columns)) row[key] = cells[index];
  return row;
}

// What setup does with a row's old Stage value: { stage, tag, last }.
function setupStage(row) {
  const raw = oneLine(row.stage).toLowerCase();
  const known = parseStage(row.stage);
  if (known) return { stage: known };
  const old = OLD_STAGES[raw];
  if (!old) return { stage: "prospect", tag: raw ? oneLine(row.stage) : null };
  if (old.stage) return old;
  const open = Boolean(text(row.nextStep)) && !FIELDS.nextStepDone.value(row);
  return { stage: open ? "conversation" : "done" };
}

// Is a sheet row empty (nothing typed; an unticked checkbox doesn't count)?
function isEmptyRow(cells) {
  return cells.every((cell) => cell === undefined || cell === null || cell === "" || cell === false);
}

// ---- The interaction log, mirrored into "What we talked about" ----

// Newest first. Text that came from the sheet (kind "sheet") is kept as typed.
function renderLog(interactions) {
  return [...interactions]
    .sort((a, b) => (b.happened_on > a.happened_on ? 1 : b.happened_on < a.happened_on ? -1 : Number(b.id) - Number(a.id)))
    .map((entry) => (entry.kind === "sheet" ? entry.note : [entry.happened_on, kindLabel(entry.kind), entry.note].filter(Boolean).join(" · ")))
    .filter(Boolean)
    .join("\n")
    .slice(0, 45000);
}

// Lines in the sheet's cell that aren't the app's own entries: kept as one "sheet" entry.
function sheetOnlyText(cellText, interactions) {
  const appLines = new Set(renderLog(interactions.filter((entry) => entry.kind !== "sheet")).split("\n"));
  return text(cellText).split("\n").filter((line) => line.trim() && !appLines.has(line)).join("\n") || null;
}

// A typed value for a sheet cell: keeps text as text (no formulas, no numbers).
function cellValue(value) {
  if (typeof value === "boolean") return value;
  const string = value === null || value === undefined ? "" : String(value);
  if (isValidDate(string)) return string;
  if (/^[=+\-@']/.test(string) || /^[\d\s.,:/()-]+$/.test(string) || /^(true|false)$/i.test(string)) return `'${string}`;
  return string;
}

module.exports = {
  COLUMNS,
  FIELDS,
  FIELD_KEYS,
  KINDS,
  KIND_KEYS,
  NEW_COLUMNS,
  OLD_STAGES,
  STAGES,
  STAGE_KEYS,
  cellValue,
  composeOrg,
  isEmptyRow,
  isValidDate,
  kindLabel,
  mapHeader,
  parseContact,
  parseDate,
  parseOrg,
  parseTags,
  renderLog,
  rowCells,
  same,
  setupStage,
  sheetOnlyText,
  stageLabel
};
