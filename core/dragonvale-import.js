// DragonVale import: turns the wiki's four data files into facts, checks the
// Dragonarium sections against data/dragonarium-sections.csv (your sheet) and
// stores everything in one transaction. Facts only: no descriptions, flavour
// text ("Goal"), prices or images. Wiki pages are linked, not copied.
// Mismatched names are reported, never guessed; the only mapping is the
// reviewed data/dragonvale-name-fixes.json.
const fs = require("node:fs");
const path = require("node:path");
const { withTransaction } = require("./courses");
const { existingTitles, fetchWikiData } = require("./dragonvale-wiki");

const DATA_DIR = path.join(__dirname, "..", "data");
const SHEET_PATH = path.join(DATA_DIR, "dragonarium-sections.csv");
const FIXES_PATH = path.join(DATA_DIR, "dragonvale-name-fixes.json");
const SECTION_FIXES_PATH = path.join(DATA_DIR, "dragonarium-section-fixes.json");
const IMPORT_LOCK = 751904215;
const CATEGORIES = ["elemental", "epic", "special"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

// Hint keys stored in their own columns; any other key except prices goes to extra.
const HINT_KEYS = {
  RequiredDragons: "required_dragons",
  RequiredElements: "required_elements",
  RequiredElementsForBothParents: "both_parents_elements",
  MinimumRequiredElements: "minimum_elements",
  Any: "any_pair",
  RequiredTraits: "required_traits",
  RequiredDragonTraits: "required_dragon_traits",
  RiftAlignment: "rift_alignment",
  RequiredCave: "required_cave",
  RequiredCloneCave: "required_clone_cave",
  RequiredWeather: "required_weather",
  RequiredTime: "required_time",
  RequiredArtifacts: "required_artifacts",
  RequiredDecorations: "required_decorations",
  IsEvolution: "is_evolution",
  Prerequisites: "prerequisites"
};
const IGNORED_HINT_KEYS = new Set(["BuyPrice", "BuyPriceType"]);

// ---- Small parsers ----

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const source = String(text).replace(/^\uFEFF/, "");
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === "\"" && source[i + 1] === "\"") { cell += "\""; i += 1; }
      else if (ch === "\"") quoted = false;
      else cell += ch;
    } else if (ch === "\"") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[i + 1] === "\n") i += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((value) => value.trim()));
}

// The sheet: Dragon, Section, Category -> Map(section -> { category, dragons[] }) in sheet order.
function readSheet(text) {
  const [header, ...rows] = parseCsv(text);
  const index = (name) => header.findIndex((value) => value.trim().toLowerCase() === name);
  const [dragonAt, sectionAt, categoryAt] = [index("dragon"), index("section"), index("category")];
  if (dragonAt < 0 || sectionAt < 0) throw new Error("The Dragonarium sheet needs Dragon and Section columns.");
  const sections = new Map();
  for (const row of rows) {
    const dragon = (row[dragonAt] || "").trim();
    const section = (row[sectionAt] || "").trim();
    if (!dragon || !section) continue;
    if (!sections.has(section)) sections.set(section, { category: (row[categoryAt] || "").trim().toLowerCase() || null, dragons: [] });
    sections.get(section).dragons.push(dragon);
  }
  return sections;
}

