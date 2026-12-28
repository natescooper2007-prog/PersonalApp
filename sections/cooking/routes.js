// API routes for Cooking, mounted at /api/cooking behind login.
// The grocery list lives on the recipe website (its only copy); this router
// reads and edits it through the site's API and sorts it for display. Category
// corrections and the recipe idea board are stored here.
const express = require("express");
const { createMealSync } = require("../../core/meal-sync");
const { addMealRoutes } = require("./meals-routes");
const { RecipeSiteError, createRecipeSiteClient } = require("../../core/recipe-site");
const { createConnections } = require("../../core/connections");
const { useClaude } = require("../../core/claude-usage");
const { createGroceryCategorizer } = require("../../core/grocery-categorize");
const { withTransaction } = require("../../core/courses");
const { clearCheckedBeforeToday } = require("../../core/grocery-clear");
const {
  CATEGORIES,
  CATEGORY_IDS,
  categorize,
  isPizza,
  nameKey,
  parseLine,
  sortItems
} = require("../../core/grocery-sort");

const COLUMNS = ["want", "have", "site"];
const MAX_LINES = 50;
const MAX_CARDS = 500;
const MAX_SOMETIMES = 300;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function requireDatabase(database) {
  if (!database) throw httpError(503, "Database is unavailable.");
  return database;
}

function optionalText(value, label, maxLength) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw httpError(400, `${label} must be text.`);
  const text = value.trim();
  if (text.length > maxLength) throw httpError(400, `${label} must be ${maxLength} characters or fewer.`);
  return text;
}

function linkInput(value) {
  const text = optionalText(value, "Link", 500);
  if (!text) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw httpError(400, "Link must be a full web address starting with https://.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw httpError(400, "Link must start with https:// or http://.");
  }
  return url.href.slice(0, 500);
}

function idParam(value) {
  return /^[1-9]\d{0,15}$/.test(String(value)) ? String(value) : null;
}

