// API for Shopping, mounted at /api/shopping behind login (404 when the feature is off).
// Every query filters by req.user.id. "Read my notes" is the only Claude call: counted under
// the "shopping" counter before it's made, and nothing is saved until the person reviews it.
const express = require("express");
const { useClaude, ClaudeLimitError, FeatureOffError } = require("../../core/claude-usage");
const { MAX_TEXT, checkParsed, createShoppingParser, nameKey } = require("../../core/shopping-parse");
const { mergePreview } = require("../../core/shopping-merge");

const SORT_MODES = new Set(["price_asc", "price_desc", "name", "custom"]);
const STATUSES = new Set(["complete", "no_details", "partial"]);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseId(value) {
  return typeof value === "string" && /^[1-9]\d{0,17}$/.test(value) ? value : null;
}

function text(value, { max, label, required = false }) {
  if (value === undefined || value === null) {
    if (required) throw httpError(400, `${label} is required.`);
    return null;
  }
  if (typeof value !== "string") throw httpError(400, `${label} must be text.`);
  const trimmed = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (required && !trimmed) throw httpError(400, `${label} is required.`);
  if (trimmed.length > max) throw httpError(400, `${label} must be ${max} characters or fewer.`);
  return trimmed || null;
}

function tierValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0.5 || number > 20 || number * 2 !== Math.floor(number * 2)) {
    throw httpError(400, "Price must be a whole or half step (e.g. 2 or 2.5).");
  }
  return number;
}

function tagsValue(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 12) throw httpError(400, "Up to 12 tags.");
  const out = [];
  for (const tag of value) {
    const clean = text(tag, { max: 60, label: "A tag" });
    if (clean && !out.some((existing) => existing.toLowerCase() === clean.toLowerCase())) out.push(clean);
  }
  return out;
}

function urlValue(value) {
  const clean = text(value, { max: 500, label: "Website" });
  if (!clean) return null;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
  } catch {
    throw httpError(400, "Enter a website address.");
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname.includes(".")) throw httpError(400, "Enter a website address.");
  return url.toString();
}

// A brand from the review screen or a card edit.
function brandValue(input, { partial = false } = {}) {
  if (!input || typeof input !== "object") throw httpError(400, "Brand details are missing.");
  const out = {};
  if (!partial || "name" in input) {
    out.name = text(input.name, { max: 120, label: "Brand name", required: true });
    out.nameKey = nameKey(out.name).slice(0, 120);
    if (!out.nameKey) throw httpError(400, "Brand name needs a letter or number.");
  }
  if (!partial || "tier" in input) out.tier = tierValue(input.tier);
  if (!partial || "tierText" in input) out.tierText = text(input.tierText, { max: 30, label: "Price text" });
  if (!partial || "tags" in input) out.tags = tagsValue(input.tags);
  if (!partial || "standout" in input) out.standout = text(input.standout, { max: 200, label: "Standout product" });
  if (!partial || "origin" in input) out.origin = text(input.origin, { max: 120, label: "Origin" });
  if (!partial || "notes" in input) out.notes = text(input.notes, { max: 2000, label: "Notes" }) || "";
  if (!partial || "status" in input) {
    const status = input.status ?? "complete";
    if (!STATUSES.has(status)) throw httpError(400, "Unknown status.");
    out.status = status;
  }
  if ("url" in input) out.url = urlValue(input.url);
  return out;
}

function legendValue(value) {
  if (!Array.isArray(value) || value.length > 12) throw httpError(400, "The price legend has up to 12 rows.");
  const seen = new Set();
  return value.map((row) => {
    const symbol = text(row?.symbol, { max: 20, label: "A legend symbol", required: true });
    if (!/^\$+(½|1\/2|\.5)?$/.test(symbol)) throw httpError(400, "Legend symbols are $ signs, e.g. $$ or $$½.");
    const tier = tierValue(row.tier);
    if (tier === null || seen.has(tier)) throw httpError(400, "Each legend row needs its own price step.");
    seen.add(tier);
    const number = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
    return { symbol, tier, label: text(row.label, { max: 80, label: "A legend label" }) || "", min: number(row.min), max: number(row.max) };
  }).sort((a, b) => a.tier - b.tier);
}

function groupsValue(value) {
  if (!Array.isArray(value) || value.length > 40) throw httpError(400, "Up to 40 groups.");
  const names = value.map((name) => (name === "" ? "" : text(name, { max: 120, label: "A group name" }) || ""));
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) throw httpError(400, "Group names must be different.");
  return names;
}

