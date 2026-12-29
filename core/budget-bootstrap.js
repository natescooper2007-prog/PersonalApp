// Budget bootstrap (pure): learns merchant rules from a month tab the person filled in by
// hand, by matching each CSV purchase's amount to an amount in the tab.
//   matched    the amount is in exactly one of the person's categories in the tab, and the
//              tab has it at least as often as the CSV does
//   ambiguous  the amount is in several categories, or more CSV purchases have it than
//              the tab does, or the same merchant matched two categories: To classify,
//              with the candidate categories shown
//   unmatched  the amount isn't in the tab (or only in a column that isn't a category)
// Rules come only from merchants whose matches all agree. Nothing is saved here.

// transactions: [{ id, merchantKey, amountCents, date, description }] (the tab's months,
// purchases only); columns: readMonthTab(); categories: [{ id, name }];
// rules: Map(merchantKey -> categoryId) the person already has.
function bootstrapReport({ transactions, columns, categories, rules = new Map() }) {
  const byName = new Map(categories.map((category) => [category.name.trim().toLowerCase(), category]));
  const otherColumns = [];
  // amount -> Map(categoryId -> times it's in that column)
  const inTab = new Map();
  const offList = new Map(); // amount -> column names that aren't categories
  for (const column of columns) {
    const category = byName.get(column.name.trim().toLowerCase());
    if (!category) {
      otherColumns.push(column.name.trim());
      for (const amount of column.amounts) offList.set(amount, [...(offList.get(amount) || []), column.name.trim()]);
      continue;
    }
    for (const amount of column.amounts) {
      const counts = inTab.get(amount) || new Map();
      counts.set(String(category.id), (counts.get(String(category.id)) || 0) + 1);
      inTab.set(amount, counts);
    }
  }
  const csvCount = new Map();
  for (const t of transactions) csvCount.set(t.amountCents, (csvCount.get(t.amountCents) || 0) + 1);

  const matched = [];
  const ambiguous = [];
  const unmatched = [];
  for (const t of transactions) {
    const counts = inTab.get(t.amountCents);
    if (!counts) {
      unmatched.push({ ...t, note: offList.has(t.amountCents) ? `Only in ${offList.get(t.amountCents).join(", ")}, which isn't one of your categories` : null });
      continue;
    }
    const ids = [...counts.keys()];
    const times = [...counts.values()].reduce((a, b) => a + b, 0);
    if (ids.length > 1) ambiguous.push({ ...t, candidates: ids, reason: "This amount is in more than one category" });
    else if (csvCount.get(t.amountCents) > times) ambiguous.push({ ...t, candidates: ids, reason: "More purchases have this amount than the tab does" });
    else matched.push({ ...t, categoryId: ids[0] });
  }

  // The same merchant in two categories: all of its matches become ambiguous.
  const perKey = new Map();
  for (const m of matched) {
    if (!m.merchantKey) continue;
    perKey.set(m.merchantKey, new Set([...(perKey.get(m.merchantKey) || []), m.categoryId]));
  }
  const split = new Set([...perKey].filter(([, ids]) => ids.size > 1).map(([key]) => key));
  // A merchant the person already has a different rule for: theirs stays, the match is ambiguous.
  const clash = new Set([...perKey].filter(([key, ids]) => ids.size === 1 && rules.has(key) && String(rules.get(key)) !== [...ids][0]).map(([key]) => key));
  const finalMatched = [];
  for (const m of matched) {
    if (split.has(m.merchantKey)) ambiguous.push({ ...m, candidates: [...perKey.get(m.merchantKey)], reason: "This merchant matched two categories", categoryId: undefined });
    else if (clash.has(m.merchantKey)) ambiguous.push({ ...m, candidates: [m.categoryId, String(rules.get(m.merchantKey))], reason: "You already have a different rule for this merchant", categoryId: undefined });
    else finalMatched.push(m);
  }
  const newRules = new Map();
  for (const m of finalMatched) if (m.merchantKey && !rules.has(m.merchantKey)) newRules.set(m.merchantKey, m.categoryId);

  // Amounts in the tab that no CSV purchase has (often several purchases added together,
  // or ones paid another way).
  const csvAmounts = new Set(transactions.map((t) => t.amountCents));
  const tabOnly = [];
  for (const column of columns) {
    for (const amount of column.amounts) if (!csvAmounts.has(amount)) tabOnly.push({ column: column.name.trim(), amountCents: amount });
  }
  const clean = ({ categoryId, ...rest }) => rest;
  return {
    matched: finalMatched,
    ambiguous: ambiguous.map(clean),
    unmatched,
    tabOnly,
    otherColumns,
    rules: [...newRules].map(([merchantKey, categoryId]) => ({ merchantKey, categoryId }))
  };
}

module.exports = { bootstrapReport };
