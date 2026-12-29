// Budget database helpers shared by the routes and the sheet sync. Every query is scoped to
// one person: each function takes userId and filters by it, and the tables' two-column
// foreign keys stop a row from pointing at anyone else's category or import.
const { DEFAULT_CATEGORIES, canAutoApply, classify, obviousDefault } = require("./budget-classify");
const { findReversals } = require("./budget-reversals");
const { KEY_VERSION } = require("./budget-normalize");
const { rekey } = require("./budget-rekey");

const TX_COLUMNS = `t.id::text AS id, t.local_date::text AS local_date, t.description, t.merchant_key, t.bank_kind,
  t.amount_cents, t.occurrence, t.e_transfer, t.bucket, t.excluded_reason, t.category_id::text AS category_id,
  t.classified_by, t.needs_check, t.candidate_ids::text[] AS candidate_ids, t.sheet_category, t.category_changed_at,
  t.synced_at, t.conflict_category, t.updated_at, t.import_id::text AS import_id, t.paired_id::text AS paired_id,
  t.account_id::text AS account_id, t.location_text`;

// SQL for the version of a merchant key ($1 = user): the newest of the person's rows that
// have it, so a rule made from a row imported before a key change can follow it later.
const KEY_VERSION_OF = (param) =>
  `COALESCE((SELECT MAX(key_version) FROM budget_transactions WHERE user_id = $1 AND merchant_key = ${param}), ${KEY_VERSION})`;

// First use: the settings row, and the default categories copied into the person's own rows.
async function ensureSetup(db, userId) {
  const { rows } = await db.query(
    "INSERT INTO budget_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING RETURNING user_id", [userId]);
  if (!rows.length) return false;
  await db.query(
    `INSERT INTO budget_categories (user_id, name, necessary, position, default_key)
     SELECT $1, name, necessary, position, key FROM unnest($2::text[], $3::boolean[], $4::int[], $5::text[]) AS d(name, necessary, position, key)
     ON CONFLICT DO NOTHING`,
    [userId, DEFAULT_CATEGORIES.map((c) => c.name), DEFAULT_CATEGORIES.map((c) => c.necessary),
      DEFAULT_CATEGORIES.map((_c, i) => i + 1), DEFAULT_CATEGORIES.map((c) => c.key)]
  );
  return true;
}

async function categoriesOf(db, userId) {
  const { rows } = await db.query(
    `SELECT id::text AS id, name, necessary, position, default_key FROM budget_categories
     WHERE user_id = $1 ORDER BY position, id`, [userId]);
  return rows;
}

async function rulesOf(db, userId) {
  const { rows } = await db.query("SELECT merchant_key, category_id::text AS category_id FROM merchant_rules WHERE user_id = $1", [userId]);
  return new Map(rows.map((row) => [row.merchant_key, row.category_id]));
}

const byDefaultOf = (categories) => new Map(categories.filter((c) => c.default_key).map((c) => [c.default_key, c.id]));

async function settingsOf(db, userId) {
  const { rows } = await db.query("SELECT * FROM budget_settings WHERE user_id = $1", [userId]);
  return rows[0];
}

// The card's last 4 from a statement against the account's: the first upload sets them, a
// different card later is imported but warned about. -> { set, warning }
function cardCheck(account, cardLast4 = []) {
  if (!cardLast4.length) return { set: null, warning: null };
  if (cardLast4.length > 1) return { set: null, warning: `This file has ${cardLast4.length} different cards on it. Check it's the right account.` };
  const [last4] = cardLast4;
  if (!account.last4) return { set: last4, warning: null };
  if (account.last4 !== last4) return { set: null, warning: `This file is for a card ending ${last4}, but “${account.name}” is the card ending ${account.last4}. Check it's the right account.` };
  return { set: null, warning: null };
}

