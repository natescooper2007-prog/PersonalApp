const { Pool } = require("pg");

const RETRYABLE_CODES = new Set([
  "08000",
  "08003",
  "08006",
  "08001",
  "08004",
  "57P01",
  "57P02",
  "57P03",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE"
]);

function isRetryable(error) {
  return RETRYABLE_CODES.has(error.code) ||
    (typeof error.message === "string" &&
      /connection terminated unexpectedly|socket hang up|connection timeout/i.test(error.message));
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function createDatabase({
  connectionString = process.env.DATABASE_URL,
  PoolClass = Pool,
  retryDelayMs = 300,
  poolOptions = {}
} = {}) {
  if (!connectionString) {
    throw new Error("DATABASE_URL is required to connect to the database.");
  }

  const pool = new PoolClass({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
    query_timeout: 25000,
    statement_timeout: 20000,
    keepAlive: true,
    ...poolOptions
  });
  pool.on("error", (error) => {
    console.error("An idle database connection was closed.", error.code || "database error");
  });

  async function query(text, values) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await pool.query(text, values);
      } catch (error) {
        if (attempt > 0 || !isRetryable(error)) throw error;
        await delay(retryDelayMs);
      }
    }
  }

  async function connect() {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await pool.connect();
      } catch (error) {
        if (attempt > 0 || !isRetryable(error)) throw error;
        await delay(retryDelayMs);
      }
    }
  }

  return {
    pool,
    query,
    connect,
    async close() {
      await pool.end();
    }
  };
}

module.exports = { createDatabase, isRetryable };
