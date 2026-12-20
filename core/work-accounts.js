// Logins for job applications: password encryption, generation, and the sheet's
// Accounts tab. Passwords are encrypted with TOKEN_ENCRYPTION_KEY and never leave
// the server except through the one reveal endpoint; the tab never holds them.
const crypto = require("node:crypto");
const { createTokenCrypto } = require("./token-crypto");
const { mirrorRows } = require("./sheet-mirror");
const { assertOnlyUser } = require("./work-sync");

const ACCOUNTS_TAB = () => process.env.WORK_ACCOUNTS_TAB || "Accounts";
const DELETED = "Deleted in app";
const MAX_PASSWORD = 500;

const COLUMNS = [
  ["site", "Site"],
  ["username", "Username / email"],
  ["link", "Link"],
  ["application", "Application"],
  ["notes", "Notes"],
  ["password", "Password"],
  ["appId", "App ID"]
];

// null when the key is missing or invalid: passwords can't be saved then.
function loadAccountCrypto(base64Key = process.env.TOKEN_ENCRYPTION_KEY) {
  try {
    return createTokenCrypto(base64Key);
  } catch {
    return null;
  }
}

// 20 characters with upper, lower, digits and symbols; no look-alikes (0 O 1 l I).
const SETS = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "!@#$%^&*-_=+?"];
function generatePassword(length = 20) {
  const all = SETS.join("");
  const chars = SETS.map((set) => set[crypto.randomInt(set.length)]);
  while (chars.length < length) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

async function mirrorAccounts({ database, sheets, userId }) {
  await assertOnlyUser(database, userId);
  const { rows } = await database.query(
    `SELECT w.sheet_key, w.site, w.url, w.username, w.notes, w.password_encrypted IS NOT NULL AS has_password, a.company, a.role
     FROM work_accounts w LEFT JOIN work_applications a ON a.id = w.application_id AND a.user_id = w.user_id
     WHERE w.user_id = $1 ORDER BY w.created_at, w.id`,
    [userId]
  );
  const result = await mirrorRows({
    sheets,
    tabName: ACCOUNTS_TAB(),
    columns: COLUMNS,
    rows: rows.map((row) => ({
      appId: row.sheet_key,
      site: row.site,
      username: row.username || "",
      link: row.url || "",
      application: row.company ? `${row.role} at ${row.company}` : "",
      notes: row.notes || "",
      // Never the password itself.
      password: row.has_password ? "In the app" : "No password saved"
    })),
    deleted: { column: "password", value: DELETED }
  });
  await database.query(
    `INSERT INTO work_sheet_state (user_id, accounts_last_sync_at, accounts_last_error) VALUES ($1, NOW(), NULL)
     ON CONFLICT (user_id) DO UPDATE SET accounts_last_sync_at = NOW(), accounts_last_error = NULL`,
    [userId]
  );
  return result;
}

async function recordAccountsFailure(database, userId, error) {
  await database.query(
    `INSERT INTO work_sheet_state (user_id, accounts_last_sync_at, accounts_last_error) VALUES ($1, NOW(), $2)
     ON CONFLICT (user_id) DO UPDATE SET accounts_last_sync_at = NOW(), accounts_last_error = $2`,
    [userId, String(error.message || error).slice(0, 500)]
  ).catch(() => {});
}

module.exports = { ACCOUNTS_TAB, COLUMNS, DELETED, MAX_PASSWORD, generatePassword, loadAccountCrypto, mirrorAccounts, recordAccountsFailure };
