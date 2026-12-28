// Fetches the DragonVale wiki's data files. SPEC.md says "?action=raw", but the
// wiki answers that with a Cloudflare browser check (HTTP 403) that a server
// can't pass, so this reads the same page source through the MediaWiki API
// (action=query, prop=revisions). Page titles are checked the same way.

const WIKI_BASE = "https://dragonvale.fandom.com";
const DATA_PAGES = ["Dragons", "BreedingHints", "Limited", "Dragonarium"];
// Fetched too, but the import still runs without them (the last stored copy is kept).
const OPTIONAL_PAGES = ["BreedingOdds"];
const USER_AGENT = "personal-hub-dragonvale-import/1.0";
const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 30000;
const TITLE_BATCH = 50;

class WikiError extends Error {
  constructor(message, code = "wiki_unavailable") {
    super(message);
    this.code = code;
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function apiUrl(base, params) {
  const url = new URL("/api.php", base);
  for (const [key, value] of Object.entries({ format: "json", formatversion: "2", ...params })) url.searchParams.set(key, value);
  return url;
}

async function getJson(url, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch {
    throw new WikiError("The DragonVale wiki could not be reached.");
  }
  if (!response.ok) throw new WikiError(`The DragonVale wiki answered ${response.status}.`);
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new WikiError("A wiki data file was larger than expected.", "wiki_invalid");
  try {
    return JSON.parse(text);
  } catch {
    throw new WikiError("The wiki sent something that isn't JSON (it may be blocking automated requests).", "wiki_invalid");
  }
}

function checkShape(name, data) {
  const ok = {
    Dragons: () => Array.isArray(data?.dragons) && data.dragons.every((d) => typeof d?.Name === "string"),
    BreedingHints: () => data?.breedingHints && typeof data.breedingHints === "object",
    Limited: () => data && typeof data === "object" && typeof (data.dragons ?? {}) === "object" && typeof (data.events ?? {}) === "object",
    Dragonarium: () => Array.isArray(data?.dragonarium) && data.dragonarium.every((s) => typeof s?.Collection === "string" && Array.isArray(s.Dragons)),
    BreedingOdds: () => data?.breedingOdds && typeof data.breedingOdds === "object" && !Array.isArray(data.breedingOdds)
  }[name];
  if (!ok()) throw new WikiError(`Data:${name}.json no longer has the layout this importer expects.`, "wiki_invalid");
}

// One data file -> { data, timestamp }.
async function fetchDataPage(name, { fetchImpl, base }) {
  const result = await getJson(apiUrl(base, {
    action: "query", prop: "revisions", rvprop: "content|timestamp", rvslots: "main", titles: `Data:${name}.json`
  }), fetchImpl);
  const page = result?.query?.pages?.[0];
  const revision = page?.revisions?.[0];
  const content = revision?.slots?.main?.content;
  if (!page || page.missing || typeof content !== "string") throw new WikiError(`Data:${name}.json is missing on the wiki.`, "wiki_invalid");
  let data;
  try {
    data = JSON.parse(content);
  } catch {
    throw new WikiError(`Data:${name}.json isn't valid JSON right now.`, "wiki_invalid");
  }
  checkShape(name, data);
  return { data, timestamp: revision.timestamp || null };
}

// -> { Dragons, BreedingHints, Limited, Dragonarium, BreedingOdds|null, revisions: { name: timestamp },
//      optionalMissing: { name: why } }
async function fetchWikiData({ fetchImpl = fetch, base = WIKI_BASE, pauseMs = 400 } = {}) {
  const out = { revisions: {} };
  for (const [index, name] of DATA_PAGES.entries()) {
    if (index) await delay(pauseMs);
    const { data, timestamp } = await fetchDataPage(name, { fetchImpl, base });
    out[name] = data;
    out.revisions[name] = timestamp;
  }
  out.optionalMissing = {};
  for (const name of OPTIONAL_PAGES) {
    await delay(pauseMs);
    try {
      const { data, timestamp } = await fetchDataPage(name, { fetchImpl, base });
      out[name] = data;
      out.revisions[name] = timestamp;
    } catch (error) {
      if (!(error instanceof WikiError)) throw error;
      out[name] = null;
      out.optionalMissing[name] = error.message;
    }
  }
  return out;
}

// Is there a dragon with this name (or alias) in the wiki's Data:Dragons.json right
// now? -> its exact name, or null. One request; nothing is stored.
async function findWikiDragon(name, { fetchImpl = fetch, base = WIKI_BASE } = {}) {
  const key = String(name).replace(/\s+/g, " ").trim().toLowerCase();
  const { data } = await fetchDataPage("Dragons", { fetchImpl, base });
  const strip = (value) => String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
  const found = data.dragons.find((dragon) => strip(dragon.Name) === key)
    || data.dragons.find((dragon) => strip(dragon.Name) === key.replace(/ dragon$/, ""))
    || data.dragons.find((dragon) => dragon.Alias && strip(dragon.Alias) === key);
  return found ? found.Name.trim() : null;
}

// titles -> Map(asked title -> existing page title, after redirects). Missing titles are left out.
async function existingTitles(titles, { fetchImpl = fetch, base = WIKI_BASE, pauseMs = 300 } = {}) {
  const found = new Map();
  for (let start = 0; start < titles.length; start += TITLE_BATCH) {
    if (start) await delay(pauseMs);
    const batch = titles.slice(start, start + TITLE_BATCH);
    const result = await getJson(apiUrl(base, { action: "query", redirects: "1", titles: batch.join("|") }), fetchImpl);
    const query = result?.query || {};
    // The API may normalize a title ("A_b" -> "A b") and follow redirects.
    const normalized = new Map((query.normalized || []).map((entry) => [entry.from, entry.to]));
    const redirects = new Map((query.redirects || []).map((entry) => [entry.from, entry.to]));
    const exists = new Set((query.pages || []).filter((page) => !page.missing && !page.invalid).map((page) => page.title));
    for (const title of batch) {
      const step = normalized.get(title) || title;
      const final = redirects.get(step) || step;
      if (exists.has(final)) found.set(title, final);
    }
  }
  return found;
}

function wikiPageUrl(title, base = WIKI_BASE) {
  return `${base}/wiki/${encodeURIComponent(title.replace(/ /g, "_")).replace(/%2F/g, "/")}`;
}

function wikiSearchUrl(name, base = WIKI_BASE) {
  return `${base}/wiki/Special:Search?query=${encodeURIComponent(name)}`;
}

module.exports = { DATA_PAGES, OPTIONAL_PAGES, WIKI_BASE, WikiError, existingTitles, fetchWikiData, findWikiDragon, wikiPageUrl, wikiSearchUrl };
