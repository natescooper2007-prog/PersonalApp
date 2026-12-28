// API routes for DragonVale, mounted at /api/dragonvale behind login.
// Shared wiki facts live in the dv_* tables (no user_id); owned dragons, the
// breeding list and the event setting are per user. Breeding conditions are
// only worked out for a dragon's detail page, when adding it to the breeding
// list, and for Pathways and Available now (which exist to show them).
const crypto = require("node:crypto");
const express = require("express");
const { withTransaction } = require("../../core/courses");
const { loadNameFixes, runImport } = require("../../core/dragonvale-import");
const { WikiError, findWikiDragon, wikiPageUrl, wikiSearchUrl } = require("../../core/dragonvale-wiki");
const { TRAITS, canHaveTrait, classify, possibleTraits, riftBoard } = require("../../core/dragonvale-rift");
const { ASSUMPTIONS, CAVES, caveFor, outcomes, percent, pickPairs, scorePair } = require("../../core/dragonvale-odds");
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
const { createConnections } = require("../../core/connections");
const {
  availabilityOf,
  availableNow,
  buildPathway,
  childrenOf,
  describeHint,
  isBuyable,
  isRiftOnly,
  oddsContext,
  pathwaySteps,
  riftGroups,
  suggestPair,
  suggestPairs
} = require("../../core/dragonvale-breeding");

