// Work: logins made for job applications (/api/work/accounts…). Saved here with the
// password encrypted, then copied (without passwords) to the sheet's Accounts tab in
// the background. Lists and details never include a password: it's sent only by
// POST /accounts/:id/password, with Cache-Control: no-store, and is never logged.
const crypto = require("node:crypto");
const {
  MAX_PASSWORD, generatePassword, loadAccountCrypto, mirrorAccounts, recordAccountsFailure
} = require("../../core/work-accounts");

const MAX_ACCOUNTS = 1000;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function idParam(value, label = "Account") {
  const text = String(value ?? "");
  if (!/^\d{1,18}$/.test(text)) throw httpError(400, `${label} ID is invalid.`);
  return text;
}

function text(value, label, max, { multiline = false, required = false } = {}) {
  if (value === undefined && !required) return undefined;
  if (value === null || value === undefined) {
    if (required) throw httpError(400, `${label} is required.`);
    return null;
  }
  if (typeof value !== "string") throw httpError(400, `${label} must be text.`);
  const cleaned = multiline ? value.replace(/\r\n/g, "\n").trim() : value.replace(/\s+/g, " ").trim();
  if (cleaned.length > max) throw httpError(400, `${label} can be up to ${max} characters.`);
  if (required && !cleaned) throw httpError(400, `${label} is required.`);
  return cleaned || null;
}

function link(value) {
  const cleaned = text(value, "Link", 2000);
  if (!cleaned) return cleaned;
  const full = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(full);
    if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname.includes(".")) throw new Error("bad");
  } catch {
    throw httpError(400, "Link must be a web address.");
  }
  return full;
}

const COLUMNS = `w.id::text AS id, w.site, w.url, w.username, w.notes, w.password_encrypted IS NOT NULL AS has_password,
  w.password_changed_at, w.updated_at, w.application_id::text AS application_id, a.company, a.role`;

function accountJson(row) {
  return {
    id: row.id,
    site: row.site,
    url: row.url,
    username: row.username,
    notes: row.notes,
    hasPassword: row.has_password,
    passwordChangedAt: row.password_changed_at,
    application: row.application_id ? { id: row.application_id, company: row.company, role: row.role } : null
  };
}

