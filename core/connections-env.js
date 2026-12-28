// One-time move of the old per-person environment variables into the owner's
// connections. Runs at startup. For each kind it copies the variables only if the
// owner has no connection of that kind yet, then remembers (app_settings
// 'env_moved') that the kind was handled, so deleting the connection later in
// Settings never brings it back. Values are never logged.
// Once the owner sees the connections in Settings, delete these variables on Render.
const MOVES = [
  { kind: "brightspace", vars: ["BRIGHTSPACE_FEED_URL"], body: (env) => ({ feedUrl: env.BRIGHTSPACE_FEED_URL }) },
  { kind: "garmin", vars: ["GARMIN_API_KEY"], body: (env) => ({ apiKey: env.GARMIN_API_KEY }) },
  { kind: "recipe_site", vars: ["RECIPE_SITE_URL", "RECIPE_SITE_API_KEY"], body: (env) => ({ url: env.RECIPE_SITE_URL, apiKey: env.RECIPE_SITE_API_KEY }) },
  {
    kind: "work_sheet",
    vars: ["GOOGLE_SHEET_ID"],
    body: (env) => ({
      sheetId: env.GOOGLE_SHEET_ID,
      tabs: {
        contacts: env.WORK_CONTACTS_TAB,
        companies: env.WORK_COMPANIES_TAB,
        applications: env.WORK_APPLICATIONS_TAB,
        accounts: env.WORK_ACCOUNTS_TAB
      }
    })
  },
  { kind: "dragonvale_sheet", vars: ["DRAGONVALE_SHEET_ID"], body: (env) => ({ sheetId: env.DRAGONVALE_SHEET_ID }) },
  { kind: "portfolio", vars: ["PORTFOLIO_API_URL", "PORTFOLIO_API_KEY"], body: (env) => ({ url: env.PORTFOLIO_API_URL, apiKey: env.PORTFOLIO_API_KEY }) },
  { kind: "email_intake", vars: ["EMAIL_WEBHOOK_SECRET"] }
];
const ALL_VARS = [...new Set([...MOVES.flatMap((move) => move.vars), "WORK_CONTACTS_TAB", "WORK_COMPANIES_TAB", "WORK_APPLICATIONS_TAB", "WORK_ACCOUNTS_TAB"])];

async function moveEnvToOwner({ database, connections, env = process.env, logger = console }) {
  const present = MOVES.filter((move) => move.vars.every((name) => typeof env[name] === "string" && env[name].trim()));
  if (!present.length) return { moved: [], skipped: [] };
  const { rows: owners } = await database.query(
    "SELECT id FROM users WHERE role = 'owner' AND disabled_at IS NULL ORDER BY id LIMIT 1"
  );
  if (!owners.length) return { moved: [], skipped: [], waiting: "no owner yet" };
  const ownerId = owners[0].id;
  const { rows: state } = await database.query("SELECT value FROM app_settings WHERE key = 'env_moved'");
  const done = new Set(Array.isArray(state[0]?.value) ? state[0].value : []);
  const moved = [];
  const skipped = [];
  for (const move of present) {
    if (done.has(move.kind)) continue;
    try {
      if (await connections.get(ownerId, move.kind)) {
        skipped.push({ kind: move.kind, reason: "the owner already has this connection" });
      } else if (move.kind === "email_intake") {
        const secret = env.EMAIL_WEBHOOK_SECRET.trim();
        if (Buffer.byteLength(secret) < 32) throw new Error("EMAIL_WEBHOOK_SECRET is shorter than 32 bytes");
        await connections.setIntakeToken(ownerId, secret);
        moved.push(move.kind);
      } else {
        await connections.save(ownerId, move.kind, move.body(env));
        moved.push(move.kind);
      }
      done.add(move.kind);
    } catch (error) {
      // ConnectionError messages never contain the value.
      skipped.push({ kind: move.kind, reason: error.message });
      logger.error(`Moving ${move.vars.join(" + ")} into the owner's connections failed: ${error.message}`);
      continue;
    }
  }
  await database.query(
    `INSERT INTO app_settings (key, value) VALUES ('env_moved', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify([...done].sort())]
  );
  for (const kind of moved) {
    const vars = MOVES.find((move) => move.kind === kind).vars;
    logger.info(`Moved ${vars.join(" + ")} into the owner's connections. Delete ${vars.length > 1 ? "them" : "it"} from the server environment.`);
  }
  return { moved, skipped };
}

module.exports = { ALL_VARS, MOVES, moveEnvToOwner };