const CATEGORY_COLUMNS = "id::text AS id, title, position, legend, notes_text, sort_mode, updated_at";
const BRAND_COLUMNS = `b.id::text AS id, b.group_id::text AS group_id, b.name, b.name_key, b.tier::float8 AS tier,
  b.tier_text, b.tags, b.standout, b.origin, b.notes, b.status, b.url, b.position, b.user_edited`;

function brandJson(row) {
  return {
    id: row.id,
    groupId: row.group_id,
    name: row.name,
    key: row.name_key,
    tier: row.tier === null ? null : Number(row.tier),
    tierText: row.tier_text,
    tags: row.tags || [],
    standout: row.standout,
    origin: row.origin,
    notes: row.notes,
    status: row.status,
    url: row.url,
    position: row.position,
    userEdited: row.user_edited
  };
}

function createRouter({ database, parser = createShoppingParser() } = {}) {
  const router = express.Router();
  const db = () => {
    if (!database) throw httpError(503, "Database is unavailable.");
    return database;
  };
  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof ClaudeLimitError || error instanceof FeatureOffError) {
        return res.status(error.status).json({ error: error.message });
      }
      next(error);
    }
  };

  async function category(userId, id, client = db()) {
    const { rows } = await client.query(`SELECT ${CATEGORY_COLUMNS} FROM shopping_categories WHERE user_id = $1 AND id = $2`, [userId, id]);
    if (!rows[0]) throw httpError(404, "Category not found.");
    return rows[0];
  }

  async function full(userId, id) {
    const row = await category(userId, id);
    const [groups, brands] = await Promise.all([
      db().query(
        "SELECT id::text AS id, name, position FROM shopping_groups WHERE user_id = $1 AND category_id = $2 ORDER BY position, id",
        [userId, id]
      ),
      db().query(
        `SELECT ${BRAND_COLUMNS} FROM shopping_brands b WHERE b.user_id = $1 AND b.category_id = $2 ORDER BY b.position, b.id`,
        [userId, id]
      )
    ]);
    return {
      category: { id: row.id, title: row.title, legend: row.legend, notesText: row.notes_text, sortMode: row.sort_mode },
      groups: groups.rows.map((group) => ({ id: group.id, name: group.name })),
      brands: brands.rows.map(brandJson)
    };
  }

  // ---- Categories ----

  router.get("/", route(async (req, res) => {
    const { rows } = await db().query(
      `SELECT c.id::text AS id, c.title, c.legend,
              COUNT(b.id)::int AS brands, MIN(b.tier)::float8 AS min_tier, MAX(b.tier)::float8 AS max_tier
       FROM shopping_categories c
       LEFT JOIN shopping_brands b ON b.category_id = c.id AND b.user_id = c.user_id
       WHERE c.user_id = $1
       GROUP BY c.id ORDER BY c.position, c.id`,
      [req.user.id]
    );
    res.json({
      categories: rows.map((row) => ({
        id: row.id, title: row.title, legend: row.legend, brands: row.brands,
        minTier: row.min_tier === null ? null : Number(row.min_tier),
        maxTier: row.max_tier === null ? null : Number(row.max_tier)
      }))
    });
  }));

  // Search every category: brand name, tags, standout, origin and notes.
  router.get("/search", route(async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
    if (query.length < 2) return res.json({ results: [] });
    const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const { rows } = await db().query(
      `SELECT ${BRAND_COLUMNS}, c.id::text AS category_id, c.title AS category_title
       FROM shopping_brands b JOIN shopping_categories c ON c.id = b.category_id AND c.user_id = b.user_id
       WHERE b.user_id = $1 AND (
         b.name ILIKE $2 OR COALESCE(b.standout, '') ILIKE $2 OR COALESCE(b.origin, '') ILIKE $2
         OR b.notes ILIKE $2 OR EXISTS (SELECT 1 FROM unnest(b.tags) AS tag WHERE tag ILIKE $2)
       )
       ORDER BY (b.name ILIKE $2) DESC, b.name LIMIT 50`,
      [req.user.id, like]
    );
    res.json({ results: rows.map((row) => ({ ...brandJson(row), categoryId: row.category_id, categoryTitle: row.category_title })) });
  }));

  // "Read my notes": one Claude call, checked against the notes. Nothing is saved.
  // With categoryId, also what would change in that category (the merge preview).
  router.post("/read", route(async (req, res) => {
    const title = text(req.body?.title, { max: 120, label: "Title", required: true });
    const notes = text(req.body?.notes, { max: MAX_TEXT, label: "Notes", required: true });
    const categoryId = req.body?.categoryId === undefined || req.body?.categoryId === null ? null : parseId(String(req.body.categoryId));
    if (req.body?.categoryId && !categoryId) throw httpError(404, "Category not found.");
    const existing = categoryId ? await full(req.user.id, categoryId) : null;
    if (!parser) throw httpError(503, "Claude isn't set up on the server (ANTHROPIC_API_KEY and ANTHROPIC_MODEL).");
    await useClaude(db(), req.user.id, "shopping");
    const checked = checkParsed(await parser({ title, text: notes }), notes);
    let merge = null;
    if (existing) {
      const groupName = new Map(existing.groups.map((group) => [group.id, group.name]));
      merge = mergePreview(
        { brands: existing.brands.map((brand) => ({ ...brand, group: groupName.get(brand.groupId) ?? null })) },
        checked
      );
    }
    res.json({ preview: checked, merge });
  }));

  // Saves a reviewed preview as a new category.
  router.post("/categories", route(async (req, res) => {
    const title = text(req.body?.title, { max: 120, label: "Title", required: true });
    const notesText = text(req.body?.notesText, { max: MAX_TEXT, label: "Notes" }) || "";
    const legend = legendValue(req.body?.legend ?? []);
    const groups = groupsValue(req.body?.groups ?? []);
    const brands = Array.isArray(req.body?.brands) ? req.body.brands : [];
    if (brands.length > 300) throw httpError(400, "Up to 300 brands in a category.");
    const client = await db().connect();
    let created;
    try {
      await client.query("BEGIN");
      ({ rows: [created] } = await client.query(
        `INSERT INTO shopping_categories (user_id, title, legend, notes_text, position)
         VALUES ($1, $2, $3::jsonb, $4, (SELECT COALESCE(MAX(position) + 1, 0) FROM shopping_categories WHERE user_id = $1))
         RETURNING id::text AS id`,
        [req.user.id, title, JSON.stringify(legend), notesText]
      ));
      await writeBrands(client, req.user.id, created.id, { groups, brands, removeIds: [] });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    res.status(201).json(await full(req.user.id, created.id));
  }));

  router.get("/categories/:id", route(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, "Category not found.");
    res.json(await full(req.user.id, id));
  }));

  // Title, sort and legend edits (no Claude).
  router.patch("/categories/:id", route(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, "Category not found.");
    await category(req.user.id, id);
    const sets = [];
    const values = [req.user.id, id];
    if ("title" in (req.body || {})) { values.push(text(req.body.title, { max: 120, label: "Title", required: true })); sets.push(`title = $${values.length}`); }
    if ("sortMode" in (req.body || {})) {
      if (!SORT_MODES.has(req.body.sortMode)) throw httpError(400, "Unknown sort.");
      values.push(req.body.sortMode); sets.push(`sort_mode = $${values.length}`);
    }
    if ("legend" in (req.body || {})) { values.push(JSON.stringify(legendValue(req.body.legend))); sets.push(`legend = $${values.length}::jsonb`); }
    if (!sets.length) throw httpError(400, "No changes supplied.");
    await db().query(`UPDATE shopping_categories SET ${sets.join(", ")}, updated_at = NOW() WHERE user_id = $1 AND id = $2`, values);
    res.json(await full(req.user.id, id));
  }));

  // Applies a reviewed merge: new notes, the brands to add or update, and the ones to remove.
  router.put("/categories/:id/notes", route(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, "Category not found.");
    const title = text(req.body?.title, { max: 120, label: "Title", required: true });
    const notesText = text(req.body?.notesText, { max: MAX_TEXT, label: "Notes" }) || "";
    const legend = legendValue(req.body?.legend ?? []);
    const groups = groupsValue(req.body?.groups ?? []);
    const brands = Array.isArray(req.body?.brands) ? req.body.brands : [];
    const removeIds = Array.isArray(req.body?.removeIds) ? req.body.removeIds.map((value) => parseId(String(value))).filter(Boolean) : [];
    const client = await db().connect();
    try {
      await client.query("BEGIN");
      await category(req.user.id, id, client);
      await client.query(
        "UPDATE shopping_categories SET title = $3, legend = $4::jsonb, notes_text = $5, updated_at = NOW() WHERE user_id = $1 AND id = $2",
        [req.user.id, id, title, JSON.stringify(legend), notesText]
      );
      await writeBrands(client, req.user.id, id, { groups, brands, removeIds });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    res.json(await full(req.user.id, id));
  }));

  router.delete("/categories/:id", route(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, "Category not found.");
    const { rowCount } = await db().query("DELETE FROM shopping_categories WHERE user_id = $1 AND id = $2", [req.user.id, id]);
    if (!rowCount) throw httpError(404, "Category not found.");
    res.status(204).end();
  }));

  // Groups in order, then brands: an id updates that brand (only in this category), no id
  // adds one. A brand sent with update: false is left as it is. Empty groups are removed.
  async function writeBrands(client, userId, categoryId, { groups, brands, removeIds }) {
    const { rows: existingGroups } = await client.query(
      "SELECT id::text AS id, name FROM shopping_groups WHERE user_id = $1 AND category_id = $2",
      [userId, categoryId]
    );
    const groupIds = new Map(existingGroups.map((group) => [group.name.toLowerCase(), group.id]));
    for (const [position, name] of groups.entries()) {
      const known = groupIds.get(name.toLowerCase());
      if (known) {
        await client.query("UPDATE shopping_groups SET name = $3, position = $4 WHERE user_id = $1 AND id = $2", [userId, known, name, position]);
      } else {
        const { rows } = await client.query(
          "INSERT INTO shopping_groups (user_id, category_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id::text AS id",
          [userId, categoryId, name, position]
        );
        groupIds.set(name.toLowerCase(), rows[0].id);
      }
    }
    const groupFor = async (name) => {
      const key = String(name ?? "").toLowerCase();
      if (groupIds.has(key)) return groupIds.get(key);
      const { rows } = await client.query(
        `INSERT INTO shopping_groups (user_id, category_id, name, position)
         VALUES ($1, $2, $3, (SELECT COALESCE(MAX(position) + 1, 0) FROM shopping_groups WHERE category_id = $2))
         RETURNING id::text AS id`,
        [userId, categoryId, text(name, { max: 120, label: "A group name" }) || ""]
      );
      groupIds.set(key, rows[0].id);
      return rows[0].id;
    };

    if (removeIds.length) {
      await client.query("DELETE FROM shopping_brands WHERE user_id = $1 AND category_id = $2 AND id = ANY($3::bigint[])", [userId, categoryId, removeIds]);
    }
    const keys = new Set();
    for (const input of brands) {
      if (input?.update === false) continue;
      const brand = brandValue(input);
      if (keys.has(brand.nameKey)) throw httpError(400, `"${brand.name}" is listed twice.`);
      keys.add(brand.nameKey);
      const groupId = await groupFor(input.group);
      const id = input.id ? parseId(String(input.id)) : null;
      const values = [userId, categoryId, groupId, brand.name, brand.nameKey, brand.tier, brand.tierText, brand.tags, brand.standout, brand.origin, brand.notes, brand.status];
      if (id) {
        const { rowCount } = await client.query(
          `UPDATE shopping_brands SET group_id = $3, name = $4, name_key = $5, tier = $6, tier_text = $7, tags = $8,
             standout = $9, origin = $10, notes = $11, status = $12, user_edited = FALSE, updated_at = NOW()
           WHERE user_id = $1 AND category_id = $2 AND id = $13`,
          [...values, id]
        );
        if (!rowCount) throw httpError(404, "A brand in this preview no longer exists. Read the notes again.");
      } else {
        await client.query(
          `INSERT INTO shopping_brands (user_id, category_id, group_id, name, name_key, tier, tier_text, tags, standout, origin, notes, status, position)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
             (SELECT COALESCE(MAX(position) + 1, 0) FROM shopping_brands WHERE group_id = $3))
           ON CONFLICT (category_id, name_key) DO NOTHING`,
          values
        );
      }
    }
    await client.query(
      `DELETE FROM shopping_groups g WHERE g.user_id = $1 AND g.category_id = $2
       AND NOT EXISTS (SELECT 1 FROM shopping_brands b WHERE b.group_id = g.id)`,
      [userId, categoryId]
    );
  }

  // ---- Brands (edited on the card) ----

  router.post("/categories/:id/brands", route(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, "Category not found.");
    await category(req.user.id, id);
    const brand = brandValue(req.body);
    const groupId = parseId(String(req.body?.groupId ?? ""));
    const { rows: group } = await db().query("SELECT id FROM shopping_groups WHERE user_id = $1 AND category_id = $2 AND id = $3", [req.user.id, id, groupId]);
    if (!group[0]) throw httpError(400, "Pick a group.");
    const { rows } = await db().query(
      `INSERT INTO shopping_brands (user_id, category_id, group_id, name, name_key, tier, tier_text, tags, standout, origin, notes, status, url, user_edited, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, TRUE,
         (SELECT COALESCE(MAX(position) + 1, 0) FROM shopping_brands WHERE group_id = $3))
       ON CONFLICT (category_id, name_key) DO NOTHING
       RETURNING id`,
      [req.user.id, id, groupId, brand.name, brand.nameKey, brand.tier, brand.tierText, brand.tags, brand.standout, brand.origin, brand.notes, brand.status, brand.url ?? null]
    );
    if (!rows[0]) throw httpError(409, `${brand.name} is already in this category.`);
    res.status(201).json(await full(req.user.id, id));
  }));

  router.patch("/brands/:id", route(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, "Brand not found.");
    const brand = brandValue(req.body, { partial: true });
    const { rows: found } = await db().query("SELECT category_id::text AS category_id FROM shopping_brands WHERE user_id = $1 AND id = $2", [req.user.id, id]);
    if (!found[0]) throw httpError(404, "Brand not found.");
    const columns = { name: "name", nameKey: "name_key", tier: "tier", tierText: "tier_text", tags: "tags", standout: "standout", origin: "origin", notes: "notes", status: "status", url: "url" };
    const sets = [];
    const values = [req.user.id, id];
    for (const [field, column] of Object.entries(columns)) {
      if (field in brand) { values.push(brand[field]); sets.push(`${column} = $${values.length}`); }
    }
    if ("groupId" in (req.body || {})) {
      const groupId = parseId(String(req.body.groupId));
      const { rows } = await db().query("SELECT 1 FROM shopping_groups WHERE user_id = $1 AND category_id = $2 AND id = $3", [req.user.id, found[0].category_id, groupId]);
      if (!rows[0]) throw httpError(400, "Pick a group.");
      values.push(groupId); sets.push(`group_id = $${values.length}`);
    }
    if (!sets.length) throw httpError(400, "No changes supplied.");
    // A link only isn't an edit of the notes' content.
    const contentEdit = Object.keys(brand).some((field) => field !== "url");
    try {
      await db().query(
        `UPDATE shopping_brands SET ${sets.join(", ")}${contentEdit ? ", user_edited = TRUE" : ""}, updated_at = NOW() WHERE user_id = $1 AND id = $2`,
        values
      );
    } catch (error) {
      if (error.code === "23505") throw httpError(409, "Another brand in this category has that name.");
      throw error;
    }
    res.json(await full(req.user.id, found[0].category_id));
  }));

  router.delete("/brands/:id", route(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, "Brand not found.");
    const { rowCount } = await db().query("DELETE FROM shopping_brands WHERE user_id = $1 AND id = $2", [req.user.id, id]);
    if (!rowCount) throw httpError(404, "Brand not found.");
    res.status(204).end();
  }));

  // "My order" inside one group: the full list of its brand ids.
  router.put("/groups/:id/order", route(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw httpError(404, "Group not found.");
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((value) => parseId(String(value))) : null;
    const { rows } = await db().query(
      "SELECT b.id::text AS id, g.category_id::text AS category_id FROM shopping_groups g LEFT JOIN shopping_brands b ON b.group_id = g.id WHERE g.user_id = $1 AND g.id = $2",
      [req.user.id, id]
    );
    if (!rows[0]) throw httpError(404, "Group not found.");
    const current = rows.map((row) => row.id).filter(Boolean);
    if (!ids || ids.length !== current.length || [...ids].sort().join() !== [...current].sort().join()) {
      throw httpError(409, "That list changed. Reload and try again.");
    }
    for (const [position, brandId] of ids.entries()) {
      await db().query("UPDATE shopping_brands SET position = $3 WHERE user_id = $1 AND id = $2", [req.user.id, brandId, position]);
    }
    await db().query("UPDATE shopping_categories SET sort_mode = 'custom', updated_at = NOW() WHERE user_id = $1 AND id = $2", [req.user.id, rows[0].category_id]);
    res.json(await full(req.user.id, rows[0].category_id));
  }));

  return router;
}

module.exports = { createRouter };
