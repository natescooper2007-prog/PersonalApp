require("dotenv").config();

const fs = require("node:fs/promises");
const path = require("node:path");
const { createDatabase } = require("./database");

async function runMigrations(
  database,
  migrationsDirectory = path.join(__dirname, "..", "migrations"),
  { log = console.log } = {}
) {
  const files = (await fs.readdir(migrationsDirectory))
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort();
  const client = await (database.connect ? database.connect() : database.pool.connect());
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const name of files) {
      const sql = await fs.readFile(path.join(migrationsDirectory, name), "utf8");
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock(751904211)");
        const { rows } = await client.query(
          "SELECT name FROM schema_migrations WHERE name = $1",
          [name]
        );
        if (rows.length > 0) {
          await client.query("COMMIT");
          log(`Already applied: ${name}`);
          continue;
        }
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        const rollbackError = await client.query("ROLLBACK").then(
          () => null,
          (rollbackFailure) => rollbackFailure
        );
        if (rollbackError) error.rollbackError = rollbackError;
        throw error;
      }
      log(`Applied: ${name}`);
    }
  } finally {
    client.release();
  }
}

if (require.main === module) {
  const database = createDatabase();
  runMigrations(database)
    .then(() => database.close())
    .catch(async (error) => {
      console.error("Migration failed:", error.code || error.message);
      await database.close();
      process.exitCode = 1;
    });
}

module.exports = { runMigrations };
