// Meal plan (cooking.mealplan): meals, moves, ingredients to the grocery list without
// double-adding, and the two-way sync with a "Meals" calendar (a fake Calendar API here).
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../sections/cooking/routes");
const { createMealSync } = require("../core/meal-sync");
const { eventBody, fromEvent, mondayOf } = require("../core/meals");
const { localDateTimeToInstant, today } = require("../core/time");
const { createTestDatabase, createUser } = require("./helpers/pglite");

// Friday, Dec 18, 2026 in Toronto; the week starts Monday Dec 14.
const NOW = new Date("2026-12-18T17:00:00.000Z");
const ZONE = "America/Toronto";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeSite() {
  const added = [];
  const recipes = [
    { id: "tacos-1", title: "Fish tacos", tags: ["dinner"] },
    { id: "oats-2", title: "Overnight oats", tags: ["breakfast"] }
  ];
  const details = {
    "tacos-1": { servings: "4 tacos", ingredients: [{ name: "", items: ["1 lb white fish", "8 tortillas"] }] },
    "oats-2": { servings: "Serves 2", ingredients: [{ name: "", items: ["1 cup oats", "1 cup milk"] }] }
  };
  return {
    added,
    configured: true,
    recipeUrl: (id) => `https://kitchen.example/recipe.html?id=${encodeURIComponent(id)}`,
    async listRecipes() { return recipes; },
    async findRecipe(id) { return recipes.find((recipe) => recipe.id === id) || null; },
    async getRecipe(id) { return details[id] || null; },
    async addRecipeToGrocery(body) { added.push(body); return { added: details[body.recipeId].ingredients[0].items.length }; },
    async listGrocery() { return []; }
  };
}

// The Calendar API, as googleapis calendar v3 is called: calendars.insert, events.list
// (syncToken, showDeleted, pages), events.insert / patch / delete. Every write is logged.
function fakeCalendar() {
  const calendars = new Map();
  const writes = [];
  let version = 0;
  let made = 0;
  let clock = Date.now();
  const stamp = () => new Date((clock = Math.max(clock + 1, Date.now()))).toISOString();
  const http = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });
  const expired = new Set();
  // Google answers with offsets, not the wall clock it was given.
  const instant = (time) => (time?.timeZone && !/[Zz]|[+-]\d\d:\d\d$/.test(time.dateTime)
    ? { dateTime: localDateTimeToInstant(time.timeZone, time.dateTime.slice(0, 16)).toISOString(), timeZone: time.timeZone }
    : time);
  function calendar(calendarId) {
    const found = calendars.get(calendarId);
    if (!found) throw http(404);
    return found;
  }
  function save(calendarId, event) {
    version += 1;
    calendar(calendarId).events.set(event.id, { ...event, version, etag: `"${version}"`, updated: stamp() });
    return calendar(calendarId).events.get(event.id);
  }
  const api = {
    calendars: {
      async insert({ requestBody }) {
        made += 1;
        const id = `meals-${made}@group.calendar.google.com`;
        calendars.set(id, { summary: requestBody.summary, events: new Map() });
        writes.push(["calendars.insert", id]);
        return { data: { id, summary: requestBody.summary } };
      }
    },
    events: {
      async list({ calendarId, syncToken, pageToken, maxResults }) {
        if (syncToken && expired.has(syncToken)) throw http(410);
        const since = syncToken ? Number(syncToken.slice(3)) : 0;
        const all = [...calendar(calendarId).events.values()]
          .filter((event) => event.version > since && (syncToken || event.status !== "cancelled"))
          .sort((a, b) => a.version - b.version);
        const offset = Number(pageToken || 0);
        const page = all.slice(offset, offset + Math.min(maxResults, 2)); // small pages: paging is exercised
        const next = offset + page.length < all.length ? String(offset + page.length) : undefined;
        return { data: { items: page.map(({ version: _v, ...event }) => event), nextPageToken: next, ...(next ? {} : { nextSyncToken: `tok${version}` }) } };
      },
      async insert({ calendarId, requestBody }) {
        writes.push(["events.insert", calendarId]);
        const event = save(calendarId, { ...requestBody, id: `ev${version + 1}`, status: "confirmed", start: instant(requestBody.start), end: instant(requestBody.end) });
        return { data: { id: event.id, etag: event.etag, updated: event.updated } };
      },
      async patch({ calendarId, eventId, requestBody }) {
        writes.push(["events.patch", calendarId]);
        const old = calendar(calendarId).events.get(eventId);
        if (!old || old.status === "cancelled") throw http(404);
        const event = save(calendarId, { ...old, ...requestBody, start: instant(requestBody.start || old.start), end: instant(requestBody.end || old.end) });
        return { data: { id: event.id, etag: event.etag, updated: event.updated } };
      },
      async delete({ calendarId, eventId }) {
        writes.push(["events.delete", calendarId]);
        const old = calendar(calendarId).events.get(eventId);
        if (!old || old.status === "cancelled") throw http(410);
        save(calendarId, { id: eventId, status: "cancelled" });
      }
    }
  };
  return {
    api,
    calendars,
    writes,
    // Edits made "in Google" by the person (not through the app).
    google: {
      events: (calendarId) => [...calendar(calendarId).events.values()].filter((event) => event.status !== "cancelled"),
      edit: (calendarId, eventId, changes) => save(calendarId, { ...calendar(calendarId).events.get(eventId), ...changes }),
      remove: (calendarId, eventId) => save(calendarId, { id: eventId, status: "cancelled" }),
      add: (calendarId, event) => save(calendarId, { id: `typed${version + 1}`, status: "confirmed", ...event }),
      expireTokens: () => { for (let v = 0; v <= version; v += 1) expired.add(`tok${v}`); },
      // Google forgets cancelled entries after a while.
      forgetDeleted: (calendarId) => {
        for (const [id, event] of calendar(calendarId).events) if (event.status === "cancelled") calendar(calendarId).events.delete(id);
      }
    }
  };
}

