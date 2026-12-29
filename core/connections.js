// Each person's own connections (user_connections): the Brightspace feed, Garmin key,
// recipe site, Google Sheets, portfolio and Gmail intake. Secrets are encrypted with
// core/token-crypto.js and never leave the server: the browser only ever sees
// "saved, ends in …". Google Calendar is separate (oauth_connections).
const crypto = require("node:crypto");
const { createTokenCrypto } = require("./token-crypto");
const { featuresNeeding } = require("./features");
const { filterUsersWith } = require("./feature-access");

const KINDS = ["brightspace", "garmin", "recipe_site", "work_sheet", "dragonvale_sheet", "portfolio", "email_intake", "budget_sheet"];
const TAB_KEYS = ["contacts", "companies", "applications", "accounts"];
const MAX_SECRET = 4000;

class ConnectionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "ConnectionError";
    this.status = status;
  }
}

const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const hintOf = (secret) => String(secret).slice(-4);

// A web address, or null. Messages never repeat the value (it can hold a token).
function webAddress(value, label, { httpsOnly = false } = {}) {
  if (typeof value !== "string" || !value.trim()) throw new ConnectionError(`Enter the ${label}.`);
  if (value.length > 2000) throw new ConnectionError(`The ${label} is too long.`);
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ConnectionError(`The ${label} isn't a web address.`);
  }
  if (url.protocol !== "https:" && (httpsOnly || url.protocol !== "http:")) {
    throw new ConnectionError(`The ${label} must start with https://.`);
  }
  return url.href;
}

function key(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new ConnectionError(`Enter the ${label}.`);
  const trimmed = value.trim();
  if (trimmed.length > MAX_SECRET || /\s/.test(trimmed)) throw new ConnectionError(`That doesn't look like a ${label}.`);
  return trimmed;
}

// A Google Sheet ID, or the sheet's full link (the ID is taken from it).
function sheetId(value) {
  if (typeof value !== "string" || !value.trim()) throw new ConnectionError("Enter the sheet's link or ID.");
  const text = value.trim();
  const fromLink = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(text);
  const id = fromLink ? fromLink[1] : text;
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(id)) throw new ConnectionError("That isn't a Google Sheet link or ID.");
  return id;
}

// The first month that goes to the Budget sheet ("2026-08"); earlier months stay in the app.
function startMonth(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) throw new ConnectionError("Enter the first month for the sheet as YYYY-MM, like 2026-08.");
  return text;
}

function tabNames(raw) {
  const tabs = {};
  if (raw === undefined || raw === null) return tabs;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ConnectionError("Tab names must be text.");
  for (const name of TAB_KEYS) {
    const value = raw[name];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" || !value.trim() || value.length > 100) throw new ConnectionError("A tab name must be 1–100 characters.");
    tabs[name] = value.trim();
  }
  return tabs;
}

// body -> { config, secret } for one kind. secret undefined = keep the saved one.
function validate(kind, body = {}, existing = null) {
  const keep = (value) => value === undefined || value === null || value === "";
  switch (kind) {
    case "brightspace":
      return { config: {}, secret: keep(body.feedUrl) && existing ? undefined : webAddress(body.feedUrl, "calendar feed address", { httpsOnly: true }) };
    case "garmin":
      return { config: {}, secret: keep(body.apiKey) && existing ? undefined : key(body.apiKey, "Garmin key") };
    case "recipe_site":
    case "portfolio": {
      const label = kind === "portfolio" ? "portfolio site address" : "recipe site address";
      const url = webAddress(body.url ?? existing?.config.url, label);
      return { config: { url: new URL(url).href }, secret: keep(body.apiKey) && existing ? undefined : key(body.apiKey, "API key") };
    }
    case "work_sheet":
      return { config: { sheetId: sheetId(body.sheetId ?? existing?.config.sheetId), tabs: tabNames(body.tabs ?? existing?.config.tabs) }, secret: null };
    case "dragonvale_sheet":
      return { config: { sheetId: sheetId(body.sheetId ?? existing?.config.sheetId) }, secret: null };
    case "budget_sheet":
      return { config: { sheetId: sheetId(body.sheetId ?? existing?.config.sheetId), startMonth: startMonth(body.startMonth ?? existing?.config.startMonth) }, secret: null };
    default:
      throw new ConnectionError("Unknown connection.", 404);
  }
}