// Recipe site failures carry a message that is safe to show (never the key).
function sendError(error, res, next) {
  if (error instanceof RecipeSiteError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  return next(error);
}

function recipeTitles(sources) {
  if (!Array.isArray(sources)) return [];
  return [...new Set(sources
    .filter((source) => source && source.type === "recipe" && typeof source.title === "string")
    .map((source) => source.title.slice(0, 200)))];
}

async function loadMemory(db, userId) {
  const result = await db.query(
    `SELECT name_key, category, source FROM grocery_category_overrides WHERE user_id = $1`,
    [userId]
  );
  return new Map(result.rows.map((row) => [row.name_key, { category: row.category, source: row.source }]));
}

async function remember(db, userId, key, category, source) {
  await db.query(
    `INSERT INTO grocery_category_overrides (user_id, name_key, category, source)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, name_key) DO UPDATE
       SET category = EXCLUDED.category, source = EXCLUDED.source, updated_at = NOW()
       WHERE EXCLUDED.source = 'user' OR grocery_category_overrides.source <> 'user'`,
    [userId, key, category, source]
  );
}

function cardJson(row, recipeSite) {
  return {
    id: String(row.id),
    column: row.board_column,
    position: row.position,
    title: row.title,
    link: row.link,
    note: row.note,
    recipeId: row.recipe_id,
    recipeUrl: row.recipe_id ? recipeSite.recipeUrl(row.recipe_id) : null
  };
}

// For the Meals sync's event descriptions: the person's recipe page links.
function recipeUrlResolver(connections) {
  if (!connections) return async () => () => null;
  const site = connections.perUser("recipe_site", (connection) => createRecipeSiteClient({ baseUrl: connection.config.url, apiKey: connection.secret }));
  return async (userId) => {
    const client = await site(userId).catch(() => null);
    return (id) => client?.recipeUrl(id) || null;
  };
}

// recipeSite (tests): one client for everyone instead of each person's saved site and key.
function createRouter({
  database,
  recipeSite = null,
  connections = database ? createConnections({ database }) : null,
  categorizeNames = createGroceryCategorizer(),
  logger = console,
  // Meal plan: Google Calendar and the Meals sync (tests pass fakes; autoSync off in tests).
  googleCalendar = null,
  mealSync = database && googleCalendar ? createMealSync({ database, googleCalendar, recipeUrlFor: recipeUrlResolver(connections) }) : null,
  autoSyncMeals = true
} = {}) {
  const router = express.Router();
  const unconfigured = createRecipeSiteClient({});
  const savedSite = connections
    ? connections.perUser("recipe_site", (connection) => createRecipeSiteClient({ baseUrl: connection.config.url, apiKey: connection.secret }))
    : async () => null;

  // Each request uses the person's own recipe site (Settings → Connections).
  router.use(async (req, _res, next) => {
    try {
      req.recipeSite = recipeSite || await savedSite(req.user.id) || unconfigured;
      next();
    } catch (error) {
      next(error);
    }
  });

  // The whole list, sorted into the eleven categories. Names neither the keyword
  // map nor memory knows go to Claude in one batch and are remembered.
  async function sortedList(db, req) {
    const userId = req.user.id;
    let items = await req.recipeSite.listGrocery();
    let sortWarning = null;
    // Items checked before today (in your time zone) are cleared at the end of the day.
    try {
      const removed = await clearCheckedBeforeToday({ recipeSite: req.recipeSite, dayStart: req.today().start, items });
      if (removed) items = await req.recipeSite.listGrocery();
    } catch (error) {
      if (error instanceof RecipeSiteError && error.code !== "rejected") throw error;
      logger.warn?.(`Grocery end-of-day clear: ${error.message}`);
    }
    const memory = await loadMemory(db, userId);

    const unknown = new Map();
    for (const item of items) {
      if (!categorize(item, memory).known) unknown.set(nameKey(item.name), item.name);
    }
    unknown.delete("");
    if (unknown.size && categorizeNames) {
      try {
        await useClaude(db, userId, "grocery");
        const decided = await categorizeNames([...unknown.values()]);
        for (const [name, category] of decided) {
          const key = nameKey(name);
          // Only real pizzas go in Frozen pizza, whatever Claude says.
          const safe = category === "frozen_pizza" && !isPizza(name) ? "frozen" : category;
          await remember(db, userId, key, safe, "claude");
          if (!memory.has(key)) memory.set(key, { category: safe, source: "claude" });
        }
      } catch (error) {
        logger.warn?.(`Grocery sorting: ${error.message}`);
        sortWarning = "Claude could not sort some new items, so they were placed by the website's section for now.";
      }
    }

    const shaped = items.map((item) => {
      const decision = categorize(item, memory);
      return {
        id: String(item.id),
        name: item.name,
        key: nameKey(item.name),
        amount: item.amount || null,
        checked: Boolean(item.checked),
        inPantry: Boolean(item.inPantry),
        recipes: recipeTitles(item.sources),
        hubCategory: decision.category,
        locked: decision.locked
      };
    });
    const sorted = sortItems(shaped);
    return {
      categories: CATEGORIES.map((category) => ({
        id: category.id,
        label: category.label,
        items: sorted
          .filter((item) => item.hubCategory === category.id)
          .map(({ hubCategory, ...item }) => ({ ...item, category: hubCategory }))
      })).filter((category) => category.items.length),
      allCategories: CATEGORIES,
      total: items.length,
      checkedCount: items.filter((item) => item.checked).length,
      sortWarning
    };
  }

  router.get("/grocery", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      res.set("Cache-Control", "no-store");
      res.json(await sortedList(db, req));
    } catch (error) {
      sendError(error, res, next);
    }
  });

  // Paste or type items, one per line: "2 onions", "500 g ground beef", "milk".
  router.post("/grocery/items", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      if (typeof req.body?.text !== "string") throw httpError(400, "Type at least one item.");
      const lines = req.body.text.split(/\r?\n/).map(parseLine).filter(Boolean);
      if (!lines.length) throw httpError(400, "Type at least one item.");
      if (lines.length > MAX_LINES) throw httpError(400, `Add up to ${MAX_LINES} items at a time.`);
      let added = 0;
      let merged = 0;
      for (const line of lines) {
        const result = await req.recipeSite.addGroceryItem(line);
        if (result?.merged) merged += 1; else added += 1;
      }
      res.status(201).json({ added, merged, ...(await sortedList(db, req)) });
    } catch (error) {
      sendError(error, res, next);
    }
  });

  // Edit the text of a line ("3 onions") and/or tick it.
  router.patch("/grocery/items/:id", async (req, res, next) => {
    try {
      const id = idParam(req.params.id);
      if (!id) throw httpError(400, "Item ID is invalid.");
      const changes = {};
      if (req.body?.text !== undefined) {
        const parsed = typeof req.body.text === "string" ? parseLine(req.body.text) : null;
        if (!parsed) throw httpError(400, "Item text is required.");
        Object.assign(changes, parsed);
      }
      if (req.body?.checked !== undefined) {
        if (typeof req.body.checked !== "boolean") throw httpError(400, "checked must be true or false.");
        changes.checked = req.body.checked;
      }
      if (!Object.keys(changes).length) throw httpError(400, "Nothing to change.");
      await req.recipeSite.updateGroceryItem(id, changes);
      if (changes.name !== undefined) {
        // A rename can change the category, so send the sorted list back.
        return res.json(await sortedList(requireDatabase(database), req));
      }
      res.json({ ok: true });
    } catch (error) {
      sendError(error, res, next);
    }
  });

  router.delete("/grocery/items/:id", async (req, res, next) => {
    try {
      const id = idParam(req.params.id);
      if (!id) throw httpError(400, "Item ID is invalid.");
      await req.recipeSite.deleteGroceryItem(id);
      res.status(204).end();
    } catch (error) {
      sendError(error, res, next);
    }
  });

  // The site's API has no clear-checked route, so checked items go one by one.
  router.post("/grocery/clear-checked", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const items = await req.recipeSite.listGrocery();
      let removed = 0;
      for (const item of items.filter((entry) => entry.checked)) {
        try {
          await req.recipeSite.deleteGroceryItem(item.id);
          removed += 1;
        } catch (error) {
          if (!(error instanceof RecipeSiteError && error.status === 404)) throw error;
        }
      }
      res.json({ removed, ...(await sortedList(db, req)) });
    } catch (error) {
      sendError(error, res, next);
    }
  });

  // Move an item to another category and remember it for next time.
  router.put("/grocery/category", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const name = optionalText(req.body?.name, "Item name", 120);
      const key = nameKey(name);
      if (!key) throw httpError(400, "Item name is required.");
      const category = req.body?.category;
      if (!CATEGORY_IDS.has(category)) throw httpError(400, "Choose a category from the list.");
      if (isPizza(name)) throw httpError(400, "Pizza always goes in Frozen pizza.");
      await remember(db, req.user.id, key, category, "user");
      res.json(await sortedList(db, req));
    } catch (error) {
      sendError(error, res, next);
    }
  });

  router.get("/recipes", async (req, res, next) => {
    try {
      const query = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase().slice(0, 100) : "";
      const recipes = await req.recipeSite.listRecipes();
      const matches = recipes
        .filter((recipe) => !query ||
          recipe.title.toLowerCase().includes(query) ||
          recipe.tags.some((tag) => tag.toLowerCase().includes(query)))
        .sort((left, right) => left.title.localeCompare(right.title))
        .slice(0, 30)
        .map((recipe) => ({ ...recipe, url: req.recipeSite.recipeUrl(recipe.id) }));
      res.json({ recipes: matches });
    } catch (error) {
      sendError(error, res, next);
    }
  });

  async function boardJson(db, req) {
    const result = await db.query(
      `SELECT id, board_column, position, title, link, note, recipe_id
       FROM recipe_cards WHERE user_id = $1
       ORDER BY board_column, position, id`,
      [req.user.id]
    );
    const columns = Object.fromEntries(COLUMNS.map((column) => [column, []]));
    for (const row of result.rows) columns[row.board_column].push(cardJson(row, req.recipeSite));
    return { columns };
  }

  router.get("/cards", async (req, res, next) => {
    try {
      res.json(await boardJson(requireDatabase(database), req));
    } catch (error) {
      next(error);
    }
  });

  // A card needs at least one of title, link, note or a recipe from the website.
  // New cards go to the top of their column.
  router.post("/cards", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const column = req.body?.column ?? "want";
      if (!COLUMNS.includes(column)) throw httpError(400, "Column is invalid.");
      let title = optionalText(req.body?.title, "Title", 200);
      const note = optionalText(req.body?.note, "Note", 1000);
      let link = linkInput(req.body?.link);
      let recipeId = null;
      if (req.body?.recipeId !== undefined && req.body.recipeId !== null) {
        if (typeof req.body.recipeId !== "string" || !req.body.recipeId || req.body.recipeId.length > 200) {
          throw httpError(400, "Recipe is invalid.");
        }
        const recipe = await req.recipeSite.findRecipe(req.body.recipeId);
        if (!recipe) throw httpError(404, "That recipe is not on your website anymore.");
        recipeId = recipe.id;
        title = title || recipe.title;
        link = null;
      }
      if (!title) {
        title = note ? note.split(/\r?\n/)[0].slice(0, 200).trim() : link ? new URL(link).hostname.replace(/^www\./, "") : "";
      }
      if (!title) throw httpError(400, "Add a title, link or note.");

      const card = await withTransaction(db, async (client) => {
        const count = await client.query(`SELECT COUNT(*)::int AS count FROM recipe_cards WHERE user_id = $1`, [req.user.id]);
        if (Number(count.rows[0].count) >= MAX_CARDS) throw httpError(400, `The board can hold up to ${MAX_CARDS} cards.`);
        await client.query(
          `UPDATE recipe_cards SET position = position + 1 WHERE user_id = $1 AND board_column = $2`,
          [req.user.id, column]
        );
        const inserted = await client.query(
          `INSERT INTO recipe_cards (user_id, board_column, position, title, link, note, recipe_id)
           VALUES ($1, $2, 0, $3, $4, $5, $6)
           RETURNING id, board_column, position, title, link, note, recipe_id`,
          [req.user.id, column, title, link, note, recipeId]
        );
        return inserted.rows[0];
      });
      res.status(201).json({ card: cardJson(card, req.recipeSite) });
    } catch (error) {
      sendError(error, res, next);
    }
  });

  router.patch("/cards/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = idParam(req.params.id);
      if (!id) throw httpError(400, "Card ID is invalid.");
      const existing = await db.query(
        `SELECT id, recipe_id FROM recipe_cards WHERE id = $1 AND user_id = $2`,
        [id, req.user.id]
      );
      if (!existing.rows.length) throw httpError(404, "Card not found.");
      const sets = [];
      const values = [id, req.user.id];
      if (req.body?.title !== undefined) {
        const title = optionalText(req.body.title, "Title", 200);
        if (!title) throw httpError(400, "Title is required.");
        values.push(title);
        sets.push(`title = $${values.length}`);
      }
      if (req.body?.note !== undefined) {
        values.push(optionalText(req.body.note, "Note", 1000));
        sets.push(`note = $${values.length}`);
      }
      if (req.body?.link !== undefined) {
        values.push(linkInput(req.body.link));
        sets.push(`link = $${values.length}`);
      }
      if (!sets.length) throw httpError(400, "Nothing to change.");
      const updated = await db.query(
        `UPDATE recipe_cards SET ${sets.join(", ")}, updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING id, board_column, position, title, link, note, recipe_id`,
        values
      );
      res.json({ card: cardJson(updated.rows[0], req.recipeSite) });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/cards/:id", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const id = idParam(req.params.id);
      if (!id) throw httpError(400, "Card ID is invalid.");
      const deleted = await db.query(
        `DELETE FROM recipe_cards WHERE id = $1 AND user_id = $2 RETURNING id`,
        [id, req.user.id]
      );
      if (!deleted.rows.length) throw httpError(404, "Card not found.");
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  // Saves the whole board after a drag: { columns: { want: [ids], have: [ids], site: [ids] } }.
  // Every card must appear exactly once, so a stale page cannot lose cards.
  router.put("/cards/order", async (req, res, next) => {
    try {
      const db = requireDatabase(database);
      const columns = req.body?.columns;
      if (!columns || typeof columns !== "object") throw httpError(400, "Columns are required.");
      const placement = [];
      for (const column of COLUMNS) {
        const ids = columns[column] ?? [];
        if (!Array.isArray(ids) || ids.length > MAX_CARDS) throw httpError(400, "Columns are invalid.");
        ids.forEach((value, position) => {
          const id = idParam(value);
          if (!id) throw httpError(400, "Card ID is invalid.");
          placement.push({ id, column, position });
        });
      }
      await withTransaction(db, async (client) => {
        const current = await client.query(
          `SELECT id FROM recipe_cards WHERE user_id = $1 FOR UPDATE`,
          [req.user.id]
        );
        const known = new Set(current.rows.map((row) => String(row.id)));
        const sent = new Set(placement.map((entry) => entry.id));
        if (sent.size !== placement.length || sent.size !== known.size || [...sent].some((id) => !known.has(id))) {
          throw httpError(409, "The board changed somewhere else. Reload and try again.");
        }
        for (const entry of placement) {
          await client.query(
            `UPDATE recipe_cards SET board_column = $3, position = $4, updated_at = NOW()
             WHERE id = $1 AND user_id = $2`,
            [entry.id, req.user.id, entry.column, entry.position]
          );
        }
      });
      res.json(await boardJson(db, req));
    } catch (error) {
      next(error);
    }
  });

  // ---- "Sometimes need" and "Costco": stored here only, kept until deleted ----
  // Both lists work the same way and share reminder_items (told apart by list).

  // Alphabetical while every position is NULL; your own order once you reorder.
  async function listItemsJson(db, userId, list) {
    const { rows } = await db.query(
      `SELECT id, name, name_key, position FROM reminder_items WHERE user_id = $1 AND list = $2
       ORDER BY position NULLS LAST, lower(name), id`,
      [userId, list]
    );
    return {
      items: rows.map((row) => ({ id: String(row.id), name: row.name, key: row.name_key })),
      customOrder: rows.some((row) => row.position !== null)
    };
  }

  function itemName(value) {
    const name = typeof value === "string" ? value.replace(/^[-*•\s]+/, "").replace(/\s+/g, " ").trim() : "";
    if (!name) throw httpError(400, "Name is required.");
    if (name.length > 120) throw httpError(400, "Names must be 120 characters or fewer.");
    if (!nameKey(name)) throw httpError(400, "Name needs at least one letter or number.");
    return name;
  }

  function keptList(path, list, label) {
    async function findItem(db, userId, rawId) {
      const id = idParam(rawId);
      if (!id) throw httpError(400, "Item ID is invalid.");
      const { rows } = await db.query(
        `SELECT id, name, name_key FROM reminder_items WHERE id = $1 AND user_id = $2 AND list = $3`,
        [id, userId, list]
      );
      if (!rows.length) throw httpError(404, `That item is no longer on your ${label}.`);
      return rows[0];
    }

    router.get(path, async (req, res, next) => {
      try {
        res.json(await listItemsJson(requireDatabase(database), req.user.id, list));
      } catch (error) {
        next(error);
      }
    });

    // One name per line; names already on the list are skipped.
    router.post(path, async (req, res, next) => {
      try {
        const db = requireDatabase(database);
        if (typeof req.body?.text !== "string") throw httpError(400, "Type at least one item.");
        const names = req.body.text.split(/\r?\n/)
          .map((line) => line.replace(/^[-*•\s]+/, "").replace(/\s+/g, " ").trim())
          .filter(Boolean);
        if (!names.length) throw httpError(400, "Type at least one item.");
        if (names.length > MAX_LINES) throw httpError(400, `Add up to ${MAX_LINES} items at a time.`);
        const valid = names.map(itemName);
        const result = await withTransaction(db, async (client) => {
          const existing = await client.query(
            `SELECT name_key, position FROM reminder_items WHERE user_id = $1 AND list = $2`,
            [req.user.id, list]
          );
          const keys = new Set(existing.rows.map((row) => row.name_key));
          const custom = existing.rows.some((row) => row.position !== null);
          let next = existing.rows.reduce((max, row) => Math.max(max, row.position ?? -1), -1) + 1;
          let added = 0;
          let skipped = 0;
          for (const name of valid) {
            const key = nameKey(name);
            if (keys.has(key)) { skipped += 1; continue; }
            if (keys.size >= MAX_SOMETIMES) throw httpError(400, `The ${label} can hold up to ${MAX_SOMETIMES} items.`);
            keys.add(key);
            // In your own order, new items go to the bottom; alphabetical lists stay NULL.
            await client.query(
              `INSERT INTO reminder_items (user_id, list, name, name_key, position) VALUES ($1, $2, $3, $4, $5)`,
              [req.user.id, list, name, key, custom ? next++ : null]
            );
            added += 1;
          }
          return { added, skipped };
        });
        res.status(201).json({ ...result, ...(await listItemsJson(db, req.user.id, list)) });
      } catch (error) {
        next(error);
      }
    });

    router.patch(`${path}/:id`, async (req, res, next) => {
      try {
        const db = requireDatabase(database);
        const item = await findItem(db, req.user.id, req.params.id);
        const name = itemName(req.body?.name);
        const key = nameKey(name);
        const clash = await db.query(
          `SELECT 1 FROM reminder_items WHERE user_id = $1 AND list = $2 AND name_key = $3 AND id <> $4`,
          [req.user.id, list, key, item.id]
        );
        if (clash.rows.length) throw httpError(409, `${name} is already on your ${label}.`);
        await db.query(
          `UPDATE reminder_items SET name = $3, name_key = $4, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
          [item.id, req.user.id, name, key]
        );
        res.json(await listItemsJson(db, req.user.id, list));
      } catch (error) {
        next(error);
      }
    });

    router.delete(`${path}/:id`, async (req, res, next) => {
      try {
        const db = requireDatabase(database);
        const item = await findItem(db, req.user.id, req.params.id);
        await db.query(`DELETE FROM reminder_items WHERE id = $1 AND user_id = $2`, [item.id, req.user.id]);
        res.json(await listItemsJson(db, req.user.id, list));
      } catch (error) {
        next(error);
      }
    });

    // Your own order: { ids: [...] } with every item of this list exactly once.
    router.put(`${path}/order`, async (req, res, next) => {
      try {
        const db = requireDatabase(database);
        const ids = req.body?.ids;
        if (!Array.isArray(ids) || ids.length > MAX_SOMETIMES) throw httpError(400, "Order is invalid.");
        const clean = ids.map((value) => {
          const id = idParam(value);
          if (!id) throw httpError(400, "Item ID is invalid.");
          return id;
        });
        await withTransaction(db, async (client) => {
          const current = await client.query(
            `SELECT id FROM reminder_items WHERE user_id = $1 AND list = $2 FOR UPDATE`,
            [req.user.id, list]
          );
          const known = new Set(current.rows.map((row) => String(row.id)));
          const sent = new Set(clean);
          if (sent.size !== clean.length || sent.size !== known.size || clean.some((id) => !known.has(id))) {
            throw httpError(409, "The list changed somewhere else. Reload and try again.");
          }
          for (const [position, id] of clean.entries()) {
            await client.query(
              `UPDATE reminder_items SET position = $3, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
              [id, req.user.id, position]
            );
          }
        });
        res.json(await listItemsJson(db, req.user.id, list));
      } catch (error) {
        next(error);
      }
    });

    router.post(`${path}/sort-az`, async (req, res, next) => {
      try {
        const db = requireDatabase(database);
        await db.query(
          `UPDATE reminder_items SET position = NULL, updated_at = NOW() WHERE user_id = $1 AND list = $2`,
          [req.user.id, list]
        );
        res.json(await listItemsJson(db, req.user.id, list));
      } catch (error) {
        next(error);
      }
    });

    // "+": add to the recipe site's grocery list (it sorts into place there).
    // The item stays on this list.
    router.post(`${path}/:id/add-to-grocery`, async (req, res, next) => {
      try {
        const db = requireDatabase(database);
        const item = await findItem(db, req.user.id, req.params.id);
        const current = await req.recipeSite.listGrocery();
        if (current.some((entry) => !entry.checked && nameKey(entry.name) === item.name_key)) {
          throw httpError(409, `${item.name} is already on your grocery list.`);
        }
        await req.recipeSite.addGroceryItem({ name: item.name, quantity: null, unit: null });
        res.json(await sortedList(db, req));
      } catch (error) {
        sendError(error, res, next);
      }
    });
  }

  keptList("/sometimes", "sometimes", "Sometimes list");
  keptList("/costco", "costco", "Costco list");

  // For the Settings card: is the site configured and does the key work?
  router.get("/status", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!req.recipeSite.configured) {
      return res.json({ configured: false, connected: false, message: new RecipeSiteError("not_configured").message });
    }
    try {
      const items = await req.recipeSite.listGrocery();
      return res.json({ configured: true, connected: true, itemCount: items.length });
    } catch (error) {
      return res.json({
        configured: true,
        connected: false,
        code: error.code || "unavailable",
        message: error instanceof RecipeSiteError ? error.message : "The recipe site check failed."
      });
    }
  });

  addMealRoutes(router, { database, mealSync, googleCalendar, autoSync: autoSyncMeals, logger });

  return router;
}

module.exports = { createRouter, recipeUrlResolver };
