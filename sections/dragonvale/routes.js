// API routes for DragonVale, mounted at /api/dragonvale behind login.
// Shared wiki facts live in the dv_* tables (no user_id); owned dragons, the
// breeding list and the event setting are per user. Breeding conditions are
// only worked out for a dragon's detail page, when adding it to the breeding
// list, and for Pathways and Available now (which exist to show them).
const express = require("express");
const { withTransaction } = require("../../core/courses");
const { runImport } = require("../../core/dragonvale-import");
const { wikiPageUrl, wikiSearchUrl } = require("../../core/dragonvale-wiki");
const {
  applyImport,
  createChecklistSheets,
  loadChecklistFixes,
  loadState: loadChecklistState,
  previewChecklist,
  previewImport,
  queueChecklistSync,
  scheduleChecklistSync
} = require("../../core/dragonvale-checklist");
const {
  availabilityOf,
  availableNow,
  buildPathway,
  childrenOf,
  describeHint,
  isBuyable,
  pathwaySteps,
  riftGroups,
  suggestPair
} = require("../../core/dragonvale-breeding");

const PAGE_SIZE = 50;
const CHILDREN_LIMIT = 100;
const SEARCH_LIMIT = 60;
const REFRESH_GAP_MS = 5 * 60 * 1000;
const RECENT_MOVE_HOURS = 24;
const FILTERS = new Set(["all", "owned", "missing"]);
const CATEGORIES = new Set(["elemental", "epic", "special"]);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function requireDatabase(database) {
  if (!database) throw httpError(503, "The database is not configured.");
  return database;
}

function idParam(value, label = "Dragon") {
  const text = String(value ?? "");
  if (!/^\d{1,18}$/.test(text)) throw httpError(400, `${label} ID is invalid.`);
  return text;
}

function optionalName(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw httpError(400, `${label} must be text.`);
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (trimmed.length > 120) throw httpError(400, `${label} can be up to 120 characters.`);
  return trimmed || null;
}

// Dragons inside a section are shown A to Z ("Snowflake 2" before "Snowflake 10").
const byName = (a, b) => a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" });

const filterParam = (value) => (FILTERS.has(value) ? value : "all");
const categoryParam = (value) => (CATEGORIES.has(value) ? value : null);