function createConnections({ database, encryptionKey = process.env.TOKEN_ENCRYPTION_KEY } = {}) {
  let tokenCrypto = null;
  const cryptoBox = () => {
    if (!tokenCrypto) {
      try {
        tokenCrypto = createTokenCrypto(encryptionKey);
      } catch {
        throw new ConnectionError("Saving keys needs TOKEN_ENCRYPTION_KEY on the server (32 random bytes, base64).", 503);
      }
    }
    return tokenCrypto;
  };
  const db = () => {
    if (!database) throw new ConnectionError("Database is unavailable.", 503);
    return database;
  };

  function fromRow(row) {
    let secret = null;
    let unreadable = false;
    if (row.secret_encrypted) {
      try {
        secret = cryptoBox().decrypt(row.secret_encrypted);
      } catch {
        unreadable = true;
      }
    }
    return {
      kind: row.kind,
      config: row.config || {},
      secret,
      unreadable,
      hint: row.secret_hint,
      lastOkAt: row.last_ok_at,
      lastError: row.last_error,
      lastAttemptAt: row.last_attempt_at,
      updatedAt: row.updated_at
    };
  }

  const COLUMNS = "kind, config, secret_encrypted, secret_hint, last_ok_at, last_error, last_attempt_at, updated_at";

  // The decrypted connection, or null. Server-side only.
  async function get(userId, kind) {
    const { rows } = await db().query(`SELECT ${COLUMNS} FROM user_connections WHERE user_id = $1 AND kind = $2`, [userId, kind]);
    return rows[0] ? fromRow(rows[0]) : null;
  }

  // Status of every connection, safe for the browser (no secrets).
  async function list(userId) {
    const { rows } = await db().query(
      `SELECT kind, config, secret_hint, (secret_encrypted IS NOT NULL OR lookup_hash IS NOT NULL) AS has_secret,
              last_ok_at, last_error, last_attempt_at, updated_at
       FROM user_connections WHERE user_id = $1`,
      [userId]
    );
    const byKind = new Map(rows.map((row) => [row.kind, row]));
    return Object.fromEntries(KINDS.map((kind) => {
      const row = byKind.get(kind);
      return [kind, row ? {
        saved: true,
        hint: row.secret_hint || null,
        config: row.config || {},
        lastOkAt: row.last_ok_at,
        lastError: row.last_error,
        lastAttemptAt: row.last_attempt_at,
        updatedAt: row.updated_at
      } : { saved: false }];
    }));
  }

  async function save(userId, kind, body) {
    if (!KINDS.includes(kind) || kind === "email_intake") throw new ConnectionError("Unknown connection.", 404);
    const existing = await get(userId, kind);
    const { config, secret } = validate(kind, body, existing);
    const encrypted = secret ? cryptoBox().encrypt(secret) : null;
    await db().query(
      `INSERT INTO user_connections (user_id, kind, config, secret_encrypted, secret_hint)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (user_id, kind) DO UPDATE SET
         config = EXCLUDED.config,
         secret_encrypted = CASE WHEN $6 THEN user_connections.secret_encrypted ELSE EXCLUDED.secret_encrypted END,
         secret_hint = CASE WHEN $6 THEN user_connections.secret_hint ELSE EXCLUDED.secret_hint END,
         last_error = NULL, last_ok_at = NULL, last_attempt_at = NULL,
         updated_at = NOW()`,
      [userId, kind, JSON.stringify(config), encrypted, secret ? hintOf(secret) : null, secret === undefined]
    );
    return config;
  }

  async function remove(userId, kind) {
    const { rowCount } = await db().query("DELETE FROM user_connections WHERE user_id = $1 AND kind = $2", [userId, kind]);
    return rowCount > 0;
  }

  // After a sync or check: error null = it worked. Messages must never hold a secret.
  async function record(userId, kind, error) {
    const message = error ? String(error.message || error).slice(0, 500) : null;
    await db().query(
      `UPDATE user_connections SET last_attempt_at = NOW(), last_error = $3,
         last_ok_at = CASE WHEN $3::text IS NULL THEN NOW() ELSE last_ok_at END
       WHERE user_id = $1 AND kind = $2`,
      [userId, kind, message]
    );
  }

  // Everyone who can be synced for one kind: has the connection and isn't disabled.
  // People with this connection saved and a feature that uses it on (a sync never
  // runs for a feature the person doesn't have).
  async function usersWith(kind, featureIds = featuresNeeding(kind)) {
    const { rows } = await db().query(
      `SELECT u.id::text AS id, u.username, u.time_zone, u.role
       FROM user_connections c JOIN users u ON u.id = c.user_id
       WHERE c.kind = $1 AND u.disabled_at IS NULL
       ORDER BY u.id`,
      [kind]
    );
    return featureIds.length ? filterUsersWith(db(), rows, featureIds) : rows;
  }

  // Gmail intake: a new token for this person (shown once), stored as a hash.
  async function newIntakeToken(userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    await setIntakeToken(userId, token);
    return token;
  }
  async function setIntakeToken(userId, token) {
    await db().query(
      `INSERT INTO user_connections (user_id, kind, lookup_hash, secret_hint)
       VALUES ($1, 'email_intake', $2, $3)
       ON CONFLICT (user_id, kind) DO UPDATE SET lookup_hash = EXCLUDED.lookup_hash,
         secret_hint = EXCLUDED.secret_hint, last_error = NULL, last_ok_at = NULL, updated_at = NOW()`,
      [userId, sha256(token), hintOf(token)]
    );
  }
  // The (enabled) person a Gmail intake token belongs to, or null.
  async function intakeUser(token) {
    if (typeof token !== "string" || token.length < 32) return null;
    const { rows } = await db().query(
      `SELECT u.id, u.time_zone, u.role FROM user_connections c JOIN users u ON u.id = c.user_id
       WHERE c.kind = 'email_intake' AND c.lookup_hash = $1 AND u.disabled_at IS NULL`,
      [sha256(token)]
    );
    return rows[0] || null;
  }

  // A client built from one person's connection, rebuilt only when it changes.
  // build(connection) -> client; returns null when they have none.
  function perUser(kind, build) {
    const cache = new Map();
    return async (userId) => {
      const connection = await get(userId, kind);
      const id = String(userId);
      if (!connection || connection.unreadable) {
        cache.delete(id);
        return null;
      }
      const stamp = new Date(connection.updatedAt).toISOString();
      const hit = cache.get(id);
      if (hit && hit.stamp === stamp) return hit.client;
      const client = build(connection);
      cache.set(id, { stamp, client });
      return client;
    };
  }

  return { get, list, save, remove, record, usersWith, newIntakeToken, setIntakeToken, intakeUser, perUser, validate };
}

// Runs fn for each user in turn, a little apart, so one person's failure never stops
// the others. fn(user) may throw; onError(user, error) records it.
async function forEachUser(users, fn, { pauseMs = 1500, onError = () => {}, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()));
  const results = [];
  for (const [index, user] of users.entries()) {
    if (index > 0 && pauseMs) await wait(pauseMs);
    try {
      results.push({ user, result: await fn(user) });
    } catch (error) {
      results.push({ user, error });
      try {
        await onError(user, error);
      } catch {
        // Recording the failure must not stop the loop.
      }
    }
  }
  return results;
}

module.exports = { ConnectionError, KINDS, TAB_KEYS, createConnections, forEachUser, sha256, validate };