// A parsed statement -> new rows in one account (duplicates in that account skipped), sorted
// by the person's rules (from every account) and the obvious-merchants list. Returns the
// counts and the new rows' ids. account = { id, name, last4 }, already checked as theirs.
async function importStatement(db, userId, statement, { autoExcludeETransfers = false, account } = {}) {
  if (!account?.id) throw Object.assign(new Error("Choose an account for this file."), { status: 400 });
  const card = cardCheck(account, statement.cardLast4);
  const categories = await categoriesOf(db, userId);
  const rules = await rulesOf(db, userId);
  const byDefault = byDefaultOf(categories);
  const dates = statement.transactions.map((t) => t.date).sort();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows: [made] } = await client.query(
      `INSERT INTO budget_imports (user_id, account_id, format, rows_read, first_date, last_date)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text AS id`,
      [userId, account.id, statement.format, statement.transactions.length, dates[0] || null, dates[dates.length - 1] || null]
    );
    if (card.set) {
      await client.query("UPDATE budget_accounts SET last4 = $3 WHERE user_id = $1 AND id = $2 AND last4 IS NULL", [userId, account.id, card.set]);
    }
    const columns = { date: [], description: [], text: [], key: [], kind: [], amount: [], occurrence: [], eTransfer: [], bucket: [], reason: [], category: [], by: [], location: [] };
    for (const t of statement.transactions) {
      let bucket = t.bucket;
      let reason = t.excludedReason;
      let sorted = null;
      if (bucket === "purchase" && t.eTransfer && autoExcludeETransfers) {
        bucket = "excluded";
        reason = "e_transfer";
      } else if (bucket === "purchase") sorted = classify(t, { rules, byDefault });
      columns.date.push(t.date);
      columns.description.push(t.description);
      columns.key.push(t.merchantKey || "");
      columns.text.push(t.merchantText || null);
      columns.kind.push(t.bankKind);
      columns.amount.push(t.amountCents);
      columns.occurrence.push(t.occurrence);
      columns.eTransfer.push(Boolean(t.eTransfer));
      columns.bucket.push(bucket);
      columns.reason.push(reason);
      columns.category.push(sorted ? sorted.categoryId : null);
      columns.by.push(sorted ? sorted.classifiedBy : null);
      columns.location.push(t.locationText || null);
    }
    const { rows: returned } = await client.query(
      `INSERT INTO budget_transactions (user_id, import_id, local_date, description, merchant_key, bank_kind, amount_cents,
         occurrence, e_transfer, bucket, excluded_reason, category_id, classified_by, category_changed_at, merchant_text, key_version,
         account_id, location_text)
       SELECT $1, $2, d, descr, k, kind, amount, occ, et, b, r, c, cb, CASE WHEN c IS NULL THEN NULL ELSE NOW() END, mt, $15, $16, loc
       FROM unnest($3::date[], $4::text[], $5::text[], $6::text[], $7::int[], $8::smallint[], $9::boolean[], $10::text[],
         $11::text[], $12::bigint[], $13::text[], $14::text[], $17::text[]) AS x(d, descr, k, kind, amount, occ, et, b, r, c, cb, mt, loc)
       ON CONFLICT (user_id, account_id, local_date, description, amount_cents, occurrence) DO UPDATE
         SET merchant_text = EXCLUDED.merchant_text, import_id = EXCLUDED.import_id
         WHERE budget_transactions.merchant_text IS NULL AND EXCLUDED.merchant_text IS NOT NULL
           AND budget_transactions.key_version < EXCLUDED.key_version
       RETURNING id::text AS id, bucket, (xmax = 0) AS inserted`,
      [userId, made.id, columns.date, columns.description, columns.key, columns.kind, columns.amount, columns.occurrence,
        columns.eTransfer, columns.bucket, columns.reason, columns.category, columns.by, columns.text, KEY_VERSION,
        account.id, columns.location]
    );
    // A row already here from before merchant text was saved gets its text (not counted as
    // added); then every row from an older key version gets its new key, and rules follow.
    const added = returned.filter((row) => row.inserted);
    const { transactions: rekeyed, rules: rulesMoved } = await rekey(client, userId, { alsoSort: added.map((row) => row.id) });
    const excluded = added.filter((row) => row.bucket === "excluded").length;
    await client.query(
      "UPDATE budget_imports SET added = $3, duplicates = $4, excluded = $5 WHERE user_id = $1 AND id = $2",
      [userId, made.id, added.length, statement.transactions.length - added.length, excluded]
    );
    const reversed = await pairReversals(client, userId);
    await client.query("COMMIT");
    return {
      importId: made.id, read: statement.transactions.length, added: added.length,
      duplicates: statement.transactions.length - added.length, excluded, rekeyed, rulesMoved, reversed,
      ids: added.map((row) => row.id), cardWarning: card.warning, last4Set: card.set
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// "Always": the merchant's rule, and every purchase with that key moves to the category,
// except ones the person set with "Just this". changedId (optional) is the row that was
// edited, marked with how (sheet / bootstrap); the rest are "rule".
async function applyAlways(db, userId, merchantKey, categoryId, { source = "user", changedId = null, changedBy = null } = {}) {
  if (!merchantKey) throw Object.assign(new Error("This transaction has no merchant to remember. Use “Just this”."), { status: 400 });
  await db.query(
    `INSERT INTO merchant_rules (user_id, merchant_key, category_id, source, key_version) VALUES ($1, $2, $3, $4, ${KEY_VERSION_OF("$2")})
     ON CONFLICT (user_id, merchant_key) DO UPDATE SET category_id = EXCLUDED.category_id, source = EXCLUDED.source,
       key_version = EXCLUDED.key_version, updated_at = NOW()`,
    [userId, merchantKey, categoryId, source]
  );
  const { rowCount } = await db.query(
    `UPDATE budget_transactions SET
       category_changed_at = CASE WHEN category_id IS DISTINCT FROM $3 THEN NOW() ELSE category_changed_at END,
       category_id = $3, classified_by = CASE WHEN id = $4 THEN $5 ELSE 'rule' END,
       needs_check = FALSE, candidate_ids = '{}', updated_at = NOW()
     WHERE user_id = $1 AND merchant_key = $2 AND bucket = 'purchase'
       AND (id = $4 OR classified_by IS NULL OR classified_by <> 'manual')`,
    [userId, merchantKey, categoryId, changedId, changedBy || "rule"]
  );
  return rowCount;
}

// Half of a reversed pair put back by the person: both halves go back to To classify and are
// never paired again.
async function unpair(db, userId, id) {
  await db.query(
    `UPDATE budget_transactions SET bucket = 'purchase', excluded_reason = NULL, paired_id = NULL, no_pair = TRUE,
       category_id = NULL, classified_by = NULL, category_changed_at = NOW(), updated_at = NOW()
     WHERE user_id = $1 AND excluded_reason = 'reversed'
       AND (id = $2 OR id = (SELECT paired_id FROM budget_transactions WHERE user_id = $1 AND id = $2))`, [userId, id]);
}

// "Just this": one row into a category (or out of Excluded into it).
async function setOne(db, userId, id, categoryId, { by = "manual" } = {}) {
  await unpair(db, userId, id);
  const { rowCount } = await db.query(
    `UPDATE budget_transactions SET bucket = 'purchase', excluded_reason = NULL,
       category_changed_at = CASE WHEN category_id IS DISTINCT FROM $3 OR bucket <> 'purchase' THEN NOW() ELSE category_changed_at END,
       category_id = $3, classified_by = $4, needs_check = FALSE, candidate_ids = '{}', updated_at = NOW()
     WHERE user_id = $1 AND id = $2`,
    [userId, id, categoryId, by]
  );
  return rowCount;
}

// Holds and their reversals, over all of the person's rows (a hold and its reversal can be
// in two imports), within one account: both excluded as 'reversed', each pointing at the
// other. -> pairs made.
async function pairReversals(db, userId) {
  const { rows } = await db.query(
    `SELECT id::text AS id, local_date::text AS date, merchant_key, bank_kind, amount_cents, bucket, classified_by, no_pair,
       account_id::text AS account_id
     FROM budget_transactions WHERE user_id = $1 AND bucket = 'purchase' AND merchant_key <> '' AND NOT no_pair
       AND classified_by IS DISTINCT FROM 'manual'`, [userId]);
  const pairs = findReversals(rows.map((r) => ({
    id: r.id, accountId: r.account_id, date: r.date, merchantKey: r.merchant_key, bankKind: r.bank_kind, amountCents: r.amount_cents,
    bucket: r.bucket, classifiedBy: r.classified_by, noPair: r.no_pair
  })));
  if (!pairs.length) return 0;
  await db.query(
    `UPDATE budget_transactions t SET bucket = 'excluded', excluded_reason = 'reversed', paired_id = p.other,
       category_changed_at = NOW(), category_id = NULL, classified_by = NULL, needs_check = FALSE, candidate_ids = '{}',
       updated_at = NOW()
     FROM unnest($2::bigint[], $3::bigint[]) AS p(id, other)
     WHERE t.user_id = $1 AND t.id = p.id`,
    [userId, pairs.flatMap(([a, b]) => [a, b]), pairs.flatMap(([a, b]) => [b, a])]);
  return pairs.length;
}

// Into Excluded (not counted), or back out of it to To classify. Putting back half of a
// reversed pair puts back both, and they're never paired again.
async function setExcluded(db, userId, id, excluded, { by = "manual" } = {}) {
  await unpair(db, userId, id);
  const { rowCount } = await db.query(
    excluded
      ? `UPDATE budget_transactions SET bucket = 'excluded',
           excluded_reason = CASE WHEN e_transfer THEN 'e_transfer' ELSE 'manual' END,
           category_changed_at = CASE WHEN bucket <> 'excluded' THEN NOW() ELSE category_changed_at END,
           category_id = NULL, classified_by = $3, needs_check = FALSE, paired_id = NULL, updated_at = NOW()
         WHERE user_id = $1 AND id = $2`
      : `UPDATE budget_transactions SET bucket = 'purchase', excluded_reason = NULL, category_id = NULL, classified_by = NULL,
           category_changed_at = CASE WHEN bucket <> 'purchase' THEN NOW() ELSE category_changed_at END, updated_at = NOW()
         WHERE user_id = $1 AND id = $2`,
    excluded ? [userId, id, by] : [userId, id]
  );
  return rowCount;
}

// After a rule is deleted: its rows are sorted again without it (the obvious list, else To classify).
async function resortKey(db, userId, merchantKey) {
  const categories = await categoriesOf(db, userId);
  const defaultKey = obviousDefault(merchantKey);
  const target = defaultKey ? byDefaultOf(categories).get(defaultKey) || null : null;
  await db.query(
    `UPDATE budget_transactions SET
       category_changed_at = CASE WHEN category_id IS DISTINCT FROM $3 THEN NOW() ELSE category_changed_at END,
       category_id = $3, classified_by = CASE WHEN $3::bigint IS NULL THEN NULL ELSE 'obvious' END, needs_check = FALSE, updated_at = NOW()
     WHERE user_id = $1 AND merchant_key = $2 AND bucket = 'purchase' AND classified_by IN ('rule', 'sheet', 'bootstrap', 'suggested')`,
    [userId, merchantKey, target]
  );
}

// Claude suggestions for unclassified merchants (only among `ids` when given): asks about
// keys it hasn't asked before (one call), saves the answers, and applies the ones
// canAutoApply allows (marked "suggested", in Check these). Never throws for Claude: the
// error comes back in { error }.
async function suggest(db, userId, { suggester, useClaude, ids = null }) {
  const { rows } = await db.query(
    `SELECT t.id::text AS id, t.merchant_key, t.amount_cents FROM budget_transactions t
     WHERE t.user_id = $1 AND t.bucket = 'purchase' AND t.category_id IS NULL AND t.merchant_key <> ''
       AND ($2::bigint[] IS NULL OR t.id = ANY($2::bigint[]))`,
    [userId, ids]
  );
  if (!rows.length) return { asked: 0, applied: 0 };
  const { rows: known } = await db.query("SELECT merchant_key FROM budget_suggestions WHERE user_id = $1", [userId]);
  const knownKeys = new Set(known.map((row) => row.merchant_key));
  const perKey = new Map();
  for (const row of rows) {
    if (knownKeys.has(row.merchant_key)) continue;
    const entry = perKey.get(row.merchant_key) || { key: row.merchant_key, amountCents: 0, count: 0 };
    entry.count += 1;
    entry.amountCents = Math.max(entry.amountCents, Math.abs(row.amount_cents));
    perKey.set(row.merchant_key, entry);
  }
  const categories = await categoriesOf(db, userId);
  let error = null;
  let asked = 0;
  if (perKey.size && suggester && categories.length) {
    const merchants = [...perKey.values()].sort((a, b) => b.count - a.count).slice(0, 60);
    try {
      await useClaude(db, userId, "budget");
      const answers = await suggester({ merchants, categories: categories.map((c) => c.name) });
      asked = merchants.length;
      const idOf = new Map(categories.map((c) => [c.name, c.id]));
      for (const [key, answer] of answers) {
        await db.query(
          `INSERT INTO budget_suggestions (user_id, merchant_key, category_id, certain, well_known, key_version)
           VALUES ($1, $2, $3, $4, $5, ${KEY_VERSION_OF("$2")})
           ON CONFLICT (user_id, merchant_key) DO UPDATE SET category_id = EXCLUDED.category_id, certain = EXCLUDED.certain,
             well_known = EXCLUDED.well_known, key_version = EXCLUDED.key_version, created_at = NOW()`,
          [userId, key, idOf.get(answer.category), answer.certain, answer.wellKnown]
        );
      }
    } catch (failure) {
      // Our own messages (the cap, Claude unreachable); anything else is logged, not shown.
      if (!(failure.status === 429 || failure.name === "FeatureOffError" || failure.status === 502)) console.error(`budget suggestions failed: ${failure.name || "error"}`);
      error = failure.status === 429 || failure.name === "FeatureOffError" || failure.status === 502 ? failure.message : "Suggestions aren't available right now.";
    }
  }
  // Apply what's allowed, row by row (the $150 limit is per purchase).
  const { rows: saved } = await db.query(
    "SELECT merchant_key, category_id::text AS category_id, certain, well_known FROM budget_suggestions WHERE user_id = $1", [userId]);
  const byKey = new Map(saved.map((row) => [row.merchant_key, row]));
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  let applied = 0;
  for (const row of rows) {
    const s = byKey.get(row.merchant_key);
    if (!s) continue;
    if (!canAutoApply({ key: row.merchant_key, amountCents: row.amount_cents, certain: s.certain, wellKnown: s.well_known, category: categoryById.get(s.category_id) })) continue;
    const { rowCount } = await db.query(
      `UPDATE budget_transactions SET category_id = $3, classified_by = 'suggested', needs_check = TRUE,
         category_changed_at = NOW(), updated_at = NOW()
       WHERE user_id = $1 AND id = $2 AND category_id IS NULL AND bucket = 'purchase'`,
      [userId, row.id, s.category_id]
    );
    applied += rowCount;
  }
  return { asked, applied, error };
}

module.exports = {
  cardCheck, pairReversals,
  TX_COLUMNS, applyAlways, byDefaultOf, categoriesOf, ensureSetup, importStatement, resortKey, rulesOf, setExcluded, setOne, settingsOf, suggest
};
