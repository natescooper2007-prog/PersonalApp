// End-of-day clear for the grocery list: checked items stay (grayed out) for the
// rest of the day, then are deleted from the recipe site. "Checked before today"
// means checked and last changed on the site before local midnight in the
// user's time zone (the site updates updatedAt when an item is checked).
// Runs when the list is loaded and hourly while the server is awake.
const { createRecipeSiteClient, RecipeSiteError } = require("./recipe-site");
const { today } = require("./time");
const { createConnections, forEachUser } = require("./connections");

const HOUR = 60 * 60 * 1000;

function checkedBefore(item, dayStart) {
  if (!item?.checked) return false;
  const changed = new Date(item.updatedAt);
  return !Number.isNaN(changed.getTime()) && changed < dayStart;
}

// items: the list as just fetched (saves a request). Returns the number removed.
async function clearCheckedBeforeToday({ recipeSite, dayStart, items }) {
  const list = items || await recipeSite.listGrocery();
  let removed = 0;
  for (const item of list.filter((entry) => checkedBefore(entry, dayStart))) {
    try {
      await recipeSite.deleteGroceryItem(item.id);
      removed += 1;
    } catch (error) {
      // Already gone (deleted on the website meanwhile): nothing to do.
      if (!(error instanceof RecipeSiteError && error.status === 404)) throw error;
    }
  }
  return removed;
}

// Hourly, for everyone with a recipe site saved: each person's own list, with the
// day ending at midnight in their own time zone. recipeSite (tests): one client for all.
function startGroceryClearScheduler({
  database,
  connections = createConnections({ database }),
  recipeSite = null,
  intervalMs = HOUR,
  logger = console,
  now = () => new Date(),
  pauseMs
} = {}) {
  const siteFor = recipeSite
    ? async () => recipeSite
    : connections.perUser("recipe_site", (connection) => createRecipeSiteClient({ baseUrl: connection.config.url, apiKey: connection.secret }));
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const users = recipeSite
        ? (await database.query("SELECT id::text AS id, time_zone FROM users WHERE disabled_at IS NULL ORDER BY id")).rows
        : await connections.usersWith("recipe_site", ["cooking.grocery"]);
      const results = await forEachUser(users, async (user) => {
        const site = await siteFor(user.id);
        if (!site?.configured) return 0;
        return clearCheckedBeforeToday({ recipeSite: site, dayStart: today(user.time_zone, now()).start });
      }, { pauseMs });
      for (const { user, result, error } of results) {
        if (error) logger.error(`Grocery end-of-day clear failed for user ${user.id}:`, error.message);
        else if (result) logger.info(`Grocery list: cleared ${result} item(s) checked before today for user ${user.id}.`);
      }
    } catch (error) {
      logger.error("Grocery end-of-day clear failed:", error.message);
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer), run };
}

module.exports = { checkedBefore, clearCheckedBeforeToday, startGroceryClearScheduler };
