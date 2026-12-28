// Accounts: invites (single use, 7 days), joining with one, the owner's Admin
// actions, and a person's own account actions (password, time zone, download,
// delete). Deleting a user relies on ON DELETE CASCADE from users(id): every
// personal table has it (test/accounts.test.js checks every table).
const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");
const { hashPassword, passwordDigest, sha256, validateCredentials } = require("./auth");
const { isValidTimeZone } = require("./time");
const { grantDefaults } = require("./feature-access");

const INVITE_DAYS = 7;

class AccountError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "AccountError";
    this.status = status;
  }
}

async function withTransaction(database, fn) {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ---- Invites ----

function inviteNote(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new AccountError("The note must be text.");
  const note = value.replace(/\s+/g, " ").trim();
  if (note.length > 200) throw new AccountError("Keep the note under 200 characters.");
  return note || null;
}

// -> { token (shown once), invite }
async function createInvite(database, ownerId, { note } = {}, now = new Date()) {
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = new Date(now.getTime() + INVITE_DAYS * 24 * 60 * 60 * 1000);
  const { rows } = await database.query(
    `INSERT INTO invites (token_hash, created_by, note, expires_at) VALUES ($1, $2, $3, $4)
     RETURNING id::text AS id, note, expires_at, created_at`,
    [sha256(token), ownerId, inviteNote(note), expiresAt]
  );
  return { token, invite: { ...inviteJson(rows[0], now) } };
}

function inviteJson(row, now = new Date()) {
  const status = row.revoked_at ? "revoked" : row.used_at ? "used" : new Date(row.expires_at) <= now ? "expired" : "open";
  return {
    id: String(row.id),
    note: row.note,
    status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at || null,
    usedBy: row.used_by_name || null
  };
}

async function listInvites(database, now = new Date()) {
  const { rows } = await database.query(
    `SELECT i.id, i.note, i.expires_at, i.used_at, i.revoked_at, i.created_at, u.username AS used_by_name
     FROM invites i LEFT JOIN users u ON u.id = i.used_by
     ORDER BY i.created_at DESC, i.id DESC LIMIT 100`
  );
  return rows.map((row) => inviteJson(row, now));
}

async function revokeInvite(database, id) {
  const { rowCount } = await database.query(
    "UPDATE invites SET revoked_at = NOW() WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL",
    [id]
  );
  if (!rowCount) throw new AccountError("That invite was already used or revoked.", 409);
}

// Is this invite link still good? (The join page asks before showing the form.)
async function inviteStatus(database, token, now = new Date()) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return { valid: false };
  const { rows } = await database.query(
    "SELECT expires_at, used_at, revoked_at FROM invites WHERE token_hash = $1",
    [sha256(token)]
  );
  const row = rows[0];
  if (!row || row.used_at || row.revoked_at || new Date(row.expires_at) <= now) return { valid: false };
  return { valid: true, expiresAt: row.expires_at };
}

const EXPIRED = "This invite link has expired or was already used. Ask for a new one.";

// Uses the invite once and creates a member account. -> the new user row.
async function joinWithInvite(database, { token, username, password, timeZone }, now = new Date()) {
  const name = typeof username === "string" ? username.trim().toLowerCase() : "";
  const problem = validateCredentials(name, password);
  if (problem) throw new AccountError(problem);
  const zone = timeZone === undefined || timeZone === null || timeZone === "" ? "America/Toronto" : timeZone;
  if (typeof zone !== "string" || !isValidTimeZone(zone)) throw new AccountError("Pick a time zone from the list.");
  if (typeof token !== "string" || token.length < 20 || token.length > 100) throw new AccountError(EXPIRED, 410);
  const passwordHash = await hashPassword(password);
  try {
    return await withTransaction(database, async (client) => {
      const claimed = await client.query(
        `UPDATE invites SET used_at = $2
         WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2
         RETURNING id`,
        [sha256(token), now]
      );
      if (!claimed.rows.length) throw new AccountError(EXPIRED, 410);
      const { rows } = await client.query(
        `INSERT INTO users (username, password_hash, time_zone, role) VALUES ($1, $2, $3, 'member')
         RETURNING id, username, time_zone, role`,
        [name, passwordHash, zone]
      );
      await client.query("UPDATE invites SET used_by = $2 WHERE id = $1", [claimed.rows[0].id, rows[0].id]);
      // Each feature's defaultOn from core/features.js (never a restricted one).
      await grantDefaults(client, rows[0].id);
      return rows[0];
    });
  } catch (error) {
    if (error.code === "23505") throw new AccountError("That username is taken. Pick another.", 409);
    throw error;
  }
}

