// Pending-hold reversals (pure). A card hold that is cancelled shows up as a purchase plus a
// credit ("correction" or "pos return") with the same merchant key and the same amount a few
// days apart, for example Bixi's $100 deposit. Each such credit is paired with one purchase,
// and both are excluded as "reversed": hidden by default and not counted. A credit with no
// matching purchase stays a refund (a negative amount in its category). The Visa's credits
// ("card credit") work the same way. A pair is always within one account.

const CREDIT_KINDS = new Set(["correction", "pos return", "card credit"]);
const WINDOW_DAYS = 3;

const dayNumber = (date) => Date.parse(`${String(date).slice(0, 10)}T00:00:00Z`) / 86_400_000;

// A row that can be paired: a purchase with a merchant, not set by hand, never unpaired.
function pairable(t) {
  return t.bucket === "purchase" && t.merchantKey && !t.noPair && t.classifiedBy !== "manual";
}

// transactions: [{ id, accountId, date, merchantKey, bankKind, amountCents, bucket, classifiedBy, noPair }]
// -> [[purchaseId, creditId]]. Each purchase and each credit is used at most once. A credit
// takes the purchase closest in time (on or before it first), then the lowest id.
function findReversals(transactions) {
  const purchases = new Map(); // key|amount -> [rows]
  for (const t of transactions) {
    if (!pairable(t) || t.amountCents <= 0) continue;
    const slot = `${t.accountId ?? ""}|${t.merchantKey}|${t.amountCents}`;
    purchases.set(slot, [...(purchases.get(slot) || []), t]);
  }
  const credits = transactions
    .filter((t) => pairable(t) && t.amountCents < 0 && CREDIT_KINDS.has(t.bankKind))
    .sort((a, b) => dayNumber(a.date) - dayNumber(b.date) || String(a.id).localeCompare(String(b.id), "en", { numeric: true }));
  const used = new Set();
  const pairs = [];
  for (const credit of credits) {
    const day = dayNumber(credit.date);
    const options = (purchases.get(`${credit.accountId ?? ""}|${credit.merchantKey}|${-credit.amountCents}`) || [])
      .filter((p) => !used.has(p.id) && Math.abs(dayNumber(p.date) - day) <= WINDOW_DAYS)
      .sort((a, b) => {
        const da = day - dayNumber(a.date);
        const db = day - dayNumber(b.date);
        return (da < 0) - (db < 0) || Math.abs(da) - Math.abs(db) ||
          String(a.id).localeCompare(String(b.id), "en", { numeric: true });
      });
    if (!options.length) continue;
    used.add(options[0].id);
    pairs.push([options[0].id, credit.id]);
  }
  return pairs;
}

module.exports = { CREDIT_KINDS, WINDOW_DAYS, findReversals };