// importOptions (tests): { sheetPath, fixesPath, pauseMs } for runImport.
// checklistSheets: the checklist Google Sheet's client; checklistOptions (tests):
// { fixesPath, delayMs } for core/dragonvale-checklist.js.
function createRouter({ database, fetchImpl, wikiBase, importOptions = {}, checklistSheets = createChecklistSheets(), checklistOptions = {} } = {}) {
  const router = express.Router();
  const checklistFixes = () => loadChecklistFixes(checklistOptions.fixesPath);
  // After owned dragons change: a debounced sync (skipped until the first one is confirmed).
  const ownedChanged = (db, req) => scheduleChecklistSync({
    database: db, sheets: checklistSheets, userId: req.user.id, fixes: checklistFixes(), delayMs: checklistOptions.delayMs
  });
  // Shared facts, reloaded only after an import (by this server or `npm run dv:import`).
  let cache = { version: null, world: null };
  let refreshing = false;

  async function loadWorld(db) {
    const { rows } = await db.query("SELECT COALESCE(MAX(id), 0)::text AS version FROM dv_import_runs WHERE status = 'ok'");
    if (cache.world && cache.version === rows[0].version) return cache.world;
    const [dragons, hints] = await Promise.all([
      db.query(`SELECT id::text AS id, name, wiki_order, rarity, elements, is_limited, buy_currency, in_wiki, wiki_title, alias
                FROM dv_dragons`),
      db.query(`SELECT dragon_id::text AS dragon_id, required_dragons, required_elements, both_parents_elements, minimum_elements,
                  any_pair, required_traits, required_dragon_traits, rift_alignment, required_cave, required_clone_cave,
                  required_weather, required_time, required_artifacts, required_decorations, is_evolution, prerequisites
                FROM dv_breeding_hints`)
    ]);
    const world = {
      dragons: new Map(dragons.rows.map((row) => [row.id, { ...row, elements: row.elements || [] }])),
      byName: new Map(dragons.rows.map((row) => [row.name, { ...row, elements: row.elements || [] }])),
      hints: new Map(hints.rows.map((row) => [row.dragon_id, row]))
    };
    // byName and dragons must share objects.
    world.byName = new Map([...world.dragons.values()].map((dragon) => [dragon.name, dragon]));
    cache = { version: rows[0].version, world };
    return world;
  }

  async function loadEvent(db, userId) {
    const { rows } = await db.query(
      `SELECT s.custom_event, e.id::text AS event_id, e.name, to_char(e.ends_on, 'YYYY-MM-DD') AS ends_on
       FROM dv_user_state s LEFT JOIN dv_events e ON e.id = s.event_id WHERE s.user_id = $1`,
      [userId]
    );
    const state = rows[0];
    if (state?.custom_event) return { id: null, name: state.custom_event, custom: true, endsOn: null, dragons: new Map() };
    if (!state?.event_id) return null;
    const members = await db.query(
      `SELECT dragon_id::text AS dragon_id, breedable, to_char(ends_on, 'YYYY-MM-DD') AS ends_on
       FROM dv_event_dragons WHERE event_id = $1 AND dragon_id IS NOT NULL`,
      [state.event_id]
    );
    return {
      id: state.event_id,
      name: state.name,
      custom: false,
      endsOn: state.ends_on,
      dragons: new Map(members.rows.map((row) => [row.dragon_id, { breedable: row.breedable, ends_on: row.ends_on }]))
    };
  }

  async function loadPlayer(db, req) {
    const [owned, limited, event] = await Promise.all([
      db.query("SELECT dragon_id::text AS id FROM dv_owned WHERE user_id = $1", [req.user.id]),
      db.query("SELECT dragon_id::text AS id, to_char(ends_on, 'YYYY-MM-DD') AS ends_on FROM dv_limited"),
      loadEvent(db, req.user.id)
    ]);
    return {
      owned: new Set(owned.rows.map((row) => row.id)),
      limited: new Map(limited.rows.map((row) => [row.id, row.ends_on])),
      event,
      today: req.today().date
    };
  }

  const eventInfo = (event) => (event ? { id: event.id, name: event.name, custom: event.custom, endsOn: event.endsOn } : null);
  const availabilityInfo = ({ state, kind, until, label }) => ({ state, kind, until, label });
  const brief = (dragon, player) => ({
    id: dragon.id,
    name: dragon.name,
    elements: dragon.elements,
    owned: player.owned.has(dragon.id),
    availability: availabilityInfo(availabilityOf(dragon, player))
  });

  function findDragon(world, rawId) {
    const dragon = world.dragons.get(idParam(rawId));
    if (!dragon) throw httpError(404, "That dragon isn't in the database. Try Refresh from wiki.");
    return dragon;
  }

  // What the detail page and the breeding list show for a dragon's combo.
  function comboFor(dragon, world, player) {
    const described = describeHint(world.hints.get(dragon.id));
    const pair = described.breedable ? suggestPair(dragon, world, player) : null;
    return {
      lines: described.lines,
      breedable: described.breedable,
      suggestion: pair && {
        parents: pair.parents.map((parent) => ({
          id: parent.id,
          name: parent.name,
          owned: player.owned.has(parent.id),
          buyable: isBuyable(parent)
        }))
      }
    };
  }

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res, requireDatabase(database));
    } catch (error) {
      next(error);
    }
  };

  // ---- Home ----

  router.get("/home", route(async (req, res, db) => {
    const [world, player, counts, breeding, lastImport] = await Promise.all([
      loadWorld(db),
      loadPlayer(db, req),
      db.query(
        `SELECT COUNT(DISTINCT sd.dragon_id)::int AS total, COUNT(DISTINCT o.dragon_id)::int AS owned
         FROM dv_section_dragons sd LEFT JOIN dv_owned o ON o.dragon_id = sd.dragon_id AND o.user_id = $1`,
        [req.user.id]
      ),
      db.query("SELECT COUNT(*)::int AS count FROM dv_breeding_list WHERE user_id = $1 AND moved_at IS NULL", [req.user.id]),
      db.query("SELECT status, source, finished_at FROM dv_import_runs WHERE status <> 'running' ORDER BY id DESC LIMIT 1")
    ]);
    res.json({
      imported: world.dragons.size > 0,
      owned: counts.rows[0].owned,
      total: counts.rows[0].total,
      breeding: breeding.rows[0].count,
      available: availableNow(world, player).length,
      rift: riftGroups(world).reduce((sum, group) => sum + group.dragons.length, 0),
      event: eventInfo(player.event),
      lastImport: lastImport.rows[0] || null
    });
  }));

  // ---- Dragonarium ----

  router.get("/sections", route(async (req, res, db) => {
    const category = categoryParam(req.query.category);
    const { rows } = await db.query(
      `SELECT s.id::text AS id, s.name, s.category, COUNT(sd.dragon_id)::int AS total, COUNT(o.dragon_id)::int AS owned
       FROM dv_sections s
       LEFT JOIN dv_section_dragons sd ON sd.section_id = s.id
       LEFT JOIN dv_owned o ON o.dragon_id = sd.dragon_id AND o.user_id = $1
       WHERE ($2::text IS NULL OR s.category = $2)
       GROUP BY s.id ORDER BY s.position`,
      [req.user.id, category]
    );
    // Each dragon once, even when it's in several sections.
    const unique = await db.query(
      `SELECT COUNT(DISTINCT sd.dragon_id)::int AS total, COUNT(DISTINCT o.dragon_id)::int AS owned
       FROM dv_section_dragons sd
       JOIN dv_sections s ON s.id = sd.section_id
       LEFT JOIN dv_owned o ON o.dragon_id = sd.dragon_id AND o.user_id = $1
       WHERE ($2::text IS NULL OR s.category = $2)`,
      [req.user.id, category]
    );
    res.json({ sections: rows, dragons: unique.rows[0] });
  }));

  router.get("/sections/:id", route(async (req, res, db) => {
    const sectionId = idParam(req.params.id, "Section");
    const filter = filterParam(req.query.filter);
    const section = await db.query("SELECT id::text AS id, name, category FROM dv_sections WHERE id = $1", [sectionId]);
    if (!section.rows.length) throw httpError(404, "That section no longer exists.");
    const [world, player, members] = await Promise.all([
      loadWorld(db),
      loadPlayer(db, req),
      db.query("SELECT dragon_id::text AS id FROM dv_section_dragons WHERE section_id = $1 ORDER BY position", [sectionId])
    ]);
    const all = members.rows.map((row) => world.dragons.get(row.id)).filter(Boolean).sort(byName).map((dragon) => brief(dragon, player));
    const dragons = all.filter((dragon) => filter === "all" || (filter === "owned") === dragon.owned);
    res.json({
      section: { ...section.rows[0], total: all.length, owned: all.filter((dragon) => dragon.owned).length },
      filter,
      dragons
    });
  }));

  // Search across every dragon (name contains the text), best matches first.
  router.get("/dragons", route(async (req, res, db) => {
    const q = String(req.query.q || "").replace(/\s+/g, " ").trim().slice(0, 60);
    const filter = filterParam(req.query.filter);
    const category = categoryParam(req.query.category);
    if (!q) return res.json({ q, dragons: [] });
    const pattern = `%${q.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const { rows } = await db.query(
      `SELECT d.id::text AS id, array_agg(s.name ORDER BY s.position) AS sections
       FROM dv_dragons d
       JOIN dv_section_dragons sd ON sd.dragon_id = d.id
       JOIN dv_sections s ON s.id = sd.section_id
       LEFT JOIN dv_owned o ON o.dragon_id = d.id AND o.user_id = $2
       WHERE lower(d.name) LIKE $1
         AND ($3 = 'all' OR ($3 = 'owned') = (o.dragon_id IS NOT NULL))
         AND ($4::text IS NULL OR EXISTS (
           SELECT 1 FROM dv_section_dragons sd2 JOIN dv_sections s2 ON s2.id = sd2.section_id
           WHERE sd2.dragon_id = d.id AND s2.category = $4))
       GROUP BY d.id, d.name, d.wiki_order
       ORDER BY (lower(d.name) = $5) DESC, (lower(d.name) LIKE $6) DESC, d.wiki_order NULLS LAST, d.name
       LIMIT ${SEARCH_LIMIT}`,
      [pattern, req.user.id, filter, category, q.toLowerCase(), `${q.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`]
    );
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    res.json({
      q,
      dragons: rows.map((row) => ({ ...brief(world.dragons.get(row.id), player), sections: row.sections }))
    });
  }));

  router.get("/dragons/:id", route(async (req, res, db) => {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    const dragon = findDragon(world, req.params.id);
    const [sections, entry] = await Promise.all([
      db.query(
        `SELECT s.id::text AS id, s.name, s.category FROM dv_section_dragons sd JOIN dv_sections s ON s.id = sd.section_id
         WHERE sd.dragon_id = $1 ORDER BY s.position`,
        [dragon.id]
      ),
      db.query("SELECT id::text AS id FROM dv_breeding_list WHERE user_id = $1 AND dragon_id = $2 AND moved_at IS NULL", [req.user.id, dragon.id])
    ]);
    // Prev / next inside the section you came from.
    let nav = null;
    if (req.query.section && /^\d{1,18}$/.test(String(req.query.section))) {
      const order = await db.query(
        `SELECT sd.dragon_id::text AS id, s.name FROM dv_section_dragons sd JOIN dv_sections s ON s.id = sd.section_id
         WHERE sd.section_id = $1 ORDER BY sd.position`,
        [String(req.query.section)]
      );
      // Same A to Z order as the section page.
      const sorted = order.rows.map((row) => world.dragons.get(row.id)).filter(Boolean).sort(byName);
      const index = sorted.findIndex((entry) => entry.id === dragon.id);
      if (index >= 0) {
        const at = (i) => (sorted[i] ? { id: sorted[i].id, name: sorted[i].name } : null);
        nav = { sectionId: String(req.query.section), sectionName: order.rows[0].name, index, total: sorted.length, prev: at(index - 1), next: at(index + 1) };
      }
    }
    res.json({
      dragon: {
        ...brief(dragon, player),
        rarity: dragon.rarity,
        limited: dragon.is_limited,
        buyable: isBuyable(dragon),
        inWiki: dragon.in_wiki,
        wikiUrl: dragon.wiki_title ? wikiPageUrl(dragon.wiki_title, wikiBase) : wikiSearchUrl(dragon.name, wikiBase),
        wikiPageChecked: Boolean(dragon.wiki_title),
        sections: sections.rows,
        onList: entry.rows[0]?.id || null
      },
      combo: comboFor(dragon, world, player),
      event: eventInfo(player.event),
      nav
    });
  }));

  router.put("/owned/:id", route(async (req, res, db) => {
    const world = await loadWorld(db);
    const dragon = findDragon(world, req.params.id);
    if (typeof req.body?.owned !== "boolean") throw httpError(400, "owned must be true or false.");
    if (req.body.owned) {
      await db.query("INSERT INTO dv_owned (user_id, dragon_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, dragon.id]);
    } else {
      await db.query("DELETE FROM dv_owned WHERE user_id = $1 AND dragon_id = $2", [req.user.id, dragon.id]);
    }
    ownedChanged(db, req);
    res.json({ id: dragon.id, owned: req.body.owned });
  }));

  // ---- Breeding list ----

  async function breedingList(db, req) {
    const [world, player, open, moved] = await Promise.all([
      loadWorld(db),
      loadPlayer(db, req),
      db.query(
        `SELECT id::text AS id, dragon_id::text AS dragon_id, parent_a, parent_b, kind, event_name, path_key, path_step, got_it
         FROM dv_breeding_list WHERE user_id = $1 AND moved_at IS NULL ORDER BY created_at, id`,
        [req.user.id]
      ),
      db.query(
        `SELECT id::text AS id, dragon_id::text AS dragon_id, moved_at FROM dv_breeding_list
         WHERE user_id = $1 AND moved_at > NOW() - INTERVAL '${RECENT_MOVE_HOURS} hours' ORDER BY moved_at DESC, id DESC LIMIT 30`,
        [req.user.id]
      )
    ]);
    const current = player.event?.name || null;
    const entry = (row) => {
      const dragon = world.dragons.get(row.dragon_id);
      return {
        id: row.id,
        dragon: { id: dragon.id, name: dragon.name, elements: dragon.elements },
        parentA: row.parent_a,
        parentB: row.parent_b,
        kind: row.kind,
        eventName: row.event_name,
        pathKey: row.path_key,
        pathStep: row.path_step,
        gotIt: row.got_it,
        owned: player.owned.has(dragon.id),
        lines: describeHint(world.hints.get(dragon.id)).lines
      };
    };
    const rows = open.rows.filter((row) => world.dragons.has(row.dragon_id)).map(entry);
    return {
      event: eventInfo(player.event),
      eventCombos: current ? rows.filter((row) => row.kind === "event" && row.eventName === current) : [],
      permanentCombos: rows.filter((row) => row.kind === "permanent"),
      otherEventCombos: rows.filter((row) => row.kind === "event" && row.eventName !== current),
      recentlyMoved: moved.rows.filter((row) => world.dragons.has(row.dragon_id))
        .map((row) => ({ id: row.id, dragon: { id: row.dragon_id, name: world.dragons.get(row.dragon_id).name }, movedAt: row.moved_at }))
    };
  }

  // Event combo only for a limited dragon while an event is set (permanent dragons stay permanent).
  function kindFor(dragon, player) {
    return player.event && dragon.is_limited ? { kind: "event", eventName: player.event.name } : { kind: "permanent", eventName: null };
  }

  router.get("/breeding", route(async (req, res, db) => {
    res.json(await breedingList(db, req));
  }));

  router.post("/breeding", route(async (req, res, db) => {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    const dragon = findDragon(world, req.body?.dragonId);
    let parentA = optionalName(req.body?.parentA, "First parent");
    let parentB = optionalName(req.body?.parentB, "Second parent");
    if (!parentA && !parentB) {
      const pair = suggestPair(dragon, world, player);
      if (pair) [parentA, parentB] = pair.parents.map((parent) => parent.name);
    }
    const { kind, eventName } = kindFor(dragon, player);
    try {
      await db.query(
        `INSERT INTO dv_breeding_list (user_id, dragon_id, parent_a, parent_b, kind, event_name) VALUES ($1, $2, $3, $4, $5, $6)`,
        [req.user.id, dragon.id, parentA, parentB, kind, eventName]
      );
    } catch (error) {
      if (error.code === "23505") throw httpError(409, `${dragon.name} is already on your breeding list.`);
      throw error;
    }
    res.status(201).json({ added: dragon.name, kind, eventName, ...(await breedingList(db, req)) });
  }));

  // Two typed parents -> what they can breed now. The breeding page picks the
  // first "exact" child (the wiki names these parents), else lists "possible".
  router.get("/children", route(async (req, res, db) => {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    const byLower = new Map([...world.dragons.values()].filter((dragon) => dragon.in_wiki !== false)
      .map((dragon) => [dragon.name.toLowerCase(), dragon]));
    const parent = (value, label) => {
      const name = optionalName(typeof value === "string" ? value : undefined, label);
      if (!name) throw httpError(400, "Type both parents.");
      const dragon = byLower.get(name.toLowerCase());
      if (!dragon) throw httpError(404, `No dragon is called “${name}”. Pick one from the suggestions.`);
      return dragon;
    };
    const a = parent(req.query.a, "First parent");
    const b = parent(req.query.b, "Second parent");
    const { exact, possible, exactNotNow } = childrenOf(a, b, world, player);
    const onList = new Set((await db.query(
      "SELECT dragon_id::text AS id FROM dv_breeding_list WHERE user_id = $1 AND moved_at IS NULL",
      [req.user.id]
    )).rows.map((row) => row.id));
    const item = ({ dragon }) => ({
      ...brief(dragon, player),
      onList: onList.has(dragon.id),
      lines: describeHint(world.hints.get(dragon.id)).lines
    });
    res.json({
      parents: [a, b].map((dragon) => brief(dragon, player)),
      exact: exact.map(item),
      exactNotNow: exactNotNow.map(({ dragon, availability }) => ({ id: dragon.id, name: dragon.name, label: availability.label })),
      possible: possible.slice(0, CHILDREN_LIMIT).map(item),
      possibleTotal: possible.length
    });
  }));

  async function openEntry(db, req) {
    const id = idParam(req.params.id, "Combo");
    const { rows } = await db.query(
      "SELECT id::text AS id FROM dv_breeding_list WHERE id = $1 AND user_id = $2 AND moved_at IS NULL",
      [id, req.user.id]
    );
    if (!rows.length) throw httpError(404, "That combo is no longer on your list.");
    return id;
  }

  router.patch("/breeding/:id", route(async (req, res, db) => {
    const id = await openEntry(db, req);
    const sets = [];
    const values = [id, req.user.id];
    if (req.body?.gotIt !== undefined) {
      if (typeof req.body.gotIt !== "boolean") throw httpError(400, "gotIt must be true or false.");
      values.push(req.body.gotIt);
      sets.push(`got_it = $${values.length}`);
    }
    for (const [key, column, label] of [["parentA", "parent_a", "First parent"], ["parentB", "parent_b", "Second parent"]]) {
      if (req.body?.[key] !== undefined) {
        values.push(optionalName(req.body[key], label));
        sets.push(`${column} = $${values.length}`);
      }
    }
    if (!sets.length) throw httpError(400, "Nothing to change.");
    await db.query(`UPDATE dv_breeding_list SET ${sets.join(", ")} WHERE id = $1 AND user_id = $2`, values);
    if (Object.keys(req.body).every((key) => key === "gotIt")) return res.json({ ok: true });
    res.json(await breedingList(db, req));
  }));

  router.delete("/breeding/:id", route(async (req, res, db) => {
    const id = await openEntry(db, req);
    await db.query("DELETE FROM dv_breeding_list WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    res.json(await breedingList(db, req));
  }));

  // Leaving the Breeding page: every "got it" combo moves to My dragons.
  router.post("/breeding/commit", route(async (req, res, db) => {
    const moved = await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        `SELECT b.id, b.dragon_id, (o.dragon_id IS NOT NULL) AS was_owned
         FROM dv_breeding_list b LEFT JOIN dv_owned o ON o.user_id = b.user_id AND o.dragon_id = b.dragon_id
         WHERE b.user_id = $1 AND b.moved_at IS NULL AND b.got_it FOR UPDATE OF b`,
        [req.user.id]
      );
      for (const row of rows) {
        await client.query("INSERT INTO dv_owned (user_id, dragon_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, row.dragon_id]);
        await client.query("UPDATE dv_breeding_list SET moved_at = NOW(), was_owned = $3 WHERE id = $1 AND user_id = $2", [row.id, req.user.id, row.was_owned]);
      }
      return rows.length;
    });
    if (moved) ownedChanged(db, req);
    res.json({ moved });
  }));

  // Undo a move: back on the list (unticked), and un-owned unless you owned it before.
  router.post("/breeding/:id/undo", route(async (req, res, db) => {
    const id = idParam(req.params.id, "Combo");
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        "SELECT dragon_id, was_owned FROM dv_breeding_list WHERE id = $1 AND user_id = $2 AND moved_at IS NOT NULL FOR UPDATE",
        [id, req.user.id]
      );
      if (!rows.length) throw httpError(404, "That move can't be undone any more.");
      const open = await client.query(
        "SELECT 1 FROM dv_breeding_list WHERE user_id = $1 AND dragon_id = $2 AND moved_at IS NULL",
        [req.user.id, rows[0].dragon_id]
      );
      if (open.rows.length) throw httpError(409, "That dragon is already back on your list.");
      await client.query("UPDATE dv_breeding_list SET moved_at = NULL, got_it = FALSE, was_owned = FALSE WHERE id = $1", [id]);
      if (!rows[0].was_owned) {
        await client.query("DELETE FROM dv_owned WHERE user_id = $1 AND dragon_id = $2", [req.user.id, rows[0].dragon_id]);
      }
    });
    ownedChanged(db, req);
    res.json(await breedingList(db, req));
  }));

  // ---- Rift, pathways, available now ----

  router.get("/rift", route(async (req, res, db) => {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    res.json({
      groups: riftGroups(world).map((group) => ({ alignment: group.alignment, dragons: group.dragons.map((dragon) => brief(dragon, player)) }))
    });
  }));

  async function pathwayFor(db, req) {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    const dragon = findDragon(world, req.params.id);
    const tree = buildPathway(dragon.id, world, player);
    return { world, player, dragon, tree, steps: pathwaySteps(tree) };
  }

  router.get("/pathway/:id", route(async (req, res, db) => {
    const { player, dragon, tree, steps } = await pathwayFor(db, req);
    const open = await db.query("SELECT dragon_id::text AS id FROM dv_breeding_list WHERE user_id = $1 AND moved_at IS NULL", [req.user.id]);
    const onList = new Set(open.rows.map((row) => row.id));
    res.json({
      target: brief(dragon, player),
      tree,
      complete: tree.complete,
      steps: steps.map((step) => ({ ...step, onList: onList.has(step.dragonId) }))
    });
  }));

  router.post("/pathway/:id/add", route(async (req, res, db) => {
    const { world, player, dragon, tree, steps } = await pathwayFor(db, req);
    if (!tree.complete) throw httpError(409, "Part of this path can't be finished yet, so it wasn't added.");
    if (!steps.length) throw httpError(400, `You already have everything to breed ${dragon.name}.`);
    const pathKey = `${dragon.id}-${Date.now()}`;
    const result = await withTransaction(db, async (client) => {
      const added = [];
      const skipped = [];
      for (const [index, step] of steps.entries()) {
        const stepDragon = world.dragons.get(step.dragonId);
        const { kind, eventName } = kindFor(stepDragon, player);
        const inserted = await client.query(
          `INSERT INTO dv_breeding_list (user_id, dragon_id, parent_a, parent_b, kind, event_name, path_key, path_step)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (user_id, dragon_id) WHERE moved_at IS NULL DO NOTHING RETURNING id`,
          [req.user.id, step.dragonId, step.parents[0], step.parents[1], kind, eventName, pathKey, index + 1]
        );
        (inserted.rows.length ? added : skipped).push(step.name);
      }
      return { added, skipped };
    });
    res.status(201).json(result);
  }));

  router.get("/available", route(async (req, res, db) => {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    const q = String(req.query.q || "").trim().toLowerCase().slice(0, 60);
    const page = Math.max(1, Math.min(1000, Number.parseInt(req.query.page, 10) || 1));
    const all = availableNow(world, player).filter((item) => !q || item.dragon.name.toLowerCase().includes(q));
    const open = await db.query("SELECT dragon_id::text AS id FROM dv_breeding_list WHERE user_id = $1 AND moved_at IS NULL", [req.user.id]);
    const onList = new Set(open.rows.map((row) => row.id));
    res.json({
      event: eventInfo(player.event),
      total: all.length,
      page,
      pageSize: PAGE_SIZE,
      dragons: all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(({ dragon }) => ({ ...brief(dragon, player), onList: onList.has(dragon.id) }))
    });
  }));

  // ---- Event and settings ----

  router.get("/settings", route(async (req, res, db) => {
    const [event, events, lastImport, count] = await Promise.all([
      loadEvent(db, req.user.id),
      db.query(
        `SELECT id::text AS id, name, to_char(ends_on, 'YYYY-MM-DD') AS ends_on, is_current FROM dv_events
         ORDER BY is_current DESC, ends_on DESC NULLS LAST, name`
      ),
      db.query(
        `SELECT status, source, started_at, finished_at, report, error FROM dv_import_runs
         WHERE status <> 'running' ORDER BY id DESC LIMIT 1`
      ),
      db.query("SELECT COUNT(*)::int AS count FROM dv_dragons WHERE in_wiki")
    ]);
    res.json({
      event: eventInfo(event),
      events: events.rows.map((row) => ({ id: row.id, name: row.name, endsOn: row.ends_on, isCurrent: row.is_current })),
      lastImport: lastImport.rows[0] || null,
      dragons: count.rows[0].count,
      refreshing
    });
  }));

  // { eventId } a wiki event, { name } a typed one, or { none: true }.
  router.put("/event", route(async (req, res, db) => {
    let eventId = null;
    let custom = null;
    if (req.body?.none === true) {
      // no event
    } else if (req.body?.eventId !== undefined) {
      eventId = idParam(req.body.eventId, "Event");
      const { rows } = await db.query("SELECT 1 FROM dv_events WHERE id = $1", [eventId]);
      if (!rows.length) throw httpError(404, "That event isn't in the list any more.");
    } else {
      custom = optionalName(req.body?.name, "Event name");
      if (!custom) throw httpError(400, "Pick an event, type a name, or choose No event.");
      // A typed name that matches a wiki event uses the wiki event (with its dragons).
      const { rows } = await db.query("SELECT id::text AS id FROM dv_events WHERE lower(name) = lower($1)", [custom]);
      if (rows.length) [eventId, custom] = [rows[0].id, null];
    }
    await db.query(
      `INSERT INTO dv_user_state (user_id, event_id, custom_event, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (user_id) DO UPDATE SET event_id = EXCLUDED.event_id, custom_event = EXCLUDED.custom_event, updated_at = NOW()`,
      [req.user.id, eventId, custom]
    );
    res.json({ event: eventInfo(await loadEvent(db, req.user.id)) });
  }));

  // ---- Checklist sheet (column A of DRAGONVALE_SHEET_ID) ----

  router.get("/checklist", route(async (req, res, db) => {
    const state = await loadChecklistState(db, req.user.id);
    res.json({
      configured: checklistSheets.configured,
      sheetUrl: checklistSheets.configured ? `https://docs.google.com/spreadsheets/d/${encodeURIComponent(checklistSheets.spreadsheetId)}/edit` : null,
      confirmedAt: state?.confirmed_at || null,
      importedAt: state?.imported_at || null,
      lastSyncAt: state?.last_sync_at || null,
      lastError: state?.last_error || null,
      lastResult: state?.last_result || null
    });
  }));

  // Dry run: what a sync would write. Writes nothing.
  router.post("/checklist/preview", route(async (req, res, db) => {
    res.json(await previewChecklist({ database: db, sheets: checklistSheets, userId: req.user.id, fixes: checklistFixes() }));
  }));

  // { confirm: true } applies the first sync after its preview; later syncs need nothing.
  router.post("/checklist/sync", route(async (req, res, db) => {
    res.json(await queueChecklistSync({
      database: db, sheets: checklistSheets, userId: req.user.id, confirm: req.body?.confirm === true, fixes: checklistFixes()
    }));
  }));

  router.post("/checklist/import/preview", route(async (req, res, db) => {
    res.json(await previewImport({ database: db, sheets: checklistSheets, userId: req.user.id, fixes: checklistFixes() }));
  }));

  // { dragonIds } from the preview: those still ticked in the sheet become owned.
  router.post("/checklist/import", route(async (req, res, db) => {
    const ids = req.body?.dragonIds;
    if (!Array.isArray(ids) || ids.length > 5000) throw httpError(400, "dragonIds must be a list.");
    const result = await applyImport({
      database: db, sheets: checklistSheets, userId: req.user.id, dragonIds: ids.map((id) => idParam(id)), fixes: checklistFixes()
    });
    if (result.added.length) ownedChanged(db, req);
    res.json(result);
  }));

  router.post("/refresh", route(async (req, res, db) => {
    if (refreshing) throw httpError(409, "A refresh is already running.");
    const recent = await db.query(
      "SELECT started_at FROM dv_import_runs WHERE status IN ('running', 'ok') AND source = 'wiki' AND started_at > NOW() - make_interval(secs => $1) LIMIT 1",
      [REFRESH_GAP_MS / 1000]
    );
    if (recent.rows.length) throw httpError(429, "The wiki was refreshed in the last 5 minutes. Try again in a few minutes.");
    refreshing = true;
    try {
      const result = await runImport({ ...importOptions, database: db, fetchImpl, base: wikiBase });
      cache = { version: null, world: null };
      if (!result.ok) throw httpError(502, `Refresh failed: ${result.error} Nothing was changed.`);
      res.json(result);
    } finally {
      refreshing = false;
    }
  }));

  return router;
}

module.exports = { createRouter };
