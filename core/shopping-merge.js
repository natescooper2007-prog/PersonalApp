// Shopping: what re-pasted notes would change in a category. Brands are matched by name
// (shopping-parse nameKey). Nothing is applied here: the review screen shows
//   added    brands only in the new notes,
//   changed  brands in both whose price, tags, standout, origin, group, status or note differ
//            (a brand edited in the app is marked, and its update starts unticked),
//   missing  brands only in the app ("Not in your new notes": kept unless Remove is ticked),
//   unchanged (a count).
// Links and custom order aren't in notes, so they never change from a merge.
const { nameKey } = require("./shopping-parse");

const FIELDS = ["tier", "standout", "origin", "group", "status", "notes"];

function sameValue(a, b) {
  return (a ?? null) === (b ?? null) || String(a ?? "") === String(b ?? "");
}

function mergePreview(existing, parsed) {
  const current = new Map(existing.brands.map((brand) => [brand.key || nameKey(brand.name), brand]));
  const incoming = new Map(parsed.brands.map((brand) => [brand.key || nameKey(brand.name), brand]));
  const added = [];
  const changed = [];
  let unchanged = 0;
  for (const [key, next] of incoming) {
    const before = current.get(key);
    if (!before) {
      added.push(next);
      continue;
    }
    const changes = {};
    for (const field of FIELDS) {
      const a = field === "tier" && before.tier !== null && before.tier !== undefined ? Number(before.tier) : before[field];
      if (!sameValue(a, next[field])) changes[field] = { from: a ?? null, to: next[field] ?? null };
    }
    const beforeTags = new Set((before.tags || []).map((tag) => tag.toLowerCase()));
    const nextTags = new Set((next.tags || []).map((tag) => tag.toLowerCase()));
    const tagsAdded = (next.tags || []).filter((tag) => !beforeTags.has(tag.toLowerCase()));
    const tagsRemoved = (before.tags || []).filter((tag) => !nextTags.has(tag.toLowerCase()));
    if (tagsAdded.length || tagsRemoved.length) changes.tags = { added: tagsAdded, removed: tagsRemoved };
    if (Object.keys(changes).length) {
      changed.push({ id: before.id, name: before.name, userEdited: Boolean(before.userEdited), update: !before.userEdited, changes, next });
    } else {
      unchanged += 1;
    }
  }
  const missing = [...current].filter(([key]) => !incoming.has(key)).map(([, brand]) => ({
    id: brand.id, name: brand.name, group: brand.group ?? null, remove: false
  }));
  return { added, changed, missing, unchanged };
}

module.exports = { mergePreview };