// "January 1, 2027" -> "2027-01-01"; anything else -> null.
function parseWikiDate(value) {
  const match = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/.exec(String(value || "").trim());
  if (!match) return null;
  const month = MONTHS.indexOf(match[1].toLowerCase());
  const day = Number(match[2]);
  if (month < 0 || day < 1 || day > 31) return null;
  return `${match[3]}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const stringList = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : []);
const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
const int = (value) => (Number.isInteger(value) ? value : null);

// The wiki's BreedingTime ("8 H", "1 H 30 M", "45 S", "Instant") -> seconds, or null.
const UNIT_SECONDS = { D: 86400, H: 3600, M: 60, S: 1, MS: 0.001 };
function breedingSeconds(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  if (/^instant$/i.test(value.trim())) return 0;
  const parts = [...value.toUpperCase().matchAll(/(\d+(?:\.\d+)?)\s*(MS|D|H|M|S)\b/g)];
  if (!parts.length || parts.map((part) => part[0]).join("").replace(/\s/g, "") !== value.toUpperCase().replace(/\s/g, "")) return null;
  return Math.round(parts.reduce((sum, [, n, unit]) => sum + Number(n) * UNIT_SECONDS[unit], 0));
}

// One Data:BreedingOdds.json entry -> { breed, clone_single, clone_double }, or null if it isn't odds.
const isOdds = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
function oddsEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const breed = Array.isArray(raw.breed) ? raw.breed : [];
  if (!breed.every(isOdds)) return null;
  const caves = (value) => Object.fromEntries(Object.entries(value && typeof value === "object" ? value : {})
    .filter(([cave, odds]) => ["Normal", "Rift", "Coop"].includes(cave) && isOdds(odds)));
  return { breed, clone_single: caves(raw.clone?.single), clone_double: caves(raw.clone?.double) };
}

function loadNameFixes(file = FIXES_PATH) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return new Map(Object.entries(data.names || {}).filter(([from, to]) => typeof from === "string" && typeof to === "string"));
  } catch {
    return new Map();
  }
}

// Reviewed section memberships the wiki's Data:Dragonarium.json lacks:
// { add: [{ dragon, section }] } -> [{ dragon, section }]
function loadSectionFixes(file = SECTION_FIXES_PATH) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return (data.add || []).filter((entry) => typeof entry?.dragon === "string" && typeof entry?.section === "string");
  } catch {
    return [];
  }
}

// Adds the reviewed memberships to the wiki's sections (at the end; sections
// are shown A to Z anyway). Reports each one: applied, already on the wiki, or unknown.
function applySectionFixes(facts, additions) {
  const names = new Set(facts.dragons.map((dragon) => dragon.name));
  const report = { applied: [], alreadyOnWiki: [], unknown: [] };
  for (const { dragon, section: sectionName } of additions) {
    const section = facts.sections.find((entry) => entry.name === sectionName);
    if (!section || !names.has(dragon)) { report.unknown.push({ dragon, section: sectionName }); continue; }
    if (section.dragons.includes(dragon)) { report.alreadyOnWiki.push({ dragon, section: sectionName }); continue; }
    section.dragons.push(dragon);
    section.wikiDragons = [...section.wikiDragons, dragon];
    report.applied.push({ dragon, section: sectionName });
  }
  facts.report.sectionFixes = report;
  return facts;
}

// ---- Wiki files -> facts ----

function transform(wiki, { nameFixes = new Map() } = {}) {
  const report = {
    unmatchedNames: [],
    unknownSectionDragons: [],
    unknownRequiredDragons: [],
    hintsWithoutDragon: [],
    sectionsWithoutCategory: [],
    badDates: [],
    nameFixesApplied: [],
    nameFixesUnused: [],
    nameFixesBadTarget: [],
    oddsWithoutDragon: [],
    oddsInvalid: [],
    badBreedingTimes: []
  };

  const seen = new Set();
  const dragons = [];
  for (const raw of wiki.Dragons.dragons) {
    const name = text(raw.Name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    dragons.push({
      name,
      wiki_order: int(raw.Order),
      rarity: text(raw.Rarity),
      elements: stringList(raw.Elements),
      breeding_elements: stringList(raw.BreedingElements),
      is_limited: raw.IsLimited === true,
      traits: raw.Traits && typeof raw.Traits === "object" ? raw.Traits : null,
      tags: stringList(raw.Tags),
      buy_currency: text(raw.BuyCurrency),
      level_requirement: int(raw.LevelRequirement),
      alias: text(raw.Alias),
      breeding_seconds: breedingSeconds(raw.BreedingTime)
    });
    if (raw.BreedingTime !== undefined && breedingSeconds(raw.BreedingTime) === null) report.badBreedingTimes.push({ name, value: String(raw.BreedingTime).slice(0, 40) });
  }
  const names = new Set(dragons.map((dragon) => dragon.name));

  for (const target of nameFixes.values()) {
    if (!names.has(target)) report.nameFixesBadTarget.push(target);
  }
  const usedFixes = new Set();
  // A name from Data:Limited.json -> a dragon name, or null (reported).
  function resolve(name, where) {
    if (names.has(name)) return name;
    const fixed = nameFixes.get(name);
    if (fixed && names.has(fixed)) {
      if (!usedFixes.has(name)) report.nameFixesApplied.push({ from: name, to: fixed });
      usedFixes.add(name);
      return fixed;
    }
    report.unmatchedNames.push({ name, where });
    return null;
  }
  function date(value, where) {
    if (value === undefined || value === null || value === "") return null;
    const parsed = parseWikiDate(value);
    if (!parsed) report.badDates.push({ where, value: String(value).slice(0, 40) });
    return parsed;
  }

  const sections = wiki.Dragonarium.dragonarium.map((raw, position) => {
    const tags = stringList(raw.Tags).map((tag) => tag.toLowerCase());
    const category = CATEGORIES.find((entry) => tags.includes(entry)) || null;
    if (!category) report.sectionsWithoutCategory.push(raw.Collection);
    const members = [];
    for (const dragon of stringList(raw.Dragons)) {
      if (!names.has(dragon)) report.unknownSectionDragons.push({ section: raw.Collection, name: dragon });
      else if (!members.includes(dragon)) members.push(dragon);
    }
    return { name: raw.Collection.trim(), position, category, dragons: members, wikiDragons: stringList(raw.Dragons) };
  });

  const hints = [];
  for (const [name, raw] of Object.entries(wiki.BreedingHints.breedingHints)) {
    if (!names.has(name)) { report.hintsWithoutDragon.push(name); continue; }
    if (!raw || typeof raw !== "object") continue;
    const hint = {
      name,
      required_dragons: [], required_elements: [], both_parents_elements: [], minimum_elements: null, any_pair: false,
      required_traits: [], required_dragon_traits: [], rift_alignment: null, required_cave: null, required_clone_cave: null,
      required_weather: null, required_time: null, required_artifacts: [], required_decorations: [], is_evolution: false,
      prerequisites: null, extra: null
    };
    const extra = {};
    for (const [key, value] of Object.entries(raw)) {
      const column = HINT_KEYS[key];
      if (!column) { if (!IGNORED_HINT_KEYS.has(key)) extra[key] = value; continue; }
      if (Array.isArray(hint[column])) hint[column] = stringList(value);
      else if (column === "minimum_elements") hint[column] = int(value);
      else if (column === "any_pair" || column === "is_evolution") hint[column] = value === true;
      else if (column === "prerequisites") hint[column] = value && typeof value === "object" ? value : null;
      else hint[column] = text(value);
    }
    for (const parent of hint.required_dragons) {
      if (!names.has(parent)) report.unknownRequiredDragons.push({ dragon: name, parent });
    }
    hint.required_dragons = hint.required_dragons.filter((parent) => names.has(parent));
    if (Object.keys(extra).length) hint.extra = extra;
    hints.push(hint);
  }

  const limited = [];
  for (const [rawName, info] of Object.entries(wiki.Limited.dragons || {})) {
    const name = resolve(rawName, "limited dragons");
    if (name) limited.push({ name, ends_on: date(info?.countdown, rawName) });
  }

  const events = Object.entries(wiki.Limited.events || {}).map(([eventName, info]) => {
    const where = `event “${eventName}”`;
    const eventDragons = Object.entries(info?.dragons || {}).map(([rawName, entry]) => ({
      wiki_name: rawName,
      name: resolve(rawName, where),
      breedable: entry?.Breedable !== false,
      ends_on: date(entry?.countdown, `${rawName} (${eventName})`)
    }));
    return { name: eventName.trim(), ends_on: date(info?.countdown, eventName), dragons: eventDragons };
  });

  // Odds: null when the wiki didn't send the file (then the stored odds are kept).
  let odds = null;
  if (wiki.BreedingOdds) {
    odds = [];
    for (const [rawName, raw] of Object.entries(wiki.BreedingOdds.breedingOdds)) {
      let name = names.has(rawName) ? rawName : null;
      const fixed = nameFixes.get(rawName);
      if (!name && fixed && names.has(fixed)) {
        name = fixed;
        if (!usedFixes.has(rawName)) report.nameFixesApplied.push({ from: rawName, to: fixed });
        usedFixes.add(rawName);
      }
      if (!name) { report.oddsWithoutDragon.push(rawName); continue; }
      const entry = oddsEntry(raw);
      if (!entry) { report.oddsInvalid.push(rawName); continue; }
      odds.push({ name, ...entry });
    }
  }
  if (wiki.optionalMissing && Object.keys(wiki.optionalMissing).length) report.optionalMissing = wiki.optionalMissing;

  report.nameFixesUnused = [...nameFixes.keys()].filter((from) => !usedFixes.has(from));
  return { dragons, sections, hints, limited, events, odds, report };
}

// Section membership and order: wiki against the sheet. Differences only.
function compareWithSheet(sections, sheet) {
  const wiki = new Map(sections.map((section) => [section.name, section]));
  const result = {
    sectionsOnlyInSheet: [...sheet.keys()].filter((name) => !wiki.has(name)),
    sectionsOnlyInWiki: [...wiki.keys()].filter((name) => !sheet.has(name)),
    sectionOrderDiffers: false,
    sections: []
  };
  const shared = sections.map((section) => section.name).filter((name) => sheet.has(name));
  const sheetOrder = [...sheet.keys()].filter((name) => wiki.has(name));
  result.sectionOrderDiffers = shared.join("\n") !== sheetOrder.join("\n");
  for (const name of shared) {
    const mine = sheet.get(name);
    const theirs = wiki.get(name);
    const onlyInSheet = mine.dragons.filter((dragon) => !theirs.wikiDragons.includes(dragon));
    const onlyInWiki = theirs.wikiDragons.filter((dragon) => !mine.dragons.includes(dragon));
    const common = (list, other) => list.filter((dragon) => other.includes(dragon));
    const orderDiffers = common(mine.dragons, theirs.wikiDragons).join("\n") !== common(theirs.wikiDragons, mine.dragons).join("\n");
    const categoryDiffers = Boolean(mine.category && theirs.category && mine.category !== theirs.category);
    if (onlyInSheet.length || onlyInWiki.length || orderDiffers || categoryDiffers) {
      result.sections.push({
        section: name, onlyInSheet, onlyInWiki, orderDiffers,
        ...(categoryDiffers && { categorySheet: mine.category, categoryWiki: theirs.category })
      });
    }
  }
  return result;
}

// ---- Storing ----

const asJson = (rows) => JSON.stringify(rows);

async function storeFacts(client, facts) {
  await client.query("SELECT pg_advisory_xact_lock($1)", [IMPORT_LOCK]);
  const before = new Set((await client.query("SELECT name FROM dv_dragons WHERE in_wiki")).rows.map((row) => row.name));

  await client.query(
    `INSERT INTO dv_dragons (name, wiki_order, rarity, elements, breeding_elements, is_limited, traits, tags,
       buy_currency, level_requirement, alias, breeding_seconds, in_wiki, updated_at)
     SELECT x.name, x.wiki_order, x.rarity,
       ARRAY(SELECT jsonb_array_elements_text(x.elements)), ARRAY(SELECT jsonb_array_elements_text(x.breeding_elements)),
       x.is_limited, x.traits, ARRAY(SELECT jsonb_array_elements_text(x.tags)), x.buy_currency, x.level_requirement, x.alias,
       x.breeding_seconds, TRUE, NOW()
     FROM jsonb_to_recordset($1::jsonb) AS x(name text, wiki_order int, rarity text, elements jsonb, breeding_elements jsonb,
       is_limited boolean, traits jsonb, tags jsonb, buy_currency text, level_requirement int, alias text, breeding_seconds int)
     ON CONFLICT (name) DO UPDATE SET wiki_order = EXCLUDED.wiki_order, rarity = EXCLUDED.rarity, elements = EXCLUDED.elements,
       breeding_elements = EXCLUDED.breeding_elements, is_limited = EXCLUDED.is_limited, traits = EXCLUDED.traits,
       tags = EXCLUDED.tags, buy_currency = EXCLUDED.buy_currency, level_requirement = EXCLUDED.level_requirement,
       alias = EXCLUDED.alias, breeding_seconds = EXCLUDED.breeding_seconds, in_wiki = TRUE, updated_at = NOW()`,
    [asJson(facts.dragons)]
  );
  const names = facts.dragons.map((dragon) => dragon.name);
  const gone = await client.query(
    "UPDATE dv_dragons SET in_wiki = FALSE, updated_at = NOW() WHERE in_wiki AND NOT (name = ANY($1::text[])) RETURNING name",
    [names]
  );
  const ids = new Map((await client.query("SELECT id, name FROM dv_dragons")).rows.map((row) => [row.name, String(row.id)]));

  // Sections: same rows by name, so nothing personal depends on their ids anyway.
  await client.query(
    `INSERT INTO dv_sections (name, position, category)
     SELECT x.name, x.position, x.category FROM jsonb_to_recordset($1::jsonb) AS x(name text, position int, category text)
     ON CONFLICT (name) DO UPDATE SET position = EXCLUDED.position, category = EXCLUDED.category`,
    [asJson(facts.sections.map(({ name, position, category }) => ({ name, position, category: category || "special" })))]
  );
  await client.query("DELETE FROM dv_sections WHERE NOT (name = ANY($1::text[]))", [facts.sections.map((section) => section.name)]);
  const sectionIds = new Map((await client.query("SELECT id, name FROM dv_sections")).rows.map((row) => [row.name, String(row.id)]));
  await client.query("DELETE FROM dv_section_dragons");
  const members = facts.sections.flatMap((section) => section.dragons.map((dragon, position) => ({
    section_id: sectionIds.get(section.name), dragon_id: ids.get(dragon), position
  })));
  await client.query(
    `INSERT INTO dv_section_dragons (section_id, dragon_id, position)
     SELECT x.section_id, x.dragon_id, x.position FROM jsonb_to_recordset($1::jsonb) AS x(section_id bigint, dragon_id bigint, position int)`,
    [asJson(members)]
  );

  await client.query("DELETE FROM dv_breeding_hints");
  const arrays = ["required_dragons", "required_elements", "both_parents_elements", "required_traits", "required_dragon_traits", "required_artifacts", "required_decorations"];
  await client.query(
    `INSERT INTO dv_breeding_hints (dragon_id, ${arrays.join(", ")}, minimum_elements, any_pair, rift_alignment, required_cave,
       required_clone_cave, required_weather, required_time, is_evolution, prerequisites, extra)
     SELECT x.dragon_id, ${arrays.map((column) => `ARRAY(SELECT jsonb_array_elements_text(x.${column}))`).join(", ")},
       x.minimum_elements, x.any_pair, x.rift_alignment, x.required_cave, x.required_clone_cave, x.required_weather,
       x.required_time, x.is_evolution, x.prerequisites, x.extra
     FROM jsonb_to_recordset($1::jsonb) AS x(dragon_id bigint, ${arrays.map((column) => `${column} jsonb`).join(", ")},
       minimum_elements int, any_pair boolean, rift_alignment text, required_cave text, required_clone_cave text,
       required_weather text, required_time text, is_evolution boolean, prerequisites jsonb, extra jsonb)`,
    [asJson(facts.hints.map(({ name, ...hint }) => ({ ...hint, dragon_id: ids.get(name) })))]
  );

  if (facts.odds) {
    await client.query("DELETE FROM dv_breeding_odds");
    await client.query(
      `INSERT INTO dv_breeding_odds (dragon_id, breed, clone_single, clone_double)
       SELECT x.dragon_id, ARRAY(SELECT jsonb_array_elements_text(x.breed))::numeric[], x.clone_single, x.clone_double
       FROM jsonb_to_recordset($1::jsonb) AS x(dragon_id bigint, breed jsonb, clone_single jsonb, clone_double jsonb)
       ON CONFLICT (dragon_id) DO NOTHING`,
      [asJson(facts.odds.map(({ name, ...entry }) => ({ ...entry, dragon_id: ids.get(name) })))]
    );
  }

  await client.query("DELETE FROM dv_limited");
  await client.query(
    `INSERT INTO dv_limited (dragon_id, ends_on)
     SELECT x.dragon_id, x.ends_on FROM jsonb_to_recordset($1::jsonb) AS x(dragon_id bigint, ends_on date)
     ON CONFLICT (dragon_id) DO NOTHING`,
    [asJson(facts.limited.map((entry) => ({ dragon_id: ids.get(entry.name), ends_on: entry.ends_on })))]
  );

  await client.query("UPDATE dv_events SET is_current = FALSE");
  for (const event of facts.events) {
    const { rows } = await client.query(
      `INSERT INTO dv_events (name, ends_on, is_current, last_seen_at) VALUES ($1, $2, TRUE, NOW())
       ON CONFLICT (name) DO UPDATE SET ends_on = EXCLUDED.ends_on, is_current = TRUE, last_seen_at = NOW()
       RETURNING id`,
      [event.name, event.ends_on]
    );
    const eventId = String(rows[0].id);
    await client.query("DELETE FROM dv_event_dragons WHERE event_id = $1", [eventId]);
    await client.query(
      `INSERT INTO dv_event_dragons (event_id, wiki_name, dragon_id, breedable, ends_on)
       SELECT $1, x.wiki_name, x.dragon_id, x.breedable, x.ends_on
       FROM jsonb_to_recordset($2::jsonb) AS x(wiki_name text, dragon_id bigint, breedable boolean, ends_on date)
       ON CONFLICT (event_id, wiki_name) DO NOTHING`,
      [eventId, asJson(event.dragons.map((entry) => ({ ...entry, dragon_id: entry.name ? ids.get(entry.name) : null })))]
    );
  }

  return {
    newDragons: names.filter((name) => before.size && !before.has(name)),
    noLongerOnWiki: gone.rows.map((row) => row.name),
    counts: {
      dragons: names.length,
      sections: facts.sections.length,
      sectionEntries: members.length,
      hints: facts.hints.length,
      limited: facts.limited.length,
      events: facts.events.length,
      eventDragons: facts.events.reduce((sum, event) => sum + event.dragons.length, 0),
      odds: facts.odds ? facts.odds.length : null
    }
  };
}

// Wiki page titles for dragons that don't have one yet: "<Name> Dragon", then
// the alias ("Dragon of Time"), then "<Alias> Dragon". Reports the rest.
async function linkWikiPages(database, { fetchImpl, base, pauseMs, recheckAll = false } = {}) {
  const { rows } = await database.query(
    `SELECT name, alias FROM dv_dragons WHERE in_wiki ${recheckAll ? "" : "AND wiki_title IS NULL"} ORDER BY wiki_order NULLS LAST, name`
  );
  if (!rows.length) return { checked: 0, missing: [] };
  const options = { fetchImpl, base, pauseMs };
  const attempts = rows.map((row) => ({ name: row.name, candidates: [`${row.name} Dragon`, ...(row.alias ? [row.alias, `${row.alias} Dragon`] : [])] }));
  const found = new Map();
  for (let round = 0; round < 3; round += 1) {
    const ask = attempts.filter((entry) => !found.has(entry.name) && entry.candidates[round]);
    if (!ask.length) continue;
    const titles = await existingTitles(ask.map((entry) => entry.candidates[round]), options);
    for (const entry of ask) {
      const title = titles.get(entry.candidates[round]);
      if (title) found.set(entry.name, title);
    }
  }
  if (found.size) {
    await database.query(
      `UPDATE dv_dragons d SET wiki_title = x.title FROM jsonb_to_recordset($1::jsonb) AS x(name text, title text) WHERE d.name = x.name`,
      [asJson([...found].map(([name, title]) => ({ name, title })))]
    );
  }
  return { checked: rows.length, missing: rows.map((row) => row.name).filter((name) => !found.has(name)) };
}

// Only when the wiki can't be reached and nothing was ever imported: names and
// sections from the sheet, so the Dragonarium still works.
async function seedFromSheet(client, sheet) {
  const names = [...new Set([...sheet.values()].flatMap((section) => section.dragons))];
  await client.query(
    `INSERT INTO dv_dragons (name) SELECT unnest($1::text[]) ON CONFLICT (name) DO NOTHING`,
    [names]
  );
  const ids = new Map((await client.query("SELECT id, name FROM dv_dragons")).rows.map((row) => [row.name, String(row.id)]));
  let position = 0;
  for (const [name, section] of sheet) {
    const category = CATEGORIES.includes(section.category) ? section.category : "special";
    const { rows } = await client.query(
      `INSERT INTO dv_sections (name, position, category) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET position = EXCLUDED.position RETURNING id`,
      [name, position++, category]
    );
    const members = [...new Set(section.dragons)].map((dragon, index) => ({ section_id: String(rows[0].id), dragon_id: ids.get(dragon), position: index }));
    await client.query("DELETE FROM dv_section_dragons WHERE section_id = $1", [String(rows[0].id)]);
    await client.query(
      `INSERT INTO dv_section_dragons (section_id, dragon_id, position)
       SELECT x.section_id, x.dragon_id, x.position FROM jsonb_to_recordset($1::jsonb) AS x(section_id bigint, dragon_id bigint, position int)`,
      [asJson(members)]
    );
  }
  return { dragons: names.length, sections: sheet.size };
}

function readSheetFile(file = SHEET_PATH) {
  try {
    return readSheet(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The whole refresh. Records a dv_import_runs row either way.
async function runImport({
  database,
  fetchImpl = fetch,
  base,
  pauseMs,
  sheetPath = SHEET_PATH,
  fixesPath = FIXES_PATH,
  sectionFixesPath = SECTION_FIXES_PATH,
  linkPages = true
} = {}) {
  const run = await database.query("INSERT INTO dv_import_runs (status, source) VALUES ('running', 'wiki') RETURNING id");
  const runId = String(run.rows[0].id);
  const sheet = readSheetFile(sheetPath);
  try {
    const wiki = await fetchWikiData({ fetchImpl, base, pauseMs });
    const facts = applySectionFixes(transform(wiki, { nameFixes: loadNameFixes(fixesPath) }), loadSectionFixes(sectionFixesPath));
    const stored = await withTransaction(database, (client) => storeFacts(client, facts));
    let wikiPages = { checked: 0, missing: [], error: null };
    if (linkPages) {
      try {
        wikiPages = { ...(await linkWikiPages(database, { fetchImpl, base, pauseMs })), error: null };
      } catch (error) {
        wikiPages.error = error.message;
      }
    }
    const report = {
      revisions: wiki.revisions,
      ...stored,
      sheet: sheet ? compareWithSheet(facts.sections, sheet) : null,
      ...facts.report,
      wikiPages
    };
    await database.query("UPDATE dv_import_runs SET status = 'ok', finished_at = NOW(), report = $2 WHERE id = $1", [runId, JSON.stringify(report)]);
    return { ok: true, source: "wiki", report };
  } catch (error) {
    const empty = Number((await database.query("SELECT COUNT(*)::int AS count FROM dv_dragons")).rows[0].count) === 0;
    if (empty && sheet) {
      const seeded = await withTransaction(database, (client) => seedFromSheet(client, sheet));
      const report = { counts: seeded, seededFromSheet: true, wikiError: error.message };
      await database.query(
        "UPDATE dv_import_runs SET status = 'ok', source = 'csv', finished_at = NOW(), report = $2, error = $3 WHERE id = $1",
        [runId, JSON.stringify(report), error.message]
      );
      return { ok: true, source: "csv", report };
    }
    await database.query("UPDATE dv_import_runs SET status = 'failed', finished_at = NOW(), error = $2 WHERE id = $1", [runId, String(error.message).slice(0, 500)]);
    return { ok: false, error: error.message };
  }
}

module.exports = {
  FIXES_PATH,
  breedingSeconds,
  applySectionFixes,
  compareWithSheet,
  linkWikiPages,
  loadNameFixes,
  parseCsv,
  parseWikiDate,
  readSheet,
  runImport,
  seedFromSheet,
  storeFacts,
  transform
};