const PAGE_SIZE = 50;
const CHILDREN_LIMIT = 100;
const SEARCH_LIMIT = 60;
const REFRESH_GAP_MS = 5 * 60 * 1000;
const RECENT_MOVE_HOURS = 24;
const FILTERS = new Set(["all", "owned", "missing", "favorites"]);
const WIKI_MISS_MS = 10 * 60 * 1000;
const MAX_RIFT_ROWS = 2000;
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
// checklistSheets (tests): one checklist client for everyone instead of each person's
// saved sheet; checklistOptions (tests): { fixesPath, delayMs } for core/dragonvale-checklist.js.
function createRouter({
  database, fetchImpl, wikiBase, importOptions = {}, checklistSheets = null, checklistOptions = {},
  connections = database ? createConnections({ database }) : null
} = {}) {
  const router = express.Router();
  const checklistFixes = () => loadChecklistFixes(checklistOptions.fixesPath);
  const unconfiguredChecklist = createChecklistSheets("");
  const savedChecklist = connections
    ? connections.perUser("dragonvale_sheet", (connection) => createChecklistSheets(connection.config.sheetId))
    : async () => null;
  // The person's own checklist sheet (Settings → Connections), or an unconfigured client.
  const checklistFor = async (userId) => checklistSheets || await savedChecklist(userId) || unconfiguredChecklist;
  // After owned dragons change: a debounced sync (skipped until the first one is confirmed).
  // Not while the Checklist sheet feature is off for this person.
  const checklistOn = async (req) => !req.features || (await req.features()).on.has("dragonvale.checklist");
  const ownedChanged = (db, req) => checklistOn(req).then((on) => on ? checklistFor(req.user.id) : null).then((sheets) => sheets && scheduleChecklistSync({
    database: db, sheets, userId: req.user.id, fixes: checklistFixes(), delayMs: checklistOptions.delayMs
  })).catch((error) => console.error("DragonVale checklist sync failed:", error.message));
  // Shared facts, reloaded only after an import (by this server or `npm run dv:import`).
  let cache = { version: null, world: null };
  let refreshing = false;

  async function loadWorld(db) {
    const { rows } = await db.query("SELECT COALESCE(MAX(id), 0)::text AS version FROM dv_import_runs WHERE status = 'ok'");
    if (cache.world && cache.version === rows[0].version) return cache.world;
    const [dragons, hints, odds] = await Promise.all([
      db.query(`SELECT id::text AS id, name, wiki_order, rarity, elements, breeding_elements, tags, breeding_seconds,
                  is_limited, buy_currency, in_wiki, wiki_title, alias, traits
                FROM dv_dragons`),
      db.query(`SELECT dragon_id::text AS dragon_id, required_dragons, required_elements, both_parents_elements, minimum_elements,
                  any_pair, required_traits, required_dragon_traits, rift_alignment, required_cave, required_clone_cave,
                  required_weather, required_time, required_artifacts, required_decorations, is_evolution, prerequisites
                FROM dv_breeding_hints`),
      db.query("SELECT dragon_id::text AS dragon_id, breed, clone_single, clone_double FROM dv_breeding_odds")
    ]);
    const numbers = (values) => (values || []).map(Number).filter((n) => Number.isFinite(n));
    const caveOdds = (value) => Object.fromEntries(Object.entries(value || {}).map(([cave, n]) => [cave, Number(n)]).filter(([, n]) => Number.isFinite(n)));
    const world = {
      dragons: new Map(dragons.rows.map((row) => [row.id, { ...row, elements: row.elements || [] }])),
      byName: new Map(dragons.rows.map((row) => [row.name, { ...row, elements: row.elements || [] }])),
      hints: new Map(hints.rows.map((row) => [row.dragon_id, row])),
      odds: new Map(odds.rows.map((row) => [row.dragon_id, { breed: numbers(row.breed), cloneSingle: caveOdds(row.clone_single), cloneDouble: caveOdds(row.clone_double) }]))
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
    const [owned, limited, event, favorites] = await Promise.all([
      db.query("SELECT dragon_id::text AS id FROM dv_owned WHERE user_id = $1", [req.user.id]),
      db.query("SELECT dragon_id::text AS id, to_char(ends_on, 'YYYY-MM-DD') AS ends_on FROM dv_limited"),
      loadEvent(db, req.user.id),
      db.query("SELECT dragon_id::text AS id FROM dv_favorites WHERE user_id = $1", [req.user.id])
    ]);
    return {
      owned: new Set(owned.rows.map((row) => row.id)),
      favorites: new Set(favorites.rows.map((row) => row.id)),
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
    favorite: player.favorites.has(dragon.id),
    availability: availabilityInfo(availabilityOf(dragon, player))
  });

  // Favorites first, keeping the list's own order otherwise.
  const favoritesFirst = (items, isFavorite = (item) => item.favorite) =>
    items.map((item, index) => [item, index]).sort(([a, i], [b, j]) => Number(isFavorite(b)) - Number(isFavorite(a)) || i - j).map(([item]) => item);

  function findDragon(world, rawId) {
    const dragon = world.dragons.get(idParam(rawId));
    if (!dragon) throw httpError(404, "That dragon isn't in the database. Try Refresh from wiki.");
    return dragon;
  }

  // Odds results per user, kept until anything they depend on changes: the wiki
  // import, owned dragons, your rift dragons, favorites, the event or the date.
  const MAX_MEMO = 300;
  const memo = new Map();
  const digest = (value) => crypto.createHash("sha1").update(value).digest("hex").slice(0, 16);
  function playerKey(req, player, extra = "") {
    const event = player.event ? `${player.event.id || ""}:${player.event.name}` : "-";
    return digest([cache.version, req.user.id, [...player.owned].sort().join(","), [...(player.favorites || [])].sort().join(","), event, player.today, extra].join("|"));
  }
  function remember(key, compute) {
    if (memo.has(key)) {
      const value = memo.get(key);
      memo.delete(key);
      memo.set(key, value);
      return value;
    }
    const value = compute();
    memo.set(key, value);
    if (memo.size > MAX_MEMO) memo.delete(memo.keys().next().value);
    return value;
  }

  // A scored pair (core/dragonvale-odds.js) -> what the pages show.
  const pairJson = (pair, world) => pair && {
    parents: pair.parents.map((parent) => ({
      id: parent.id, name: parent.name, trait: parent.trait, owned: parent.owned, buyable: isBuyable(world.dragons.get(parent.id))
    })),
    chance: pair.chance,
    percent: percent(pair.chance),
    extra: pair.extra,
    cave: pair.cave,
    need: pair.parents.filter((parent) => !parent.ready).map((parent) => `${parent.name}${parent.trait ? ` · ${parent.trait}` : ""}`)
  };

  // What the detail page and the breeding list show for a dragon's combo: the best
  // pair by the odds model, the best with what you own, and a few other options.
  function comboFor(dragon, world, player, req) {
    const described = describeHint(world.hints.get(dragon.id));
    const pairs = !described.breedable ? []
      : req ? remember(`${playerKey(req, player)}|combo|${dragon.id}`, () => suggestPairs(dragon, world, player, { limit: 12 }))
        : suggestPairs(dragon, world, player, { limit: 12 });
    const pair = pairs[0] || null;
    const picked = pickPairs(pairs.map((item) => item.odds));
    return {
      lines: described.lines,
      breedable: described.breedable,
      suggestion: pair && {
        parents: pair.parents.map((parent) => ({
          id: parent.id,
          name: parent.name,
          owned: player.owned.has(parent.id),
          buyable: isBuyable(parent)
        })),
        chance: pair.odds.chance,
        percent: percent(pair.odds.chance)
      },
      odds: pair ? {
        chance: picked.chance,
        percent: percent(picked.chance),
        best: pairJson(picked.best, world),
        bestOwned: pairJson(picked.bestOwned, world),
        others: picked.others.map((item) => pairJson(item, world)),
        assumptions: ASSUMPTIONS
      } : null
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
    const dragons = favoritesFirst(all.filter((dragon) => filter === "all" ||
      (filter === "favorites" ? dragon.favorite : (filter === "owned") === dragon.owned)));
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
    // No search text: nothing, except Favorites (then every favorite).
    if (!q && filter !== "favorites") return res.json({ q, dragons: [] });
    const pattern = `%${q.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const { rows } = await db.query(
      `SELECT d.id::text AS id, array_agg(s.name ORDER BY s.position) AS sections
       FROM dv_dragons d
       JOIN dv_section_dragons sd ON sd.dragon_id = d.id
       JOIN dv_sections s ON s.id = sd.section_id
       LEFT JOIN dv_owned o ON o.dragon_id = d.id AND o.user_id = $2
       WHERE lower(d.name) LIKE $1
         AND ($3 = 'all' OR ($3 = 'favorites' AND EXISTS (SELECT 1 FROM dv_favorites f WHERE f.user_id = $2 AND f.dragon_id = d.id))
              OR ($3 IN ('owned', 'missing') AND ($3 = 'owned') = (o.dragon_id IS NOT NULL)))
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
      dragons: favoritesFirst(rows.map((row) => ({ ...brief(world.dragons.get(row.id), player), sections: row.sections })))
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
      combo: comboFor(dragon, world, player, req),
      rift: await riftDetail(db, req, world, player, dragon),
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
        favorite: player.favorites.has(dragon.id),
        lines: describeHint(world.hints.get(dragon.id)).lines,
        odds: typedPairOdds(dragon, row.parent_a, row.parent_b, world, player)
      };
    };
    const rows = favoritesFirst(open.rows.filter((row) => world.dragons.has(row.dragon_id)).map(entry));
    return {
      event: eventInfo(player.event),
      eventCombos: current ? rows.filter((row) => row.kind === "event" && row.eventName === current) : [],
      permanentCombos: rows.filter((row) => row.kind === "permanent"),
      otherEventCombos: rows.filter((row) => row.kind === "event" && row.eventName !== current),
      recentlyMoved: moved.rows.filter((row) => world.dragons.has(row.dragon_id))
        .map((row) => ({ id: row.id, dragon: { id: row.dragon_id, name: world.dragons.get(row.dragon_id).name }, movedAt: row.moved_at }))
    };
  }

  // The parents typed on the breeding list -> the chance for that pair, when both
  // are dragons the app knows and the pair can hatch the target (traits taken as needed).
  function typedPairOdds(dragon, a, b, world, player) {
    const parents = [a, b].map((name) => (name ? world.byName.get(name) : null));
    if (!parents[0] || !parents[1]) return null;
    const hint = world.hints.get(dragon.id);
    const needsTraits = Boolean(hint && (hint.required_traits.length || hint.required_dragon_traits.length));
    const score = scorePair(dragon, parents.map((parent) => ({ dragon: parent, trait: null, owned: player.owned.has(parent.id) })),
      oddsContext(world, player), { detail: false, trusted: needsTraits });
    return score ? { a: parents[0].id, b: parents[1].id, chance: score.chance, percent: percent(score.chance), cave: score.cave } : { a: parents[0].id, b: parents[1].id, invalid: true };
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

  // Two typed parents -> what they can hatch now, by the wiki's Breeding Sandbox rules
  // (childrenOf uses the odds module), with each one's wiki chance as an estimate.
  // The breeding page picks the first "exact" child (the wiki names these parents),
  // else lists "possible". cannotBreed: the two can't breed together (Fire + Cold).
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
    const { exact, possible, exactNotNow, cannotBreed } = remember(`${playerKey(req, player)}|children|${a.id}|${b.id}`,
      () => childrenOf(a, b, world, player));
    const onList = new Set((await db.query(
      "SELECT dragon_id::text AS id FROM dv_breeding_list WHERE user_id = $1 AND moved_at IS NULL",
      [req.user.id]
    )).rows.map((row) => row.id));
    const item = ({ dragon, odds, cave, parent, notes }) => ({
      ...brief(dragon, player),
      onList: onList.has(dragon.id),
      lines: describeHint(world.hints.get(dragon.id)).lines,
      chance: odds,
      percent: percent(odds),
      cave,
      parent,
      notes
    });
    res.json({
      parents: [a, b].map((dragon) => brief(dragon, player)),
      exact: exact.map(item),
      exactNotNow: exactNotNow.map(({ dragon, availability }) => ({ id: dragon.id, name: dragon.name, label: availability.label })),
      possible: possible.slice(0, CHILDREN_LIMIT).map(item),
      possibleTotal: possible.length,
      cannotBreed,
      assumptions: ASSUMPTIONS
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

  // ---- Rift: your rift dragons (with traits), the board, Got it, favorites ----

  // Your rift dragons with their world dragon objects (for core/dragonvale-rift.js).
  async function loadInventory(db, userId, world) {
    const { rows } = await db.query(
      "SELECT id::text AS id, dragon_id::text AS dragon_id, trait, count FROM dv_rift_dragons WHERE user_id = $1",
      [userId]
    );
    return rows.filter((row) => world.dragons.has(row.dragon_id))
      .map((row) => ({ id: row.id, dragon: world.dragons.get(row.dragon_id), trait: row.trait, count: row.count }))
      .sort((a, b) => byName(a.dragon, b.dragon) || String(a.trait || "").localeCompare(String(b.trait || "")));
  }

  const inventoryJson = (entry) => ({
    id: entry.id,
    dragon: { id: entry.dragon.id, name: entry.dragon.name, elements: entry.dragon.elements },
    trait: entry.trait,
    count: entry.count,
    traits: possibleTraits(entry.dragon)
  });

  // The detail page: what it needs in the Rift and which of yours fit; and how many you have there.
  async function riftDetail(db, req, world, player, dragon) {
    const inventory = await loadInventory(db, req.user.id, world);
    const hint = world.hints.get(dragon.id);
    const riftOnly = isRiftOnly(dragon, hint);
    const needsTraits = Boolean(hint && (hint.required_traits.length || hint.required_dragon_traits.length));
    return {
      traits: possibleTraits(dragon),
      inRift: inventory.filter((entry) => entry.dragon.id === dragon.id).map((entry) => ({ id: entry.id, trait: entry.trait, count: entry.count })),
      card: riftOnly || needsTraits ? classify(dragon, world, inventory, player) : null
    };
  }

  // A typed name -> a dragon in the database: the name, the reviewed name fixes,
  // "X Dragon", or an alias only one dragon has. -> dragon or null.
  function resolveName(world, raw) {
    const name = String(raw || "").replace(/\s+/g, " ").trim();
    const key = name.toLowerCase();
    if (!key) return null;
    const byLower = new Map([...world.dragons.values()].map((dragon) => [dragon.name.toLowerCase(), dragon]));
    const fixes = loadNameFixes(importOptions.fixesPath);
    const fixed = [...fixes].find(([from]) => from.toLowerCase() === key)?.[1];
    const direct = byLower.get(key) || (fixed && byLower.get(fixed.toLowerCase())) || byLower.get(key.replace(/ dragon$/, ""));
    if (direct) return direct;
    const aliased = [...world.dragons.values()].filter((dragon) => dragon.alias && dragon.alias.toLowerCase() === key);
    return aliased.length === 1 ? aliased[0] : null;
  }

  // A name the database doesn't have: look for it in the wiki's dragon list; if it's
  // there, import the wiki (so its facts and hints come in too). Otherwise: unable to save.
  const wikiMisses = new Map();
  async function dragonFromName(db, raw) {
    let world = await loadWorld(db);
    const found = resolveName(world, raw);
    if (found) return found;
    const name = String(raw || "").replace(/\s+/g, " ").trim();
    if (!name) throw httpError(400, "Type a dragon's name.");
    if (name.length > 120) throw httpError(400, "A dragon name can be up to 120 characters.");
    const key = name.toLowerCase();
    const missedAt = wikiMisses.get(key);
    if (missedAt && Date.now() - missedAt < WIKI_MISS_MS) throw httpError(404, `Unable to save: the DragonVale wiki has no dragon called “${name}”.`);
    let wikiName;
    try {
      wikiName = await findWikiDragon(name, { fetchImpl, base: wikiBase });
    } catch (error) {
      if (error instanceof WikiError) throw httpError(424, `Unable to save: the DragonVale wiki couldn't be reached to look up “${name}”. Try again in a minute.`);
      throw error;
    }
    if (!wikiName) {
      wikiMisses.set(key, Date.now());
      throw httpError(404, `Unable to save: the DragonVale wiki has no dragon called “${name}”.`);
    }
    if (refreshing) throw httpError(409, "A wiki refresh is running. Try again when it's done.");
    refreshing = true;
    try {
      const result = await runImport({ ...importOptions, database: db, fetchImpl, base: wikiBase });
      cache = { version: null, world: null };
      if (!result.ok) throw httpError(424, `Unable to save: ${wikiName} is on the wiki, but importing it failed (${result.error}).`);
    } finally {
      refreshing = false;
    }
    world = await loadWorld(db);
    const imported = resolveName(world, wikiName);
    if (!imported) throw httpError(424, `Unable to save: ${wikiName} is on the wiki, but it didn't come in with the import.`);
    return imported;
  }

  function traitParam(value, dragon, { required = false } = {}) {
    const traits = possibleTraits(dragon);
    if (value === undefined || value === null || value === "" || value === "none") {
      if (required && traits.length === 1) return traits[0];
      if (required && traits.length) throw httpError(400, `Pick the trait your ${dragon.name} came out with.`);
      return null;
    }
    if (!TRAITS.includes(value)) throw httpError(400, "That isn't a trait.");
    if (!canHaveTrait(dragon, value)) {
      throw httpError(400, traits.length ? `${dragon.name} can't have the ${value} trait (it can have ${traits.length === TRAITS.length ? "any trait" : traits.join(", ")}).` : `${dragon.name} has no traits.`);
    }
    return value;
  }

  function countParam(value, fallback = 1) {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < 1 || value > 999) throw httpError(400, "Count must be a whole number from 1 to 999.");
    return value;
  }

  async function markOwned(db, req, dragonId) {
    const { rowCount } = await db.query("INSERT INTO dv_owned (user_id, dragon_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, dragonId]);
    if (rowCount) ownedChanged(db, req);
    return rowCount > 0;
  }

  async function addToRift(db, userId, dragonId, trait, count) {
    const { rows } = await db.query(
      `INSERT INTO dv_rift_dragons (user_id, dragon_id, trait, count) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, dragon_id, COALESCE(trait, '')) DO UPDATE
         SET count = LEAST(dv_rift_dragons.count + EXCLUDED.count, 999), updated_at = NOW()
       RETURNING id::text AS id`,
      [userId, dragonId, trait, count]
    );
    return rows[0].id;
  }

  const inventoryKey = (inventory) => inventory.map((entry) => `${entry.dragon.id}:${entry.trait || ""}:${entry.count}`).join(",");

  router.get("/rift", route(async (req, res, db) => {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    const inventory = await loadInventory(db, req.user.id, world);
    const board = remember(`${playerKey(req, player, inventoryKey(inventory))}|rift`, () => riftBoard(world, inventory, player));
    res.json({ ...board, inventory: inventory.reduce((sum, entry) => sum + entry.count, 0), assumptions: ASSUMPTIONS });
  }));

  router.get("/rift/mine", route(async (req, res, db) => {
    const world = await loadWorld(db);
    const inventory = await loadInventory(db, req.user.id, world);
    res.json({ dragons: inventory.map(inventoryJson), traits: TRAITS });
  }));

  // A name typed on My rift dragons -> the dragon and the traits it can have (database only).
  router.get("/rift/dragon", route(async (req, res, db) => {
    const dragon = resolveName(await loadWorld(db), req.query.name);
    if (!dragon) return res.json({ dragon: null });
    return res.json({ dragon: { id: dragon.id, name: dragon.name, elements: dragon.elements, traits: possibleTraits(dragon) } });
  }));

  // { name | dragonId, trait (null = no trait), count }: adds to your Rift and marks it owned.
  router.post("/rift/mine", route(async (req, res, db) => {
    const body = req.body || {};
    const dragon = body.dragonId !== undefined ? findDragon(await loadWorld(db), body.dragonId) : await dragonFromName(db, body.name);
    const trait = traitParam(body.trait, dragon);
    const count = countParam(body.count);
    const total = await db.query("SELECT COUNT(*)::int AS n FROM dv_rift_dragons WHERE user_id = $1", [req.user.id]);
    if (total.rows[0].n >= MAX_RIFT_ROWS) throw httpError(400, `Up to ${MAX_RIFT_ROWS} rift entries.`);
    const id = await addToRift(db, req.user.id, dragon.id, trait, count);
    await markOwned(db, req, dragon.id);
    const world = await loadWorld(db);
    const inventory = await loadInventory(db, req.user.id, world);
    res.status(201).json({ added: { id, name: dragon.name, trait }, dragons: inventory.map(inventoryJson) });
  }));

  // { count?, trait? }: fix a count or a trait typed wrong (merges with a row that already has that trait).
  router.patch("/rift/mine/:id", route(async (req, res, db) => {
    const id = idParam(req.params.id, "Rift dragon");
    const world = await loadWorld(db);
    const { rows } = await db.query("SELECT dragon_id::text AS dragon_id, trait, count FROM dv_rift_dragons WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    if (!rows.length) throw httpError(404, "That rift dragon isn't in your list anymore.");
    const dragon = findDragon(world, rows[0].dragon_id);
    const count = countParam(req.body?.count, rows[0].count);
    const trait = req.body?.trait === undefined ? rows[0].trait : traitParam(req.body.trait, dragon);
    await withTransaction(db, async (client) => {
      if (trait !== rows[0].trait) {
        const same = await client.query(
          "SELECT id FROM dv_rift_dragons WHERE user_id = $1 AND dragon_id = $2 AND COALESCE(trait, '') = COALESCE($3, '') AND id <> $4",
          [req.user.id, dragon.id, trait, id]
        );
        if (same.rows.length) {
          await client.query("UPDATE dv_rift_dragons SET count = LEAST(count + $2, 999), updated_at = NOW() WHERE id = $1", [same.rows[0].id, count]);
          await client.query("DELETE FROM dv_rift_dragons WHERE id = $1 AND user_id = $2", [id, req.user.id]);
          return;
        }
      }
      await client.query("UPDATE dv_rift_dragons SET count = $3, trait = $4, updated_at = NOW() WHERE id = $1 AND user_id = $2", [id, req.user.id, count, trait]);
    });
    const inventory = await loadInventory(db, req.user.id, await loadWorld(db));
    res.json({ dragons: inventory.map(inventoryJson) });
  }));

  // Removing from your Rift never un-owns the dragon.
  router.delete("/rift/mine/:id", route(async (req, res, db) => {
    const id = idParam(req.params.id, "Rift dragon");
    const { rowCount } = await db.query("DELETE FROM dv_rift_dragons WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    if (!rowCount) throw httpError(404, "That rift dragon isn't in your list anymore.");
    const inventory = await loadInventory(db, req.user.id, await loadWorld(db));
    res.json({ dragons: inventory.map(inventoryJson) });
  }));

  // { dragonId, trait }: bred it. Adds one to your Rift with that trait and marks it owned.
  router.post("/rift/got", route(async (req, res, db) => {
    const dragon = findDragon(await loadWorld(db), req.body?.dragonId);
    const trait = traitParam(req.body?.trait, dragon, { required: true });
    const wasOwned = (await db.query("SELECT 1 FROM dv_owned WHERE user_id = $1 AND dragon_id = $2", [req.user.id, dragon.id])).rows.length > 0;
    const gotId = await withTransaction(db, async (client) => {
      await addToRift(client, req.user.id, dragon.id, trait, 1);
      await client.query("INSERT INTO dv_owned (user_id, dragon_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, dragon.id]);
      const { rows } = await client.query(
        "INSERT INTO dv_rift_got (user_id, dragon_id, trait, was_owned) VALUES ($1, $2, $3, $4) RETURNING id::text AS id",
        [req.user.id, dragon.id, trait, wasOwned]
      );
      return rows[0].id;
    });
    if (!wasOwned) ownedChanged(db, req);
    res.status(201).json({ gotId, name: dragon.name, trait });
  }));

  // Undo a Got it: one fewer in your Rift, and not owned unless it was before.
  router.post("/rift/got/:id/undo", route(async (req, res, db) => {
    const id = idParam(req.params.id, "Got it");
    let unowned = false;
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        "SELECT dragon_id, trait, was_owned FROM dv_rift_got WHERE id = $1 AND user_id = $2 AND undone_at IS NULL FOR UPDATE",
        [id, req.user.id]
      );
      if (!rows.length) throw httpError(404, "That can't be undone anymore.");
      const got = rows[0];
      const entry = await client.query(
        "SELECT id, count FROM dv_rift_dragons WHERE user_id = $1 AND dragon_id = $2 AND COALESCE(trait, '') = COALESCE($3, '') FOR UPDATE",
        [req.user.id, got.dragon_id, got.trait]
      );
      if (entry.rows.length && entry.rows[0].count > 1) {
        await client.query("UPDATE dv_rift_dragons SET count = count - 1, updated_at = NOW() WHERE id = $1", [entry.rows[0].id]);
      } else if (entry.rows.length) {
        await client.query("DELETE FROM dv_rift_dragons WHERE id = $1", [entry.rows[0].id]);
      }
      if (!got.was_owned) {
        const left = await client.query("SELECT 1 FROM dv_rift_dragons WHERE user_id = $1 AND dragon_id = $2", [req.user.id, got.dragon_id]);
        if (!left.rows.length) {
          await client.query("DELETE FROM dv_owned WHERE user_id = $1 AND dragon_id = $2", [req.user.id, got.dragon_id]);
          unowned = true;
        }
      }
      await client.query("UPDATE dv_rift_got SET undone_at = NOW() WHERE id = $1", [id]);
    });
    if (unowned) ownedChanged(db, req);
    res.json({ ok: true });
  }));

  // What a pair can hatch: ?a=<id>&b=<id>[&ta=<trait>&tb=<trait>][&target=<id>|&cave=Normal|Rift|Coop].
  // Results with the wiki's odds (rarest chance first), then those it gives no odds for.
  router.get("/outcomes", route(async (req, res, db) => {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    const a = findDragon(world, req.query.a);
    const b = findDragon(world, req.query.b);
    const trait = (value, dragon) => (value && TRAITS.includes(value) && canHaveTrait(dragon, value) ? value : null);
    const parents = [{ dragon: a, trait: trait(req.query.ta, a) }, { dragon: b, trait: trait(req.query.tb, b) }];
    const target = req.query.target ? findDragon(world, req.query.target) : null;
    const cave = Object.values(CAVES).includes(req.query.cave) ? req.query.cave
      : target ? caveFor(target, world.hints.get(target.id)) : CAVES.Normal;
    const list = remember(`${playerKey(req, player)}|outcomes|${a.id}:${parents[0].trait}|${b.id}:${parents[1].trait}|${cave}`,
      () => outcomes(parents, { ...oddsContext(world, player), cave }));
    const withOdds = list.filter((item) => item.odds !== null);
    const without = list.filter((item) => item.odds === null);
    const targetResult = target ? list.find((item) => item.id === target.id) : null;
    res.json({
      parents: parents.map((parent) => ({ id: parent.dragon.id, name: parent.dragon.name, trait: parent.trait })),
      cave,
      target: target ? { id: target.id, name: target.name, possible: Boolean(targetResult), chance: targetResult?.odds ?? null, percent: percent(targetResult?.odds ?? null) } : null,
      results: withOdds.slice(0, 40).map((item) => ({ ...item, percent: percent(item.odds), owned: player.owned.has(item.id) })),
      moreWithOdds: Math.max(0, withOdds.length - 40),
      noOdds: without.slice(0, 40).map((item) => ({ id: item.id, name: item.name, rarity: item.rarity, parent: item.parent, notes: item.notes })),
      moreNoOdds: Math.max(0, without.length - 40),
      assumptions: ASSUMPTIONS
    });
  }));

  router.put("/favorites/:id", route(async (req, res, db) => {
    const dragon = findDragon(await loadWorld(db), req.params.id);
    if (typeof req.body?.favorite !== "boolean") throw httpError(400, "favorite must be true or false.");
    if (req.body.favorite) {
      await db.query("INSERT INTO dv_favorites (user_id, dragon_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, dragon.id]);
    } else {
      await db.query("DELETE FROM dv_favorites WHERE user_id = $1 AND dragon_id = $2", [req.user.id, dragon.id]);
    }
    res.json({ id: dragon.id, favorite: req.body.favorite });
  }));

  async function pathwayFor(db, req) {
    const [world, player] = await Promise.all([loadWorld(db), loadPlayer(db, req)]);
    const dragon = findDragon(world, req.params.id);
    const tree = remember(`${playerKey(req, player)}|path|${dragon.id}`, () => buildPathway(dragon.id, world, player));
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
      steps: steps.map((step) => ({ ...step, percent: percent(step.chance), onList: onList.has(step.dragonId) })),
      assumptions: ASSUMPTIONS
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
    const onlyFavorites = req.query.favorites === "1";
    const all = favoritesFirst(
      availableNow(world, player).filter((item) => (!q || item.dragon.name.toLowerCase().includes(q)) && (!onlyFavorites || player.favorites.has(item.dragon.id))),
      (item) => player.favorites.has(item.dragon.id)
    );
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

  // ---- Checklist sheet (column A of the person's own checklist sheet) ----

  router.get("/checklist", route(async (req, res, db) => {
    const checklistSheets = await checklistFor(req.user.id);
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
    res.json(await previewChecklist({ database: db, sheets: await checklistFor(req.user.id), userId: req.user.id, fixes: checklistFixes() }));
  }));

  // { confirm: true } applies the first sync after its preview; later syncs need nothing.
  router.post("/checklist/sync", route(async (req, res, db) => {
    res.json(await queueChecklistSync({
      database: db, sheets: await checklistFor(req.user.id), userId: req.user.id, confirm: req.body?.confirm === true, fixes: checklistFixes()
    }));
  }));

  router.post("/checklist/import/preview", route(async (req, res, db) => {
    res.json(await previewImport({ database: db, sheets: await checklistFor(req.user.id), userId: req.user.id, fixes: checklistFixes() }));
  }));

  // { dragonIds } from the preview: those still ticked in the sheet become owned.
  router.post("/checklist/import", route(async (req, res, db) => {
    const ids = req.body?.dragonIds;
    if (!Array.isArray(ids) || ids.length > 5000) throw httpError(400, "dragonIds must be a list.");
    const result = await applyImport({
      database: db, sheets: await checklistFor(req.user.id), userId: req.user.id, dragonIds: ids.map((id) => idParam(id)), fixes: checklistFixes()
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