// ---- Users (Admin) ----

async function listUsers(database) {
  const { rows } = await database.query(
    `SELECT id::text AS id, username, role, time_zone, created_at, disabled_at, claude_monthly_cap, last_seen_at
     FROM users ORDER BY id`
  );
  return rows;
}

async function findUser(database, id) {
  const { rows } = await database.query(
    "SELECT id::text AS id, username, role, disabled_at FROM users WHERE id = $1",
    [id]
  );
  if (!rows[0]) throw new AccountError("That account doesn't exist anymore.", 404);
  return rows[0];
}

// The hub must always keep one enabled owner.
async function assertNotLastOwner(database, user, action) {
  if (user.role !== "owner") return;
  const { rows } = await database.query(
    "SELECT COUNT(*)::int AS n FROM users WHERE role = 'owner' AND disabled_at IS NULL AND id <> $1",
    [user.id]
  );
  if (rows[0].n === 0) throw new AccountError(`You're the only owner, so this account can't be ${action}.`, 409);
}

async function setDisabled(database, actorId, id, disabled) {
  const user = await findUser(database, id);
  if (String(user.id) === String(actorId)) throw new AccountError("You can't disable your own account here.", 409);
  if (disabled) await assertNotLastOwner(database, user, "disabled");
  await database.query("UPDATE users SET disabled_at = $2, updated_at = NOW() WHERE id = $1", [id, disabled ? new Date() : null]);
  // Disabling ends every session at once.
  if (disabled) await database.query("DELETE FROM sessions WHERE user_id = $1", [id]);
}

// Deletes the account and, through ON DELETE CASCADE, everything that belongs to it.
async function deleteUser(database, id) {
  const user = await findUser(database, id);
  await assertNotLastOwner(database, user, "deleted");
  await database.query("DELETE FROM users WHERE id = $1", [id]);
}

async function adminDeleteUser(database, actorId, id) {
  if (String(id) === String(actorId)) throw new AccountError("Delete your own account from Settings → Account.", 409);
  await deleteUser(database, id);
}

async function setUserCap(database, id, cap) {
  await findUser(database, id);
  const value = cap === null || cap === "" || cap === undefined ? null : Number(cap);
  if (value !== null && (!Number.isInteger(value) || value < 0 || value > 100000)) {
    throw new AccountError("The cap must be a whole number from 0 to 100,000, or empty for the default.");
  }
  await database.query("UPDATE users SET claude_monthly_cap = $2, updated_at = NOW() WHERE id = $1", [id, value]);
}

