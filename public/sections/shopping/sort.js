// Shopping: brand order inside a group. No imports, so the tests can load it in Node.
//   price_asc / price_desc  by price step (half steps between), then name; brands without a
//                           price always last (they're never placed by a guess)
//   name                    A to Z, ignoring case and accents
//   custom                  "My order" (the saved positions)
export function sortBrands(brands, mode) {
  const name = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  const list = [...brands];
  if (mode === "name") return list.sort(name);
  if (mode === "custom") return list.sort((a, b) => a.position - b.position || name(a, b));
  // Brands without a price go last either way: they're never placed by a guess.
  const direction = mode === "price_desc" ? -1 : 1;
  return list.sort((a, b) => {
    if (a.tier === null && b.tier === null) return name(a, b);
    if (a.tier === null) return 1;
    if (b.tier === null) return -1;
    return direction * (a.tier - b.tier) || name(a, b);
  });
}
