// End-of-day clear for the grocery list: checked items stay (grayed out) for the
// rest of the day, then are deleted from the recipe site. "Checked before today"
// means checked and last changed on the site before local midnight in the
// user's time zone (the site updates updatedAt when an item is checked).
// Runs when the list is loaded and hourly while the server is awake.
const { createRecipeSiteClient, RecipeSiteError } = require("./recipe-site");
const { today } = require("./time");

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

// Like the Brightspace and Garmin syncs, the recipe site key belongs to the
// hub's only user, whose time zone decides when the day ends.
function startGroceryClearScheduler({
  database,
  recipeSite = createRecipeSiteClient(),
  intervalMs = HOUR,
  logger = console,
  now = () => new Date()
} = {}) {
  if (!recipeSite.configured) return null;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const { rows } = await database.query("SELECT id, time_zone FROM users ORDER BY id LIMIT 2");
      if (rows.length !== 1) return;
      const removed = await clearCheckedBeforeToday({ recipeSite, dayStart: today(rows[0].time_zone, now()).start });
      if (removed) logger.info(`Grocery list: cleared ${removed} item(s) checked before today.`);
    } catch (error) {
      logger.error("Grocery end-of-day clear failed:", error.message);
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

module.exports = { checkedBefore, clearCheckedBeforeToday, startGroceryClearScheduler };
