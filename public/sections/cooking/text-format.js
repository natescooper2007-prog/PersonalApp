// Plain-text versions of the lists for "Copy" (Notes, a message). No DOM here,
// so the tests can import it.

// Grocery list: category headings, one unchecked item per line with the amount
// first ("2 onions"), a blank line between groups, in the order shown.
export function groceryText(categories) {
  return (categories || [])
    .map((category) => {
      const lines = category.items
        .filter((item) => !item.checked)
        .map((item) => (item.amount ? `${item.amount} ${item.name}` : item.name));
      return lines.length ? [category.label, ...lines].join("\n") : null;
    })
    .filter(Boolean)
    .join("\n\n");
}

// Sometimes list: one name per line, in the order shown.
export function sometimesText(items) {
  return (items || []).map((item) => item.name).join("\n");
}
