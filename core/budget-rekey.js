// Merchant key versions. When the key rules change (KEY_VERSION in core/budget-normalize.js),
// a person's rows are given new keys from their saved merchant text, and their saved rules
// and suggestions follow, so a rule never silently stops matching:
//   - each old key -> new key change is recorded in budget_key_moves;
//   - a rule moves to its new key (or keys, if the store now splits into several); if the
//     person already has a rule there, theirs stays and the old one is dropped (counted);
//   - a rule whose rows have no saved text yet (imported before migration 036) keeps its old
//     key, which still matches those rows, until the file is uploaded again; once no row has
//     its key it's reported as stale on the Rules page instead of being guessed at;
//   - unsorted rows whose key changed are sorted again by the person's rules and the obvious list.
// Everything is per person (userId); nothing is shared.
const { keyFor } = require("./budget-formats");
const { KEY_VERSION } = require("./budget-normalize");
const { classify } = require("./budget-classify");

// Old (version, key) -> the current keys it became, following moves across versions. A move is
// recorded only when a key changes, so a key that got to a later version by a move and has no
// move from there stayed the same since. A key with no move at all -> [] (not moved).
function resolve(moves, version, key) {
  let current = new Set([`${version}|${key}`]);
  const done = new Set();
  for (let step = 0; current.size && step < 50; step += 1) {
    const next = new Set();
    for (const item of current) {
      const [v, k] = [Number(item.split("|")[0]), item.slice(item.indexOf("|") + 1)];
      const targets = v >= KEY_VERSION ? [] : moves.filter((m) => m.from_version === v && m.from_key === k);
      if (targets.length) for (const m of targets) next.add(`${m.to_version}|${m.to_key}`);
      else if (step > 0 || v >= KEY_VERSION) done.add(k);
    }
    current = next;
  }
  return [...done];
}

