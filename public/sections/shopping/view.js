// Shopping: categories of brands from your own notes.
//   /shopping              categories and a search across all of them
//   /shopping/new          paste notes -> review -> save
//   /shopping/<id>         one category: legend, jump bar, sort and filters, brand cards
//   /shopping/<id>/update  re-paste notes -> what would change -> apply
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { loadStylesheet, priceMark, setChildren } from "./common.js";

const API = "/api/shopping";

export async function render(root, ctx) {
  await loadStylesheet();
  const subpath = ctx.subpath || "";
  if (subpath === "/new") {
    const { renderEditor } = await import("./editor.js");
    return renderEditor(root, ctx, null);
  }
  const update = /^\/([1-9]\d{0,17})\/update\/?$/.exec(subpath);
  if (update) {
    const { renderEditor } = await import("./editor.js");
    return renderEditor(root, ctx, update[1]);
  }
  const one = /^\/([1-9]\d{0,17})\/?$/.exec(subpath);
  if (one) {
    const { renderCategory } = await import("./category.js");
    return renderCategory(root, ctx, one[1]);
  }
  if (subpath && subpath !== "/") {
    ctx.navigate("/shopping", { replace: true });
    return undefined;
  }
  return renderList(root, ctx);
}

function priceSpan(category) {
  if (category.minTier === null) return null;
  const low = priceMark(category.minTier, [], { size: "small" });
  if (category.maxTier === category.minTier) return low;
  return el("span", { class: "sh-range" }, low, el("span", { class: "sh-range-dash", "aria-hidden": "true" }, "–"),
    priceMark(category.maxTier, [], { size: "small" }));
}

async function renderList(root, { api }) {
  const page = el("div", { class: "sh-page" });
  root.replaceChildren(page);
  let data;
  try {
    data = await api.get(API);
  } catch (error) {
    page.append(el("p", { class: "view-error", role: "alert" }, error.message));
    return undefined;
  }

  const results = el("div", { class: "sh-results", "aria-live": "polite" });
  const search = el("input", {
    type: "search",
    class: "form-control sh-search",
    placeholder: "Search brands, tags, products…",
    "aria-label": "Search every category",
    autocomplete: "off"
  });
  const list = el("div", { class: "sh-category-list" });
  let timer = null;
  let seq = 0;

  async function runSearch() {
    const query = search.value.trim();
    const mine = ++seq;
    list.hidden = query.length >= 2;
    if (query.length < 2) { setChildren(results); return; }
    try {
      const { results: found } = await api.get(`${API}/search?q=${encodeURIComponent(query)}`);
      if (mine !== seq) return;
      setChildren(results, found.length
        ? el("ul", { class: "sh-result-list" }, found.map((brand) => el("li", {},
          el("a", { class: "card sh-result", href: `/shopping/${brand.categoryId}#brand-${brand.id}` },
            el("span", { class: "sh-result-main" },
              el("strong", { class: "sh-result-name" }, brand.name),
              el("span", { class: "muted sh-result-where" }, [brand.categoryTitle, brand.standout].filter(Boolean).join(" · "))),
            priceMark(brand.tier, [], { size: "small" })))))
        : el("p", { class: "muted sh-empty-line" }, `Nothing matches “${query}”.`));
    } catch (error) {
      if (mine === seq) setChildren(results, el("p", { class: "view-error", role: "alert" }, error.message));
    }
  }
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(runSearch, 200); });

  setChildren(list,
    data.categories.length
      ? data.categories.map((category) => el("a", { class: "sh-category", href: `/shopping/${category.id}` },
        el("span", { class: "sh-category-title" }, category.title),
        el("span", { class: "sh-category-meta" },
          el("span", {}, `${category.brands} brand${category.brands === 1 ? "" : "s"}`),
          priceSpan(category)),
        el("span", { class: "sh-category-go", "aria-hidden": "true" }, icon("chevron"))))
      : el("div", { class: "card sh-empty" },
        el("p", { class: "sh-empty-title" }, "Start a category"),
        el("p", { class: "muted" }, "Paste your notes about brands you like (bags, shoes, skincare…). Claude sorts them into a list you check before it's saved.")),
    el("a", { class: "button button-primary sh-new", href: "/shopping/new" }, icon("plus"), el("span", {}, "New category")));

  setChildren(page, el("div", { class: "sh-search-wrap" }, icon("search"), search), results, list);
  return () => clearTimeout(timer);
}