async function setup(t, { canWriteMeals = true, board = true } = {}) {
  const database = await createTestDatabase();
  t.after(() => database.close());
  const user = await createUser(database, { timeZone: ZONE });
  const other = await createUser(database, { username: "someone", timeZone: ZONE });
  const site = fakeSite();
  const fake = fakeCalendar();
  const google = { canWriteMeals };
  const googleCalendar = {
    async getStatus() { return { configured: true, connected: true, canWriteMeals: google.canWriteMeals }; },
    async listEvents() { return []; }
  };
  const mealSync = createMealSync({
    database,
    googleCalendar,
    calendarApiFor: async () => fake.api,
    recipeUrlFor: async () => (id) => site.recipeUrl(id)
  });
  const app = express();
  app.use(express.json());
  let current = user;
  app.use((req, _res, next) => {
    req.user = { id: current.id, time_zone: ZONE };
    req.today = () => today(ZONE, NOW);
    req.features = async () => ({ on: new Set(["cooking", "cooking.mealplan", "cooking.grocery", ...(board ? ["cooking.board"] : [])]) });
    next();
  });
  app.use("/api/cooking", createRouter({ database, recipeSite: site, googleCalendar, mealSync, autoSyncMeals: false, logger: { warn() {}, error() {} } }));
  app.use((error, _req, res, _next) => { if (!error.status && process.env.DEBUG_TESTS) console.error(error); res.status(error.status || 500).json({ error: error.status < 500 ? error.message : "Something went wrong." }); });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/cooking`;
  async function call(method, path, body) {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  }
  const as = (who) => { current = who === "other" ? other : user; };
  const calendarId = async () => (await database.query("SELECT google_calendar_id FROM meal_settings WHERE user_id = $1", [user.id])).rows[0]?.google_calendar_id;
  const meals = async () => (await call("GET", "/meals?week=2026-12-14")).body.days.flatMap((day) => day.meals);
  return { database, user, site, fake, google, call, as, calendarId, meals, mealSync };
}

const addText = (call, date, slot, title, extra = {}) => call("POST", "/meals", { date, slot, kind: "text", title, ...extra });

test("weeks run Monday to Sunday, and events carry the meal's ID and wall-clock time", () => {
  assert.equal(mondayOf("2026-12-18"), "2026-12-14");
  assert.equal(mondayOf("2026-12-14"), "2026-12-14");
  assert.equal(mondayOf("2026-12-20"), "2026-12-14");
  const body = eventBody({ id: 7, local_date: "2026-12-18", slot: "dinner", title: "Tacos", servings: "4", note: "Use the good salsa", time_override: null },
    { slots: {}, timeZone: ZONE, recipeUrl: "https://kitchen.example/r" });
  assert.equal(body.summary, "Dinner: Tacos");
  assert.deepEqual(body.start, { dateTime: "2026-12-18T18:30:00", timeZone: ZONE });
  assert.deepEqual(body.end, { dateTime: "2026-12-18T19:30:00", timeZone: ZONE });
  assert.equal(body.extendedProperties.private.hubMealId, "7");
  assert.match(body.description, /4 servings\nUse the good salsa\nRecipe: https:\/\/kitchen\.example\/r/);
  // An event typed in Google: slot by prefix, else the nearest slot time.
  const typed = fromEvent({ summary: "Pho with Sam", start: { dateTime: "2026-12-19T12:00:00-05:00" } }, { slots: {}, timeZone: ZONE });
  assert.deepEqual(typed, { date: "2026-12-19", slot: "lunch", timeOverride: "12:00", title: "Pho with Sam", note: "" });
  assert.equal(fromEvent({ summary: "Snack: Apple", start: { dateTime: "2026-12-19T15:30:00-05:00" } }, { slots: {}, timeZone: ZONE }).slot, "snack");
  assert.equal(fromEvent({ summary: "Brunch", start: { date: "2026-12-19" } }, { slots: {}, timeZone: ZONE }).skip, "all_day");
  assert.equal(fromEvent({ summary: "Taco Tuesday", recurrence: ["RRULE:FREQ=WEEKLY"], start: { dateTime: "2026-12-19T18:00:00-05:00" } }, { slots: {}, timeZone: ZONE }).skip, "recurring");
});

test("meals are added as a recipe, a board card or text; edited and deleted; and kept to their owner", async (t) => {
  const { call, database, user, as } = await setup(t);
  const week = await call("GET", "/meals");
  assert.equal(week.status, 200);
  assert.equal(week.body.week, "2026-12-14");
  assert.equal(week.body.today, "2026-12-18");
  assert.equal(week.body.days.length, 7);
  assert.equal(week.body.days[0].date, "2026-12-14");
  assert.equal(week.body.thisWeekCount, 0);

  const recipe = await call("POST", "/meals", { date: "2026-12-18", slot: "dinner", kind: "recipe", recipeId: "tacos-1" });
  assert.equal(recipe.status, 201, JSON.stringify(recipe.body));
  assert.equal(recipe.body.meal.title, "Fish tacos");
  assert.equal(recipe.body.meal.servings, 4, "servings default to the number in the recipe's servings");
  assert.equal(recipe.body.meal.time, "18:30");
  assert.equal(recipe.body.meal.recipeUrl, "https://kitchen.example/recipe.html?id=tacos-1");
  assert.equal((await call("POST", "/meals", { date: "2026-12-18", slot: "dinner", kind: "recipe", recipeId: "nope" })).status, 404);

  const { rows: [card] } = await database.query(
    "INSERT INTO recipe_cards (user_id, board_column, position, title, recipe_id) VALUES ($1, 'want', 0, 'Try ramen', NULL) RETURNING id::text AS id", [user.id]);
  const fromCard = await call("POST", "/meals", { date: "2026-12-19", slot: "lunch", kind: "card", cardId: card.id });
  assert.equal(fromCard.status, 201);
  assert.equal(fromCard.body.meal.title, "Try ramen");
  assert.deepEqual((await call("GET", "/meals/cards")).body.cards.map((c) => c.title), ["Try ramen"]);

  const text = await addText(call, "2026-12-19", "breakfast", "  Leftovers  ", { servings: 2, note: "Reheat" });
  assert.equal(text.body.meal.title, "Leftovers");
  assert.equal((await addText(call, "2026-12-19", "brunch", "x")).status, 400);
  assert.equal((await addText(call, "2026-02-30", "lunch", "x")).status, 400);
  assert.equal((await addText(call, "2026-12-19", "lunch", "   ")).status, 400);

  const edited = await call("PATCH", `/meals/${text.body.meal.id}`, { servings: 3, time: "09:15", note: "" });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.meal.servings, 3);
  assert.equal(edited.body.meal.time, "09:15");
  assert.equal((await call("PATCH", `/meals/${text.body.meal.id}`, { time: "25:00" })).status, 400);

  const searched = await call("GET", "/meals/recipes?q=oat");
  assert.deepEqual(searched.body.recipes.map((r) => r.id), ["oats-2"]);

  const now = await call("GET", "/meals?week=2026-12-16");
  assert.equal(now.body.week, "2026-12-14");
  assert.equal(now.body.thisWeekCount, 3);
  assert.deepEqual(now.body.days[5].meals.map((m) => [m.slot, m.title]), [["breakfast", "Leftovers"], ["lunch", "Try ramen"]]);

  // Someone else sees none of it and can't change it.
  as("other");
  assert.equal((await call("GET", "/meals?week=2026-12-14")).body.thisWeekCount, 0);
  assert.equal((await call("PATCH", `/meals/${text.body.meal.id}`, { title: "Mine now" })).status, 404);
  assert.equal((await call("POST", `/meals/${text.body.meal.id}/move`, { date: "2026-12-20", slot: "lunch" })).status, 404);
  assert.equal((await call("DELETE", `/meals/${text.body.meal.id}`)).status, 404);
  assert.equal((await call("POST", "/meals", { date: "2026-12-19", slot: "lunch", kind: "card", cardId: card.id })).status, 404);
  assert.deepEqual((await call("GET", "/meals/cards")).body.cards, []);
  as("me");

  assert.equal((await call("DELETE", `/meals/${text.body.meal.id}`)).status, 204);
  assert.equal((await call("GET", "/meals")).body.thisWeekCount, 2);
  // Never synced, so nothing waits for Google: the row is gone.
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM meals WHERE id = $1", [text.body.meal.id])).rows[0].n, 0);
});

test("board cards need the recipe board", async (t) => {
  const { call } = await setup(t, { board: false });
  assert.equal((await call("GET", "/meals")).body.boardOn, false);
  assert.equal((await call("POST", "/meals", { date: "2026-12-19", slot: "lunch", kind: "card", cardId: "1" })).status, 404);
  assert.deepEqual((await call("GET", "/meals/cards")).body.cards, []);
});

test("meals move between days and slots, in order; a new slot drops a custom time", async (t) => {
  const { call, meals } = await setup(t);
  const a = (await addText(call, "2026-12-18", "dinner", "A")).body.meal;
  const b = (await addText(call, "2026-12-18", "dinner", "B")).body.meal;
  const c = (await addText(call, "2026-12-19", "lunch", "C")).body.meal;
  await call("PATCH", `/meals/${c.id}`, { time: "11:45" });

  assert.equal((await call("POST", `/meals/${b.id}/move`, { date: "2026-12-18", slot: "dinner", index: 0 })).status, 200);
  let all = await meals();
  assert.deepEqual(all.filter((m) => m.date === "2026-12-18").map((m) => m.title), ["B", "A"]);

  assert.equal((await call("POST", `/meals/${c.id}/move`, { date: "2026-12-18", slot: "dinner", index: 1 })).status, 200);
  all = await meals();
  assert.deepEqual(all.filter((m) => m.date === "2026-12-18").map((m) => m.title), ["B", "C", "A"]);
  const moved = all.find((m) => m.id === c.id);
  assert.equal(moved.timeOverride, null);
  assert.equal(moved.time, "18:30");

  // Same slot, another day: the custom time stays.
  await call("PATCH", `/meals/${a.id}`, { time: "19:00" });
  await call("POST", `/meals/${a.id}/move`, { date: "2026-12-20", slot: "dinner" });
  assert.equal((await meals()).find((m) => m.id === a.id).time, "19:00");
  assert.equal((await call("POST", `/meals/${a.id}/move`, { date: "nope", slot: "dinner" })).status, 400);
});

test("a week's ingredients go to the grocery list once, unless added again on purpose", async (t) => {
  const { call, site } = await setup(t);
  const tacos = (await call("POST", "/meals", { date: "2026-12-18", slot: "dinner", kind: "recipe", recipeId: "tacos-1" })).body.meal;
  const oats = (await call("POST", "/meals", { date: "2026-12-19", slot: "breakfast", kind: "recipe", recipeId: "oats-2", servings: 1 })).body.meal;
  await addText(call, "2026-12-20", "dinner", "Eat out");
  await call("POST", "/meals", { date: "2026-12-22", slot: "dinner", kind: "recipe", recipeId: "tacos-1" }); // next week

  const preview = await call("GET", "/meals/groceries?week=2026-12-14");
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.items.map((i) => [i.title, i.servings, i.state]), [["Fish tacos", 4, "new"], ["Overnight oats", 1, "new"]]);
  assert.deepEqual(preview.body.items[0].ingredients, ["1 lb white fish", "8 tortillas"]);
  assert.deepEqual(preview.body.skipped.map((i) => i.title), ["Eat out"]);
  assert.equal(site.added.length, 0, "the preview adds nothing");

  const first = await call("POST", "/meals/groceries", { week: "2026-12-14", ids: [tacos.id, oats.id] });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.added.map((a) => [a.title, a.items]), [["Fish tacos", 2], ["Overnight oats", 2]]);
  assert.deepEqual(site.added, [{ recipeId: "tacos-1", servings: 4 }, { recipeId: "oats-2", servings: 1 }]);

  // Again: nothing is added twice.
  const second = await call("POST", "/meals/groceries", { week: "2026-12-14", ids: [tacos.id, oats.id] });
  assert.deepEqual(second.body.added, []);
  assert.deepEqual(second.body.skipped.map((s) => s.reason), ["already_added", "already_added"]);
  assert.equal(site.added.length, 2);

  // Servings changed since: the preview says so; adding again is a choice.
  await call("PATCH", `/meals/${oats.id}`, { servings: 2 });
  const after = await call("GET", "/meals/groceries?week=2026-12-14");
  assert.deepEqual(after.body.items.map((i) => i.state), ["added", "servings_changed"]);
  assert.equal(after.body.items[1].addedServings, 1);
  const again = await call("POST", "/meals/groceries", { week: "2026-12-14", ids: [oats.id], again: [oats.id] });
  assert.deepEqual(again.body.added.map((a) => a.title), ["Overnight oats"]);
  assert.deepEqual(site.added.at(-1), { recipeId: "oats-2", servings: 2 });
  assert.equal((await call("GET", "/meals/groceries?week=2026-12-14")).body.items[1].state, "added");
});

test("syncing makes one Meals calendar and only ever writes to it; edits and deletes follow", async (t) => {
  const { call, fake, calendarId, database } = await setup(t);
  const dinner = (await call("POST", "/meals", { date: "2026-12-18", slot: "dinner", kind: "recipe", recipeId: "tacos-1" })).body.meal;
  const lunch = (await addText(call, "2026-12-19", "lunch", "Soup")).body.meal;

  const synced = await call("POST", "/meals/sync");
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.deepEqual(synced.body.result.pushed, { created: 2, changed: 0, deleted: 0 });
  assert.equal(synced.body.google.error, null);
  const id = await calendarId();
  assert.ok(id);
  assert.equal(fake.calendars.get(id).summary, "Meals");
  const events = fake.google.events(id);
  assert.deepEqual(events.map((e) => e.summary).sort(), ["Dinner: Fish tacos", "Lunch: Soup"]);
  const tacoEvent = events.find((e) => e.summary === "Dinner: Fish tacos");
  assert.equal(tacoEvent.extendedProperties.private.hubMealId, dinner.id);
  assert.equal(new Date(tacoEvent.start.dateTime).toISOString(), "2026-12-18T23:30:00.000Z");
  assert.match(tacoEvent.description, /Recipe: https:\/\/kitchen\.example\/recipe\.html\?id=tacos-1/);
  assert.equal((await call("GET", "/meals?week=2026-12-14")).body.days[4].meals[0].synced, true);

  // A second sync with nothing changed writes nothing.
  const before = fake.writes.length;
  const quiet = await call("POST", "/meals/sync");
  assert.deepEqual(quiet.body.result.pushed, { created: 0, changed: 0, deleted: 0 });
  assert.deepEqual(quiet.body.result.pulled, { added: 0, updated: 0, removed: 0, skipped: 0 });
  assert.equal(fake.writes.length, before);

  await call("PATCH", `/meals/${lunch.id}`, { title: "Lentil soup", time: "13:00" });
  await call("DELETE", `/meals/${dinner.id}`);
  // Deleted in the app but already in Google: hidden now, removed once the event is deleted.
  assert.equal((await call("GET", "/meals?week=2026-12-14")).body.thisWeekCount, 1);
  const pushed = await call("POST", "/meals/sync");
  assert.deepEqual(pushed.body.result.pushed, { created: 0, changed: 1, deleted: 1 });
  assert.deepEqual(fake.google.events(id).map((e) => e.summary), ["Lunch: Lentil soup"]);
  assert.equal(new Date(fake.google.events(id)[0].start.dateTime).toISOString(), "2026-12-19T18:00:00.000Z");
  assert.equal((await database.query("SELECT COUNT(*)::int AS n FROM meals")).rows[0].n, 1);

  // New slot times move upcoming meals' events.
  const settings = await call("PUT", "/meal-settings", { slots: { lunch: { on: true, time: "12:00", minutes: 30 } } });
  assert.equal(settings.status, 200);
  await call("PATCH", `/meals/${lunch.id}`, { time: null });
  await call("POST", "/meals/sync");
  const moved = fake.google.events(id)[0];
  assert.equal(new Date(moved.start.dateTime).toISOString(), "2026-12-19T17:00:00.000Z");
  assert.equal(new Date(moved.end.dateTime).toISOString(), "2026-12-19T17:30:00.000Z");
  assert.equal((await call("PUT", "/meal-settings", { slots: { breakfast: { on: false }, lunch: { on: false }, dinner: { on: false }, snack: { on: false } } })).status, 400);

  // Only the Meals calendar was ever written (plus making it once).
  assert.deepEqual([...new Set(fake.writes.map(([, calendar]) => calendar))], [id]);
  assert.equal(fake.writes.filter(([kind]) => kind === "calendars.insert").length, 1);
});

test("changes made in Google come back: moved, renamed, deleted and new events", async (t) => {
  const { call, fake, calendarId, meals } = await setup(t);
  const a = (await addText(call, "2026-12-18", "dinner", "Pasta")).body.meal;
  const b = (await addText(call, "2026-12-19", "dinner", "Curry")).body.meal;
  await call("POST", "/meals/sync");
  const id = await calendarId();
  const eventOf = (title) => fake.google.events(id).find((e) => e.summary.endsWith(title));

  // Moved to lunch the next day and renamed, in Google.
  fake.google.edit(id, eventOf("Pasta").id, {
    summary: "Lunch: Pasta salad",
    start: { dateTime: "2026-12-19T12:30:00-05:00" },
    end: { dateTime: "2026-12-19T13:15:00-05:00" }
  });
  fake.google.remove(id, eventOf("Curry").id);
  fake.google.add(id, { summary: "Tacos with Sam", start: { dateTime: "2026-12-20T19:00:00-05:00" }, end: { dateTime: "2026-12-20T20:00:00-05:00" } });
  fake.google.add(id, { summary: "Meal prep", start: { date: "2026-12-20" }, end: { date: "2026-12-21" } });

  const pulled = await call("POST", "/meals/sync");
  assert.equal(pulled.status, 200);
  assert.deepEqual(pulled.body.result.pulled, { added: 1, updated: 1, removed: 1, skipped: 1 });
  const all = await meals();
  const pasta = all.find((m) => m.id === a.id);
  assert.equal(pasta.title, "Pasta salad");
  assert.equal(pasta.date, "2026-12-19");
  assert.equal(pasta.slot, "lunch");
  assert.equal(pasta.timeOverride, null, "12:30 is lunch's own time");
  assert.equal(pasta.fromGoogle, true, "the planner shows it was updated from Google");
  assert.equal(all.some((m) => m.id === b.id), false);
  const typed = all.find((m) => m.title === "Tacos with Sam");
  assert.deepEqual([typed.kind, typed.date, typed.slot, typed.timeOverride, typed.fromGoogle], ["text", "2026-12-20", "dinner", "19:00", true]);
  assert.equal(all.length, 2);
  // Pulling doesn't write back what it just read.
  const writes = fake.writes.length;
  const next = await call("POST", "/meals/sync");
  assert.deepEqual(next.body.result.pushed, { created: 0, changed: 0, deleted: 0 });
  assert.equal(fake.writes.length, writes);

  // Editing it in the app clears "updated from Google".
  await call("PATCH", `/meals/${a.id}`, { servings: 2 });
  assert.equal((await meals()).find((m) => m.id === a.id).fromGoogle, false);
});

test("when both sides changed a meal, the more recent edit wins", async (t) => {
  const { call, fake, calendarId, meals } = await setup(t);
  const a = (await addText(call, "2026-12-18", "dinner", "Pasta")).body.meal;
  const b = (await addText(call, "2026-12-19", "dinner", "Curry")).body.meal;
  await call("POST", "/meals/sync");
  const id = await calendarId();
  const eventOf = (mealId) => fake.google.events(id).find((e) => e.extendedProperties?.private?.hubMealId === mealId);

  // a: Google first, then the app (the app is newer). b: the app first, then Google.
  fake.google.edit(id, eventOf(a.id).id, { summary: "Dinner: Pasta (Google)" });
  await sleep(15);
  await call("PATCH", `/meals/${a.id}`, { title: "Pasta (app)" });
  await call("PATCH", `/meals/${b.id}`, { title: "Curry (app)" });
  await sleep(15);
  fake.google.edit(id, eventOf(b.id).id, { summary: "Dinner: Curry (Google)" });

  await call("POST", "/meals/sync");
  const all = await meals();
  assert.equal(all.find((m) => m.id === a.id).title, "Pasta (app)");
  assert.equal(all.find((m) => m.id === b.id).title, "Curry (Google)");
  assert.equal(all.find((m) => m.id === b.id).fromGoogle, true);
  assert.equal(eventOf(a.id).summary, "Dinner: Pasta (app)");
  assert.equal(eventOf(b.id).summary, "Dinner: Curry (Google)");

  // Deleted in Google, edited in the app afterwards: the meal stays and goes back to Google.
  fake.google.remove(id, eventOf(a.id).id);
  await sleep(15);
  await call("PATCH", `/meals/${a.id}`, { note: "keep this" });
  const kept = await call("POST", "/meals/sync");
  assert.equal(kept.body.result.pushed.created, 1);
  assert.equal((await meals()).find((m) => m.id === a.id).title, "Pasta (app)");
  assert.equal(eventOf(a.id).summary, "Dinner: Pasta (app)");
});

test("an expired sync token means a full resync, matched by event and meal ID", async (t) => {
  const { call, fake, calendarId, meals, database } = await setup(t);
  const a = (await addText(call, "2026-12-18", "dinner", "Pasta")).body.meal;
  const b = (await addText(call, "2026-12-19", "dinner", "Curry")).body.meal;
  const c = (await addText(call, "2026-12-20", "dinner", "Stew")).body.meal;
  await call("POST", "/meals/sync");
  const id = await calendarId();
  const eventOf = (mealId) => fake.google.events(id).find((e) => e.extendedProperties?.private?.hubMealId === mealId);
  const tokenBefore = (await database.query("SELECT sync_token FROM meal_settings")).rows[0].sync_token;
  assert.ok(tokenBefore);

  fake.google.edit(id, eventOf(a.id).id, { summary: "Dinner: Pasta bake" });
  fake.google.remove(id, eventOf(b.id).id);
  fake.google.forgetDeleted(id); // too long ago for a "cancelled" entry
  fake.google.expireTokens();

  const resynced = await call("POST", "/meals/sync");
  assert.equal(resynced.status, 200, JSON.stringify(resynced.body));
  const all = await meals();
  assert.deepEqual(all.map((m) => m.title).sort(), ["Pasta bake", "Stew"]);
  assert.ok(all.find((m) => m.id === c.id));
  const tokenAfter = (await database.query("SELECT sync_token FROM meal_settings")).rows[0].sync_token;
  assert.ok(tokenAfter && tokenAfter !== tokenBefore, "a new token is kept");
  assert.equal(fake.google.events(id).length, 2, "nothing was duplicated");
});

test("without Google's Meals permission the planner asks to reconnect; a removed calendar can be made again", async (t) => {
  const { call, fake, google, calendarId } = await setup(t, { canWriteMeals: false });
  await addText(call, "2026-12-18", "dinner", "Pasta");
  const blocked = await call("POST", "/meals/sync");
  assert.equal(blocked.status, 200);
  assert.equal(blocked.body.result.skipped, "needs_scope");
  assert.equal(blocked.body.google.error, "needs_scope");
  assert.match(blocked.body.google.message, /Reconnect Google/);
  assert.equal(fake.writes.length, 0);

  google.canWriteMeals = true;
  await call("POST", "/meals/sync");
  const first = await calendarId();
  // The person deletes the Meals calendar in Google.
  fake.calendars.delete(first);
  await addText(call, "2026-12-19", "dinner", "Curry");
  const gone = await call("POST", "/meals/sync");
  assert.equal(gone.status, 409);
  assert.equal(gone.body.google.error, "calendar_gone");
  assert.equal((await call("GET", "/meals")).body.google.error, "calendar_gone");

  assert.equal((await call("POST", "/meals/google/recreate")).status, 204);
  const again = await call("POST", "/meals/sync");
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.result.pushed.created, 2);
  const second = await calendarId();
  assert.notEqual(second, first);
  assert.equal(fake.google.events(second).length, 2);
});