function registerAccountRoutes(router, { database, route, accountCrypto = loadAccountCrypto() }) {
  const mirrors = new Map();
  function queueMirror(req) {
    if (!req.sheets.configured) return;
    const userId = String(req.user.id);
    const previous = mirrors.get(userId) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      try {
        await mirrorAccounts({ database, sheets: req.sheets, userId });
      } catch (error) {
        await recordAccountsFailure(database, userId, error);
      }
    });
    mirrors.set(userId, next);
    next.finally(() => { if (mirrors.get(userId) === next) mirrors.delete(userId); });
  }
  const previousIdle = router.idle;
  router.idle = () => Promise.all([previousIdle?.(), ...mirrors.values()]);

  function noStore(res) {
    res.set("Cache-Control", "no-store");
    res.set("Pragma", "no-cache");
  }

  // undefined = keep, null = remove, string = new password (kept exactly as typed).
  function passwordField(value) {
    if (value === undefined) return undefined;
    if (value === null || value === "") return null;
    if (typeof value !== "string") throw httpError(400, "Password must be text.");
    if (value.length > MAX_PASSWORD) throw httpError(400, `Password can be up to ${MAX_PASSWORD} characters.`);
    if (!accountCrypto) throw httpError(503, "Passwords can't be saved: TOKEN_ENCRYPTION_KEY isn't set on the server.");
    return accountCrypto.encrypt(value);
  }

  async function applicationId(db, req, value) {
    if (value === undefined) return undefined;
    if (value === null || value === "") return null;
    const id = idParam(value, "Application");
    const { rows } = await db.query("SELECT 1 FROM work_applications WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    if (!rows.length) throw httpError(404, "That application isn't here anymore.");
    return id;
  }

  async function fields(db, req, { create = false } = {}) {
    const body = req.body || {};
    const out = {
      site: text(body.site, "Site", 200, { required: create }),
      url: link(body.url),
      username: text(body.username, "Username or email", 320),
      notes: text(body.notes, "Notes", 4000, { multiline: true }),
      application_id: await applicationId(db, req, body.applicationId)
    };
    if (!create && body.site !== undefined && !out.site) throw httpError(400, "Site is required.");
    const password = passwordField(body.password);
    if (password !== undefined) {
      out.password_encrypted = password;
      out.password_changed_at = password ? new Date() : null;
    }
    for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
    return out;
  }

  async function findAccount(db, req) {
    const id = idParam(req.params.id);
    const { rows } = await db.query(
      `SELECT ${COLUMNS} FROM work_accounts w LEFT JOIN work_applications a ON a.id = w.application_id AND a.user_id = w.user_id
       WHERE w.id = $1 AND w.user_id = $2`,
      [id, req.user.id]
    );
    if (!rows.length) throw httpError(404, "That account isn't here anymore.");
    return rows[0];
  }

  async function listPayload(db, req) {
    const [accounts, apps, state] = await Promise.all([
      db.query(
        `SELECT ${COLUMNS} FROM work_accounts w LEFT JOIN work_applications a ON a.id = w.application_id AND a.user_id = w.user_id
         WHERE w.user_id = $1 ORDER BY lower(w.site), w.id`,
        [req.user.id]
      ),
      db.query("SELECT id::text AS id, company, role FROM work_applications WHERE user_id = $1 ORDER BY last_activity_at DESC, id DESC", [req.user.id]),
      db.query("SELECT accounts_last_sync_at, accounts_last_error FROM work_sheet_state WHERE user_id = $1", [req.user.id])
    ]);
    return {
      accounts: accounts.rows.map(accountJson),
      applications: apps.rows,
      passwords: Boolean(accountCrypto),
      mirror: {
        configured: req.sheets.configured,
        lastSyncAt: state.rows[0]?.accounts_last_sync_at || null,
        lastError: state.rows[0]?.accounts_last_error || null
      }
    };
  }

  router.get("/accounts", route(async (req, res, db) => {
    res.json(await listPayload(db, req));
  }));

  router.post("/accounts/sync", route(async (req, res, db) => {
    if (!req.sheets.configured) throw httpError(503, "Your Google Sheet isn't connected. Save its link in Settings → Connections.");
    queueMirror(req);
    await Promise.all(mirrors.values());
    const payload = await listPayload(db, req);
    if (payload.mirror.lastError) return res.status(502).json({ error: payload.mirror.lastError });
    res.json(payload);
  }));

  // A suggestion only; nothing is saved.
  router.post("/accounts/generate-password", route(async (_req, res) => {
    noStore(res);
    res.json({ password: generatePassword() });
  }));

  router.post("/accounts", route(async (req, res, db) => {
    const values = await fields(db, req, { create: true });
    const count = await db.query("SELECT COUNT(*)::int AS n FROM work_accounts WHERE user_id = $1", [req.user.id]);
    if (count.rows[0].n >= MAX_ACCOUNTS) throw httpError(400, `Up to ${MAX_ACCOUNTS} accounts.`);
    const keys = Object.keys(values);
    const { rows } = await db.query(
      `INSERT INTO work_accounts (user_id, sheet_key${keys.map((k) => `, ${k}`).join("")})
       VALUES ($1, $2${keys.map((_, i) => `, $${i + 3}`).join("")}) RETURNING id::text AS id`,
      [req.user.id, crypto.randomUUID(), ...keys.map((k) => values[k])]
    );
    queueMirror(req);
    req.params.id = rows[0].id;
    res.status(201).json({ account: accountJson(await findAccount(db, req)) });
  }));

  router.get("/accounts/:id", route(async (req, res, db) => {
    res.json({ account: accountJson(await findAccount(db, req)), passwords: Boolean(accountCrypto) });
  }));

  router.patch("/accounts/:id", route(async (req, res, db) => {
    const account = await findAccount(db, req);
    const values = await fields(db, req);
    const keys = Object.keys(values);
    if (keys.length) {
      await db.query(
        `UPDATE work_accounts SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(", ")}, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
        [account.id, req.user.id, ...keys.map((k) => values[k])]
      );
      queueMirror(req);
    }
    res.json({ account: accountJson(await findAccount(db, req)) });
  }));

  router.delete("/accounts/:id", route(async (req, res, db) => {
    const account = await findAccount(db, req);
    await db.query("DELETE FROM work_accounts WHERE id = $1 AND user_id = $2", [account.id, req.user.id]);
    queueMirror(req);
    res.json({ ok: true });
  }));

  // The only way a password leaves the server.
  router.post("/accounts/:id/password", route(async (req, res, db) => {
    noStore(res);
    const id = idParam(req.params.id);
    const { rows } = await db.query("SELECT password_encrypted FROM work_accounts WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    if (!rows.length) throw httpError(404, "That account isn't here anymore.");
    if (!rows[0].password_encrypted) throw httpError(404, "No password is saved for this account.");
    if (!accountCrypto) throw httpError(503, "Passwords can't be read: TOKEN_ENCRYPTION_KEY isn't set on the server.");
    let password;
    try {
      password = accountCrypto.decrypt(rows[0].password_encrypted);
    } catch {
      throw httpError(409, "This password can't be read with the server's current TOKEN_ENCRYPTION_KEY.");
    }
    res.json({ password });
  }));

  return { queueMirror };
}

module.exports = { registerAccountRoutes };