// -> { transactions, rules, dropped, suggestions }. Safe to call often: it does nothing when
// everything is current. db may be a pool or a client inside a transaction. alsoSort = ids of
// rows just imported, sorted again once rules have moved (they were sorted before).
async function rekey(db, userId, { alsoSort = [] } = {}) {
  const result = { transactions: 0, rules: 0, dropped: 0, suggestions: 0 };
  const { rows: old } = await db.query(
    `SELECT t.id::text AS id, t.merchant_key, t.key_version, t.merchant_text, t.bank_kind, i.format
     FROM budget_transactions t JOIN budget_imports i ON i.user_id = t.user_id AND i.id = t.import_id
     WHERE t.user_id = $1 AND t.key_version < $2 AND t.merchant_text IS NOT NULL`, [userId, KEY_VERSION]);
  const changed = [];
  const moves = new Map();
  for (const row of old) {
    const key = keyFor(row.format, row.bank_kind, row.merchant_text);
    if (key === null) continue;
    changed.push({ id: row.id, key });
    if (row.merchant_key && key && row.merchant_key !== key) {
      moves.set(`${row.key_version}|${row.merchant_key}|${key}`, { from_version: row.key_version, from_key: row.merchant_key, to_key: key });
    }
  }
  if (changed.length) {
    await db.query(
      `UPDATE budget_transactions t SET merchant_key = x.key, key_version = $4,
         updated_at = CASE WHEN t.merchant_key <> x.key THEN NOW() ELSE t.updated_at END
       FROM unnest($2::bigint[], $3::text[]) AS x(id, key) WHERE t.user_id = $1 AND t.id = x.id`,
      [userId, changed.map((c) => c.id), changed.map((c) => c.key), KEY_VERSION]);
    result.transactions = changed.length;
  }
  if (moves.size) {
    const list = [...moves.values()];
    await db.query(
      `INSERT INTO budget_key_moves (user_id, from_version, from_key, to_version, to_key)
       SELECT $1, v, f, $5, k FROM unnest($2::smallint[], $3::text[], $4::text[]) AS x(v, f, k) ON CONFLICT DO NOTHING`,
      [userId, list.map((m) => m.from_version), list.map((m) => m.from_key), list.map((m) => m.to_key), KEY_VERSION]);
  }

  // Rules and suggestions made under an older version.
  const { rows: staleRules } = await db.query(
    "SELECT id::text AS id, merchant_key, key_version, category_id::text AS category_id, source FROM merchant_rules WHERE user_id = $1 AND key_version < $2",
    [userId, KEY_VERSION]);
  const { rows: staleSuggestions } = await db.query(
    "SELECT merchant_key, key_version FROM budget_suggestions WHERE user_id = $1 AND key_version < $2", [userId, KEY_VERSION]);
  if (!staleRules.length && !staleSuggestions.length && !changed.length) return result;
  const toSort = [...changed.map((c) => c.id), ...(staleRules.length ? alsoSort : [])];
  const movedKeys = new Set(); // new keys a rule moved to: their unsorted rows are sorted too
  const { rows: allMoves } = await db.query(
    "SELECT from_version, from_key, to_version, to_key FROM budget_key_moves WHERE user_id = $1", [userId]);
  const { rows: oldKeys } = await db.query(
    "SELECT DISTINCT merchant_key, key_version FROM budget_transactions WHERE user_id = $1 AND key_version < $2 AND merchant_key <> ''",
    [userId, KEY_VERSION]);
  const stillOld = new Set(oldKeys.map((r) => `${r.key_version}|${r.merchant_key}`));
  const { rows: currentRules } = await db.query(
    "SELECT merchant_key FROM merchant_rules WHERE user_id = $1 AND key_version >= $2", [userId, KEY_VERSION]);
  const taken = new Set(currentRules.map((r) => r.merchant_key));

  for (const rule of staleRules) {
    const targets = resolve(allMoves, rule.key_version, rule.merchant_key);
    if (!targets.length) {
      // Rows not uploaded again still have this key: the rule still matches them. Otherwise,
      // if this key is also a current key (the rules didn't change it), it's simply current.
      if (!stillOld.has(`${rule.key_version}|${rule.merchant_key}`)) {
        const { rows: [live] } = await db.query(
          "SELECT 1 FROM budget_transactions WHERE user_id = $1 AND merchant_key = $2 AND key_version >= $3 LIMIT 1",
          [userId, rule.merchant_key, KEY_VERSION]);
        if (live && !taken.has(rule.merchant_key)) {
          await db.query("UPDATE merchant_rules SET key_version = $3 WHERE user_id = $1 AND id = $2", [userId, rule.id, KEY_VERSION]);
          taken.add(rule.merchant_key);
          result.rules += 1;
        }
      }
      continue;
    }
    // Moved: a rule for each new key the person doesn't already have a rule for.
    const free = targets.filter((key) => !taken.has(key));
    if (free.length < targets.length) result.dropped += 1;
    for (const key of free) {
      await db.query(
        `INSERT INTO merchant_rules (user_id, merchant_key, category_id, source, key_version) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, merchant_key) DO NOTHING`, [userId, key, rule.category_id, rule.source, KEY_VERSION]);
      taken.add(key);
      movedKeys.add(key);
    }
    // The old rule goes once no row still has its old key.
    if (!stillOld.has(`${rule.key_version}|${rule.merchant_key}`)) {
      await db.query("DELETE FROM merchant_rules WHERE user_id = $1 AND id = $2 AND key_version < $3", [userId, rule.id, KEY_VERSION]);
    }
    result.rules += 1;
  }

  for (const suggestion of staleSuggestions) {
    const targets = resolve(allMoves, suggestion.key_version, suggestion.merchant_key);
    if (targets.length === 1) {
      const { rowCount } = await db.query(
        `INSERT INTO budget_suggestions (user_id, merchant_key, category_id, certain, well_known, key_version)
         SELECT user_id, $3, category_id, certain, well_known, $4 FROM budget_suggestions WHERE user_id = $1 AND merchant_key = $2
         ON CONFLICT (user_id, merchant_key) DO NOTHING`, [userId, suggestion.merchant_key, targets[0], KEY_VERSION]);
      result.suggestions += rowCount;
    }
    if (targets.length && !stillOld.has(`${suggestion.key_version}|${suggestion.merchant_key}`)) {
      await db.query("DELETE FROM budget_suggestions WHERE user_id = $1 AND merchant_key = $2 AND key_version < $3",
        [userId, suggestion.merchant_key, KEY_VERSION]);
    }
  }

  // Unsorted rows whose key changed: sorted by the person's rules and the obvious list.
  if (toSort.length || movedKeys.size) {
    const { rows: rules } = await db.query(
      "SELECT merchant_key, category_id::text AS category_id FROM merchant_rules WHERE user_id = $1", [userId]);
    const { rows: categories } = await db.query(
      "SELECT id::text AS id, default_key FROM budget_categories WHERE user_id = $1 AND default_key IS NOT NULL", [userId]);
    const ruleMap = new Map(rules.map((r) => [r.merchant_key, r.category_id]));
    const byDefault = new Map(categories.map((c) => [c.default_key, c.id]));
    const { rows: open } = await db.query(
      `SELECT id::text AS id, merchant_key, amount_cents FROM budget_transactions
       WHERE user_id = $1 AND (id = ANY($2::bigint[]) OR merchant_key = ANY($3::text[]))
         AND bucket = 'purchase' AND category_id IS NULL AND merchant_key <> ''`,
      [userId, toSort, [...movedKeys]]);
    for (const row of open) {
      const sorted = classify({ merchantKey: row.merchant_key, amountCents: row.amount_cents }, { rules: ruleMap, byDefault });
      if (!sorted) continue;
      await db.query(
        `UPDATE budget_transactions SET category_id = $3, classified_by = $4, category_changed_at = NOW(), updated_at = NOW()
         WHERE user_id = $1 AND id = $2 AND category_id IS NULL`, [userId, row.id, sorted.categoryId, sorted.classifiedBy]);
    }
  }
  return result;
}

// A rule is stale when it's from an older version and no row has its key any more: it can't
// match anything until the person deletes it or uploads the file again. -> Set of rule ids.
async function staleRuleIds(db, userId) {
  const { rows } = await db.query(
    `SELECT r.id::text AS id FROM merchant_rules r
     WHERE r.user_id = $1 AND r.key_version < $2
       AND NOT EXISTS (SELECT 1 FROM budget_transactions t WHERE t.user_id = r.user_id AND t.merchant_key = r.merchant_key)`,
    [userId, KEY_VERSION]);
  return new Set(rows.map((r) => r.id));
}

module.exports = { rekey, resolve, staleRuleIds };