async function setDefaultCap(database, cap) {
  const value = Number(cap);
  if (!Number.isInteger(value) || value < 0 || value > 100000) throw new AccountError("The default cap must be a whole number from 0 to 100,000.");
  await database.query(
    `INSERT INTO app_settings (key, value) VALUES ('claude_default_cap', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(value)]
  );
}

// ---- Your own account ----

async function checkPassword(database, userId, password) {
  const { rows } = await database.query("SELECT password_hash FROM users WHERE id = $1", [userId]);
  const ok = rows[0] && typeof password === "string" &&
    await bcrypt.compare(passwordDigest(password), rows[0].password_hash);
  if (!ok) throw new AccountError("That password isn't right.", 403);
}

// Ends every other session; keepTokenHash (this device) stays logged in.
async function changePassword(database, userId, { current, next }, keepTokenHash) {
  await checkPassword(database, userId, current);
  const { rows } = await database.query("SELECT username FROM users WHERE id = $1", [userId]);
  const problem = validateCredentials(rows[0].username, next);
  if (problem) throw new AccountError(problem);
  await database.query("UPDATE users SET password_hash = $2, updated_at = NOW() WHERE id = $1", [userId, await hashPassword(next)]);
  await database.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [userId, keepTokenHash || ""]);
}

async function setTimeZone(database, userId, timeZone) {
  if (typeof timeZone !== "string" || !isValidTimeZone(timeZone)) throw new AccountError("Pick a time zone from the list.");
  await database.query("UPDATE users SET time_zone = $2, updated_at = NOW() WHERE id = $1", [userId, timeZone]);
}

async function logOutEverywhere(database, userId) {
  await database.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
}

async function deleteOwnAccount(database, userId, password) {
  await checkPassword(database, userId, password);
  await deleteUser(database, userId);
}

// ---- Download my data ----

// Never in the download: login secrets, encrypted keys and tokens, saved Work
// account passwords. Resume PDFs are listed by file name only.
const SKIP_TABLES = new Set(["sessions"]);
const SKIP_COLUMN = /(^password|_encrypted$|^token_hash$|^lookup_hash$|^secret_hint$)/;

async function personalTables(database) {
  const { rows } = await database.query(
    `SELECT c.table_name, array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns,
            array_agg(c.data_type::text ORDER BY c.ordinal_position) AS types
     FROM information_schema.columns c
     JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'
       AND c.table_name IN (
         SELECT table_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND column_name = 'user_id'
       )
     GROUP BY c.table_name ORDER BY c.table_name`
  );
  return rows.map((row) => ({ name: row.table_name, columns: row.columns, types: row.types }));
}

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

async function exportData(database, userId, now = new Date()) {
  const { rows: users } = await database.query(
    "SELECT username, role, time_zone, created_at FROM users WHERE id = $1",
    [userId]
  );
  const tables = {};
  for (const table of await personalTables(database)) {
    if (SKIP_TABLES.has(table.name)) continue;
    const columns = table.columns.filter((column, i) =>
      column !== "user_id" && !SKIP_COLUMN.test(column) && table.types[i] !== "bytea");
    const hasPdf = table.name === "work_resumes" && table.columns.includes("pdf");
    const list = [...columns.map(quoteIdent), ...(hasPdf ? ["(pdf IS NOT NULL) AS has_pdf"] : [])].join(", ");
    const { rows } = await database.query(`SELECT ${list} FROM ${quoteIdent(table.name)} WHERE user_id = $1`, [userId]);
    tables[table.name] = hasPdf
      ? rows.map(({ has_pdf: hasFile, ...row }) => ({ ...row, pdf_file: hasFile ? `${row.title}.pdf (not included)` : null }))
      : rows;
  }
  return {
    exportedAt: now.toISOString(),
    account: users[0] || null,
    notIncluded: [
      "Your password and login sessions",
      "Saved Work account passwords",
      "Keys and tokens for your connections (Google, Garmin, recipe site, portfolio, Gmail intake)",
      "Resume PDFs (listed by file name; download them from Work → Resumes)",
      "Shared DragonVale wiki facts (the same for everyone)"
    ],
    tables
  };
}

module.exports = {
  AccountError,
  INVITE_DAYS,
  adminDeleteUser,
  changePassword,
  createInvite,
  deleteOwnAccount,
  deleteUser,
  exportData,
  findUser,
  inviteStatus,
  joinWithInvite,
  listInvites,
  listUsers,
  logOutEverywhere,
  personalTables,
  revokeInvite,
  setDefaultCap,
  setDisabled,
  setTimeZone,
  setUserCap
};
