// Meal plan (cooking.mealplan): /api/cooking/meals… and /api/cooking/meal-settings, added to the
// Cooking router (req.recipeSite is the person's own recipe site). Every query filters by
// req.user.id. Changes are saved here first, then sent to the person's Meals calendar in
// Google by core/meal-sync.js.
const { MESSAGES } = require("../../core/meal-sync");
const { RecipeSiteError } = require("../../core/recipe-site");
const { SLOTS, cleanSlots, hhmm, mealTime, mondayOf, slotSettings, weekDates } = require("../../core/meals");
const { addDays } = require("../../core/time");

const KINDS = new Set(["recipe", "card", "text"]);
const SYNC_DEBOUNCE_MS = 1500;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseId(value) {
  return typeof value === "string" && /^[1-9]\d{0,17}$/.test(value) ? value : null;
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function dateValue(value) {
  if (!validDate(value)) throw httpError(400, "Choose a day.");
  return value;
}

function slotValue(value) {
  if (!SLOTS.includes(value)) throw httpError(400, "Choose breakfast, lunch, dinner or snack.");
  return value;
}

function servingsValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 100) throw httpError(400, "Servings must be between 0 and 100.");
  return Math.round(number * 100) / 100;
}

function textValue(value, { max, label, required = false }) {
  if (value === undefined || value === null) {
    if (required) throw httpError(400, `${label} is required.`);
    return "";
  }
  if (typeof value !== "string") throw httpError(400, `${label} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw httpError(400, `${label} is required.`);
  if (trimmed.length > max) throw httpError(400, `${label} must be ${max} characters or fewer.`);
  return trimmed;
}

function timeValue(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw httpError(400, "Enter a time like 18:30.");
  return value;
}

// "4", "4-6" or "Serves 4" -> 4; anything else -> null (never guessed).
function servingsFrom(text) {
  const match = /(\d+(?:\.\d+)?)/.exec(String(text ?? ""));
  const number = match ? Number(match[1]) : null;
  return number && number > 0 && number <= 100 ? number : null;
}

function sameMoment(a, b) {
  return a && b && new Date(a).getTime() === new Date(b).getTime();
}

function mealJson(row, slots, recipeSite) {
  return {
    id: String(row.id),
    date: String(row.local_date).slice(0, 10),
    slot: row.slot,
    position: row.position,
    kind: row.kind,
    recipeId: row.recipe_id,
    cardId: row.card_id === null ? null : String(row.card_id),
    title: row.title,
    servings: row.servings === null ? null : Number(row.servings),
    note: row.note,
    time: mealTime(row, slots),
    timeOverride: hhmm(row.time_override),
    recipeUrl: row.recipe_id ? recipeSite.recipeUrl(row.recipe_id) : null,
    groceriesAddedAt: row.groceries_added_at,
    groceriesServings: row.groceries_servings === null ? null : Number(row.groceries_servings),
    // The last change came from Google (and nothing was edited in the app since).
    fromGoogle: sameMoment(row.from_google_at, row.app_updated_at),
    synced: Boolean(row.google_event_id) && sameMoment(row.synced_at, row.app_updated_at)
  };
}

function addMealRoutes(router, { database, mealSync, googleCalendar, autoSync = true, logger = console }) {
  const db = () => {
    if (!database) throw httpError(503, "Database is unavailable.");
    return database;
  };
  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof RecipeSiteError) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  };

  // After a change: one sync a moment later (several quick edits share it).
  const timers = new Map();
  function queueSync(userId) {
    if (!autoSync || !mealSync) return;
    const key = String(userId);
    clearTimeout(timers.get(key));
    const timer = setTimeout(() => {
      timers.delete(key);
      mealSync.sync(userId).catch((error) => logger.error(`Meal plan sync failed for user ${userId}:`, error.code || "error"));
    }, SYNC_DEBOUNCE_MS);
    timer.unref?.();
    timers.set(key, timer);
  }

  async function settingsOf(userId) {
    await db().query("INSERT INTO meal_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [userId]);
    const { rows } = await db().query("SELECT * FROM meal_settings WHERE user_id = $1", [userId]);
    return rows[0];
  }

  async function googleStatus(userId, settings) {
    let status = { configured: false, connected: false, canWriteMeals: false };
    try {
      if (googleCalendar) status = await googleCalendar.getStatus(userId);
    } catch {
      // Shown as not connected.
    }
    const error = status.connected ? (status.canWriteMeals ? settings.last_error_code : "needs_scope") : null;
    return {
      configured: Boolean(status.configured),
      connected: Boolean(status.connected),
      canWriteMeals: Boolean(status.canWriteMeals),
      lastSyncedAt: settings.last_synced_at,
      error: error || null,
      message: error ? MESSAGES[error] : null
    };
  }

  async function ownMeal(userId, id) {
    const mealId = parseId(id);
    if (!mealId) throw httpError(404, "Meal not found.");
    const { rows } = await db().query("SELECT *, local_date::text AS local_date FROM meals WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL", [userId, mealId]);
    if (!rows[0]) throw httpError(404, "Meal not found.");
    return rows[0];
  }

  const boardOn = async (req) => (await req.features()).on.has("cooking.board");

  // ---- The week ----

  router.get("/meals", route(async (req, res) => {
    const today = req.today().date;
    const requested = req.query.week === undefined ? today : req.query.week;
    if (!validDate(requested)) throw httpError(400, "Choose a week.");
    const monday = mondayOf(requested);
    const thisMonday = mondayOf(today);
    const settings = await settingsOf(req.user.id);
    const slots = slotSettings(settings.slots);
    const [{ rows }, { rows: thisWeek }] = await Promise.all([
      db().query(
        `SELECT *, local_date::text AS local_date FROM meals WHERE user_id = $1 AND deleted_at IS NULL AND local_date >= $2 AND local_date < $3
         ORDER BY meals.local_date, slot, position, id`,
        [req.user.id, monday, addDays(monday, 7)]
      ),
      db().query(
        "SELECT COUNT(*)::int AS count FROM meals WHERE user_id = $1 AND deleted_at IS NULL AND local_date >= $2 AND local_date < $3",
        [req.user.id, thisMonday, addDays(thisMonday, 7)]
      )
    ]);
    const meals = rows.map((row) => mealJson(row, slots, req.recipeSite));
    res.json({
      week: monday,
      thisWeek: thisMonday,
      today,
      days: weekDates(monday).map((date) => ({ date, meals: meals.filter((meal) => meal.date === date) })),
      thisWeekCount: thisWeek[0].count,
      settings: { slots, showBusy: settings.show_busy, collapsed: settings.collapsed },
      google: await googleStatus(req.user.id, settings),
      boardOn: await boardOn(req),
      recipeSite: req.recipeSite.configured
    });
  }));

  router.post("/meals", route(async (req, res) => {
    const body = req.body || {};
    const date = dateValue(body.date);
    const slot = slotValue(body.slot);
    const kind = KINDS.has(body.kind) ? body.kind : null;
    if (!kind) throw httpError(400, "Pick a recipe, a board card or type a meal.");
    let servings = servingsValue(body.servings);
    const note = textValue(body.note, { max: 1000, label: "Note" });
    let title;
    let recipeId = null;
    let cardId = null;
    if (kind === "recipe") {
      if (typeof body.recipeId !== "string" || !body.recipeId) throw httpError(400, "Pick a recipe.");
      const recipe = await req.recipeSite.findRecipe(body.recipeId);
      if (!recipe) throw httpError(404, "That recipe isn't on your recipe site.");
      recipeId = recipe.id;
      title = recipe.title;
      if (servings === null) servings = servingsFrom((await req.recipeSite.getRecipe(recipe.id).catch(() => null))?.servings);
    } else if (kind === "card") {
      if (!(await boardOn(req))) throw httpError(404, "Not found.");
      const id = parseId(String(body.cardId ?? ""));
      const { rows } = await db().query("SELECT id, title, recipe_id FROM recipe_cards WHERE user_id = $1 AND id = $2", [req.user.id, id]);
      if (!rows[0]) throw httpError(404, "That card isn't on your board.");
      cardId = rows[0].id;
      title = rows[0].title;
      recipeId = rows[0].recipe_id;
    } else {
      title = textValue(body.title, { max: 200, label: "Meal", required: true });
    }
    const { rows } = await db().query(
      `INSERT INTO meals (user_id, local_date, slot, kind, recipe_id, card_id, title, servings, note, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
         (SELECT COALESCE(MAX(position) + 1, 0) FROM meals WHERE user_id = $1 AND local_date = $2 AND slot = $3 AND deleted_at IS NULL))
       RETURNING *, local_date::text AS local_date`,
      [req.user.id, date, slot, kind, recipeId, cardId, title, servings, note]
    );
    queueSync(req.user.id);
    const settings = await settingsOf(req.user.id);
    res.status(201).json({ meal: mealJson(rows[0], slotSettings(settings.slots), req.recipeSite) });
  }));

  router.patch("/meals/:id", route(async (req, res) => {
    const meal = await ownMeal(req.user.id, req.params.id);
    const body = req.body || {};
    const sets = [];
    const values = [req.user.id, meal.id];
    const set = (column, value) => { values.push(value); sets.push(`${column} = $${values.length}`); };
    if ("title" in body) set("title", textValue(body.title, { max: 200, label: "Meal", required: true }));
    if ("servings" in body) set("servings", servingsValue(body.servings));
    if ("note" in body) set("note", textValue(body.note, { max: 1000, label: "Note" }));
    if ("time" in body) set("time_override", timeValue(body.time));
    if ("date" in body) set("local_date", dateValue(body.date));
    if ("slot" in body) set("slot", slotValue(body.slot));
    if (!sets.length) throw httpError(400, "No changes supplied.");
    const { rows } = await db().query(
      `UPDATE meals SET ${sets.join(", ")}, app_updated_at = NOW() WHERE user_id = $1 AND id = $2 RETURNING *, local_date::text AS local_date`,
      values
    );
    queueSync(req.user.id);
    const settings = await settingsOf(req.user.id);
    res.json({ meal: mealJson(rows[0], slotSettings(settings.slots), req.recipeSite) });
  }));

  // Move to another day or slot (drag, or "Move to…"), at index in that slot's list.
  router.post("/meals/:id/move", route(async (req, res) => {
    const meal = await ownMeal(req.user.id, req.params.id);
    const date = dateValue(req.body?.date);
    const slot = slotValue(req.body?.slot);
    const index = Number.isInteger(req.body?.index) && req.body.index >= 0 ? req.body.index : null;
    const client = await db().connect();
    try {
      await client.query("BEGIN");
      const { rows: others } = await client.query(
        `SELECT id FROM meals WHERE user_id = $1 AND local_date = $2 AND slot = $3 AND deleted_at IS NULL AND id <> $4
         ORDER BY position, id`,
        [req.user.id, date, slot, meal.id]
      );
      const ids = others.map((row) => String(row.id));
      ids.splice(index === null ? ids.length : Math.min(index, ids.length), 0, String(meal.id));
      const changedSlot = meal.slot !== slot;
      await client.query(
        `UPDATE meals SET local_date = $3, slot = $4, time_override = CASE WHEN $5::boolean THEN NULL ELSE time_override END,
           app_updated_at = NOW()
         WHERE user_id = $1 AND id = $2`,
        [req.user.id, meal.id, date, slot, changedSlot]
      );
      for (const [position, id] of ids.entries()) {
        await client.query("UPDATE meals SET position = $3 WHERE user_id = $1 AND id = $2", [req.user.id, id, position]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    queueSync(req.user.id);
    res.json({ ok: true });
  }));

  // Deleted here at once; a meal already in Google waits (hidden) until its event is deleted.
  router.delete("/meals/:id", route(async (req, res) => {
    const meal = await ownMeal(req.user.id, req.params.id);
    if (meal.google_event_id) {
      await db().query("UPDATE meals SET deleted_at = NOW(), app_updated_at = NOW() WHERE user_id = $1 AND id = $2", [req.user.id, meal.id]);
      queueSync(req.user.id);
    } else {
      await db().query("DELETE FROM meals WHERE user_id = $1 AND id = $2", [req.user.id, meal.id]);
    }
    res.status(204).end();
  }));

  // ---- Picking a meal ----

  router.get("/meals/recipes", route(async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase().slice(0, 100) : "";
    const recipes = await req.recipeSite.listRecipes();
    const matches = recipes
      .filter((recipe) => !query || recipe.title.toLowerCase().includes(query) || recipe.tags.some((tag) => tag.toLowerCase().includes(query)))
      .slice(0, 25)
      .map((recipe) => ({ id: recipe.id, title: recipe.title, tags: recipe.tags, url: req.recipeSite.recipeUrl(recipe.id) }));
    res.json({ recipes: matches });
  }));

  router.get("/meals/cards", route(async (req, res) => {
    if (!(await boardOn(req))) return res.json({ cards: [] });
    const { rows } = await db().query(
      "SELECT id::text AS id, title, recipe_id, board_column FROM recipe_cards WHERE user_id = $1 ORDER BY board_column, position, id",
      [req.user.id]
    );
    res.json({ cards: rows.map((row) => ({ id: row.id, title: row.title, recipeId: row.recipe_id, column: row.board_column })) });
  }));

  // ---- Ingredients to the grocery list ----

  async function weekMeals(userId, week) {
    if (!validDate(week)) throw httpError(400, "Choose a week.");
    const monday = mondayOf(week);
    const { rows } = await db().query(
      `SELECT *, local_date::text AS local_date FROM meals WHERE user_id = $1 AND deleted_at IS NULL AND local_date >= $2 AND local_date < $3
       ORDER BY meals.local_date, slot, position, id`,
      [userId, monday, addDays(monday, 7)]
    );
    return { monday, rows };
  }

  // What would be added: each recipe meal, its servings and ingredients (as written; the site
  // scales them). Meals already added are listed as such; free-text meals can't be added.
  router.get("/meals/groceries", route(async (req, res) => {
    const { monday, rows } = await weekMeals(req.user.id, String(req.query.week || req.today().date));
    const recipes = new Map();
    const items = [];
    const skipped = [];
    for (const meal of rows) {
      if (!meal.recipe_id) { skipped.push({ id: String(meal.id), title: meal.title, date: String(meal.local_date).slice(0, 10), slot: meal.slot }); continue; }
      if (!recipes.has(meal.recipe_id)) recipes.set(meal.recipe_id, await req.recipeSite.getRecipe(meal.recipe_id).catch(() => null));
      const recipe = recipes.get(meal.recipe_id);
      const servings = meal.servings === null ? null : Number(meal.servings);
      const added = Boolean(meal.groceries_added_at);
      const addedServings = meal.groceries_servings === null ? null : Number(meal.groceries_servings);
      items.push({
        id: String(meal.id),
        title: meal.title,
        date: String(meal.local_date).slice(0, 10),
        slot: meal.slot,
        servings,
        state: !added ? "new" : addedServings === servings ? "added" : "servings_changed",
        addedServings,
        ingredients: Array.isArray(recipe?.ingredients)
          ? recipe.ingredients.flatMap((group) => (Array.isArray(group?.items) ? group.items : [])).filter((item) => typeof item === "string").slice(0, 60)
          : null
      });
    }
    res.json({ week: monday, items, skipped });
  }));

  // Adds the chosen meals (ids). One already added is skipped unless it's in again.
  router.post("/meals/groceries", route(async (req, res) => {
    const ids = new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String));
    const again = new Set((Array.isArray(req.body?.again) ? req.body.again : []).map(String));
    const { rows } = await weekMeals(req.user.id, String(req.body?.week || req.today().date));
    const added = [];
    const skipped = [];
    for (const meal of rows) {
      const id = String(meal.id);
      if (!ids.has(id)) continue;
      if (!meal.recipe_id) { skipped.push({ id, reason: "not_a_recipe" }); continue; }
      if (meal.groceries_added_at && !again.has(id)) { skipped.push({ id, reason: "already_added" }); continue; }
      try {
        const result = await req.recipeSite.addRecipeToGrocery({ recipeId: meal.recipe_id, servings: meal.servings === null ? null : Number(meal.servings) });
        await db().query(
          "UPDATE meals SET groceries_added_at = NOW(), groceries_servings = servings WHERE user_id = $1 AND id = $2",
          [req.user.id, meal.id]
        );
        added.push({ id, title: meal.title, items: Number(result?.added) || 0 });
      } catch (error) {
        // Stop at the first failure and say which were added before it.
        return res.status(error.status || 502).json({ error: error.message, added, skipped });
      }
    }
    res.json({ added, skipped });
  }));

  // ---- Google ----

  router.post("/meals/sync", route(async (req, res) => {
    if (!mealSync) throw httpError(503, "Google Calendar isn't set up on the server.");
    try {
      const result = await mealSync.sync(req.user.id);
      const settings = await settingsOf(req.user.id);
      res.json({ result, google: await googleStatus(req.user.id, settings) });
    } catch (error) {
      const settings = await settingsOf(req.user.id);
      res.status(error.status || 502).json({ error: error.message, code: error.code, google: await googleStatus(req.user.id, settings) });
    }
  }));

  router.post("/meals/google/recreate", route(async (req, res) => {
    if (!mealSync) throw httpError(503, "Google Calendar isn't set up on the server.");
    await mealSync.recreate(req.user.id);
    queueSync(req.user.id);
    res.status(204).end();
  }));

  router.get("/meals/busy", route(async (req, res) => {
    const week = String(req.query.week || req.today().date);
    if (!validDate(week)) throw httpError(400, "Choose a week.");
    const settings = await settingsOf(req.user.id);
    if (!settings.show_busy || !mealSync) return res.json({ busy: [] });
    try {
      res.json({ busy: await mealSync.busy(req.user.id, mondayOf(week), req.user.time_zone) });
    } catch {
      res.json({ busy: [], error: "Couldn't read your other Google events." });
    }
  }));

  // ---- Settings ----

  router.get("/meal-settings", route(async (req, res) => {
    const settings = await settingsOf(req.user.id);
    res.json({ slots: slotSettings(settings.slots), showBusy: settings.show_busy, collapsed: settings.collapsed });
  }));

  router.put("/meal-settings", route(async (req, res) => {
    const body = req.body || {};
    const current = await settingsOf(req.user.id);
    const slots = "slots" in body ? cleanSlots(body.slots) : slotSettings(current.slots);
    const showBusy = "showBusy" in body ? body.showBusy === true : current.show_busy;
    const collapsed = "collapsed" in body ? body.collapsed === true : current.collapsed;
    await db().query(
      "UPDATE meal_settings SET slots = $2::jsonb, show_busy = $3, collapsed = $4, updated_at = NOW() WHERE user_id = $1",
      [req.user.id, JSON.stringify(slots), showBusy, collapsed]
    );
    // New default times or lengths: upcoming meals' events move with them.
    if ("slots" in body && JSON.stringify(slots) !== JSON.stringify(slotSettings(current.slots))) {
      await db().query("UPDATE meals SET app_updated_at = NOW() WHERE user_id = $1 AND deleted_at IS NULL AND local_date >= $2", [req.user.id, req.today().date]);
      queueSync(req.user.id);
    }
    res.json({ slots, showBusy, collapsed });
  }));

  return router;
}

module.exports = { addMealRoutes, servingsFrom };
