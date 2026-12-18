// In-process Postgres (PGlite, WASM) with every migration applied, behind the
// same query/connect interface as core/database.js. No server or .env needed.
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS = path.join(__dirname, "..", "..", "migrations");
const INT8 = 20;
const NUMERIC = 1700;

function adapt(result) {
  return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
}

async function createTestDatabase() {
  const { PGlite } = await import("@electric-sql/pglite");
  // Match node-pg: BIGINT and NUMERIC come back as strings.
  const db = new PGlite({ parsers: { [INT8]: (value) => value, [NUMERIC]: (value) => value } });
  for (const name of fs.readdirSync(MIGRATIONS).filter((file) => file.endsWith(".sql")).sort()) {
    await db.exec(fs.readFileSync(path.join(MIGRATIONS, name), "utf8"));
  }

  // PGlite has one session, so "connections" share it; a queue keeps one
  // transaction from interleaving with another caller's statements.
  let tail = Promise.resolve();
  async function query(sql, values) {
    if (values === undefined && /;\s*\S/.test(sql)) {
      const results = await db.exec(sql);
      return adapt(results[results.length - 1]);
    }
    return adapt(await db.query(sql, values || []));
  }
  const database = {
    query: (sql, values) => {
      const run = tail.then(() => query(sql, values));
      tail = run.catch(() => {});
      return run;
    },
    async connect() {
      let release;
      const previous = tail;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      return { query, release: () => release() };
    },
    close: () => db.close()
  };
  return database;
}

async function createUser(database, { username = "nate", timeZone = "America/Toronto" } = {}) {
  const { rows } = await database.query(
    "INSERT INTO users (username, password_hash, time_zone) VALUES ($1, 'x', $2) RETURNING id",
    [username, timeZone]
  );
  return { id: rows[0].id, time_zone: timeZone };
}

module.exports = { createTestDatabase, createUser };
