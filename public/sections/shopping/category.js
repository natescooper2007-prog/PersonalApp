// Shopping → one category: price legend, a sticky jump bar of groups, sort and filters,
// and a card per brand (tap to expand: notes, website, edit). "My order" lets you drag.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { sortableList } from "../../js/drag-list.js";
import { STATUS_LABELS, priceMark, setChildren, tierChoices, tierText } from "./common.js";
import { sortBrands } from "./sort.js";

const API = "/api/shopping";
const SORTS = [
  ["price_asc", "Price: low to high"],
  ["price_desc", "Price: high to low"],
  ["name", "Name: A to Z"],
  ["custom", "My order"]
];
const TAG_PREVIEW = 10;

export async function renderCategory(root, ctx, id) {
  const { api, setTitle, setBack, navigate } = ctx;
  setBack?.("/shopping", "Shopping");
  const page = el("div", { class: "sh-page sh-category-page" });
  root.replaceChildren(page);

  const state = {
    data: null,
    open: new Set(),
    editing: null, // brand id, or "new:<groupId>"
    tags: new Set(),
    min: null,
    max: null,
    showAllTags: false,
    confirmDelete: null,
    busy: false,
    menu: false
  };
  const status = el("p", { class: "sh-status", role: "status", hidden: true });
  let statusTimer = null;
  function say(message, error = false) {
    clearTimeout(statusTimer);
    status.textContent = message;
    status.classList.toggle("is-error", error);
    status.hidden = !message;
    if (message) statusTimer = setTimeout(() => { status.hidden = true; }, error ? 7000 : 3500);
  }

  const sorter = sortableList({
    isBusy: () => state.busy,
    onIdle: () => draw(),
    onMove: (brandId, index, list) => move(list.dataset.groupId, brandId, index)
  });

  async function load() {
    state.data = await api.get(`${API}/categories/${id}`);
    setTitle?.(state.data.category.title);
    document.title = `${state.data.category.title} · Hub`;
  }

  async function act(request, message) {
    state.busy = true;
    try {
      state.data = await request();
      if (message) say(message);
    } catch (error) {
      say(error.message, true);
    } finally {
      state.busy = false;
    }
    draw();
  }

  async function move(groupId, brandId, index) {
    const brands = sortBrands(state.data.brands.filter((brand) => brand.groupId === groupId), "custom");
    const ids = brands.map((brand) => brand.id).filter((value) => value !== brandId);
    ids.splice(index, 0, brandId);
    await act(() => api.put(`${API}/groups/${groupId}/order`, { ids }), "Order saved.");
  }

  // ---- Filters ----

  function visible(brand) {
    if (state.tags.size && ![...state.tags].every((tag) => brand.tags.some((own) => own.toLowerCase() === tag))) return false;
    if (state.min !== null && (brand.tier === null || brand.tier < state.min)) return false;
    if (state.max !== null && (brand.tier === null || brand.tier > state.max)) return false;
    return true;
  }
  const filtering = () => state.tags.size > 0 || state.min !== null || state.max !== null;

  function toggleTag(tag) {
    const key = tag.toLowerCase();
    if (state.tags.has(key)) state.tags.delete(key);
    else state.tags.add(key);
    draw();
  }

  // ---- Pieces ----

  function legendStrip() {
    const legend = state.data.category.legend || [];
    if (!legend.length) return null;
    return el("div", { class: "sh-legend", role: "list", "aria-label": "Price legend" },
      legend.map((row) => el("span", { class: "sh-legend-item", role: "listitem" },
        el("span", { class: "sh-legend-symbol" }, tierText(row.tier)),
        el("span", { class: "sh-legend-label" }, row.label))));
  }

  function jumpBar(groups) {
    const named = groups.filter((group) => group.name);
    if (named.length < 2) return null;
    return el("nav", { class: "sh-jump", "aria-label": "Jump to a group" },
      named.map((group) => el("button", {
        type: "button",
        class: "sh-jump-link",
        onclick: () => {
          const target = page.querySelector(`[data-section="${group.id}"]`);
          if (!target) return;
          const offset = (page.querySelector(".sh-sticky")?.offsetHeight || 0) + 60;
          window.scrollTo({ top: target.getBoundingClientRect().top + window.scrollY - offset, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
        }
      }, group.name)));
  }

  function controls() {
    const legend = state.data.category.legend || [];
    const steps = tierChoices(legend);
    const sort = el("select", { class: "form-control sh-select", "aria-label": "Sort brands" },
      SORTS.map(([value, label]) => el("option", { value, selected: state.data.category.sortMode === value }, label)));
    sort.addEventListener("change", () => act(() => api.patch(`${API}/categories/${id}`, { sortMode: sort.value })));
    const bound = (label, value, onChange) => {
      const select = el("select", { class: "form-control sh-select sh-select-price", "aria-label": label },
        el("option", { value: "" }, label === "Lowest price" ? "Any" : "Any"),
        steps.map((step) => el("option", { value: String(step), selected: value === step }, tierText(step))));
      select.addEventListener("change", () => { onChange(select.value === "" ? null : Number(select.value)); draw(); });
      return select;
    };
    return el("div", { class: "sh-controls" },
      el("label", { class: "sh-control" }, el("span", { class: "sh-control-label" }, "Sort"), sort),
      el("div", { class: "sh-control sh-control-price" },
        el("span", { class: "sh-control-label", id: `sh-price-${id}` }, "Price"),
        el("div", { class: "sh-price-range", role: "group", "aria-labelledby": `sh-price-${id}` },
          bound("Lowest price", state.min, (value) => { state.min = value; }),
          el("span", { class: "sh-range-dash", "aria-hidden": "true" }, "to"),
          bound("Highest price", state.max, (value) => { state.max = value; }))));
  }

  function tagCloud() {
    const counts = new Map();
    for (const brand of state.data.brands) {
      for (const tag of brand.tags) {
        const key = tag.toLowerCase();
        const entry = counts.get(key) || { tag, count: 0 };
        entry.count += 1;
        counts.set(key, entry);
      }
    }
    const all = [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    if (!all.length) return null;
    const active = all.filter((entry) => state.tags.has(entry.tag.toLowerCase()));
    const rest = all.filter((entry) => !state.tags.has(entry.tag.toLowerCase()));
    const shown = state.showAllTags ? rest : rest.slice(0, Math.max(0, TAG_PREVIEW - active.length));
    return el("div", { class: "sh-tag-cloud", role: "group", "aria-label": "Filter by tag" },
      [...active, ...shown].map((entry) => tagChip(entry.tag, { count: entry.count })),
      rest.length > shown.length || state.showAllTags
        ? el("button", { type: "button", class: "sh-chip sh-chip-more", onclick: () => { state.showAllTags = !state.showAllTags; draw(); } },
          state.showAllTags ? "Fewer" : `+${rest.length - shown.length} more`)
        : null,
      filtering()
        ? el("button", { type: "button", class: "sh-chip sh-chip-clear", onclick: () => { state.tags.clear(); state.min = null; state.max = null; draw(); } },
          icon("minus"), el("span", {}, "Clear filters"))
        : null);
  }

  function tagChip(tag, { count = null } = {}) {
    const on = state.tags.has(tag.toLowerCase());
    return el("button", {
      type: "button",
      class: `sh-chip${on ? " is-on" : ""}`,
      "aria-pressed": String(on),
      onclick: (event) => { event.stopPropagation(); toggleTag(tag); }
    }, tag, count !== null && count > 1 ? el("span", { class: "sh-chip-count" }, String(count)) : null);
  }

  // ---- Cards ----

  function card(brand, { custom }) {
    const open = state.open.has(brand.id);
    const editing = state.editing === brand.id;
    const legend = state.data.category.legend || [];
    const toggle = () => {
      if (open) state.open.delete(brand.id);
      else state.open.add(brand.id);
      state.editing = null;
      state.confirmDelete = null;
      draw();
    };
    const row = el("li", { class: `sh-card${open ? " is-open" : ""}${brand.status !== "complete" ? ` is-${brand.status}` : ""}`, "data-item-id": brand.id, id: `brand-${brand.id}` });
    const handle = custom ? el("button", {
      type: "button",
      class: "sh-handle",
      "aria-label": `Reorder ${brand.name}. Drag, or use the up and down arrow keys.`
    }, icon("grip")) : null;
    if (handle) {
      handle.addEventListener("pointerdown", (event) => sorter.start(event, row));
      handle.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const siblings = [...row.parentElement.children];
        const index = siblings.indexOf(row) + (event.key === "ArrowUp" ? -1 : 1);
        if (index >= 0 && index < siblings.length) move(brand.groupId, brand.id, index);
      });
    }
    const head = el("button", {
      type: "button",
      class: "sh-card-head",
      "aria-expanded": String(open),
      "aria-controls": `brand-more-${brand.id}`,
      onclick: toggle
    },
      el("span", { class: "sh-card-titles" },
        el("span", { class: "sh-name" }, brand.name),
        brand.origin ? el("span", { class: "sh-origin" }, brand.origin) : null),
      priceMark(brand.tier, legend));

    const detail = editing ? editForm(brand) : el("div", { class: "sh-more-inner" },
      brand.notes ? el("p", { class: "sh-notes" }, brand.notes) : el("p", { class: "muted sh-notes" }, "No notes yet."),
      brand.url ? el("a", { class: "sh-site", href: brand.url, target: "_blank", rel: "noopener noreferrer" },
        icon("external"), el("span", {}, new URL(brand.url).hostname.replace(/^www\./, ""))) : null,
      state.confirmDelete === brand.id
        ? el("div", { class: "sh-card-actions" },
          el("span", { class: "sh-confirm" }, `Delete ${brand.name}?`),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirmDelete = null; draw(); } }, "Keep"),
          el("button", {
            type: "button",
            class: "button button-danger",
            onclick: async () => {
              state.busy = true;
              try {
                await api.delete(`${API}/brands/${brand.id}`);
                state.open.delete(brand.id);
                state.confirmDelete = null;
                await load();
                say(`${brand.name} deleted.`);
              } catch (error) {
                say(error.message, true);
              } finally {
                state.busy = false;
              }
              draw();
            }
          }, "Delete"))
        : el("div", { class: "sh-card-actions" },
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editing = brand.id; draw(); page.querySelector(`#brand-${brand.id} input`)?.focus(); } },
            icon("edit"), el("span", {}, "Edit")),
          brand.url ? null : el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editing = brand.id; draw(); page.querySelector(`#brand-${brand.id} input[type=url]`)?.focus(); } },
            icon("link"), el("span", {}, "Add link")),
          el("button", { type: "button", class: "button button-secondary sh-delete", "aria-label": `Delete ${brand.name}`, onclick: () => { state.confirmDelete = brand.id; draw(); } },
            icon("trash"))));

    setChildren(row,
      el("div", { class: "sh-card-top" }, handle, head),
      brand.tags.length ? el("div", { class: "sh-card-tags" }, brand.tags.map((tag) => tagChip(tag))) : null,
      brand.standout ? el("p", { class: "sh-standout" }, icon("star"), el("span", {}, brand.standout)) : null,
      STATUS_LABELS[brand.status] ? el("p", { class: `sh-flag is-${brand.status}` }, STATUS_LABELS[brand.status]) : null,
      el("div", { class: "sh-more", id: `brand-more-${brand.id}`, "aria-hidden": String(!open), inert: !open }, detail));
    return row;
  }

  function editForm(brand) {
    const isNew = !brand.id;
    const legend = state.data.category.legend || [];
    const field = (label, control) => el("label", { class: "sh-field" }, el("span", { class: "sh-field-label" }, label), control);
    const name = el("input", { class: "form-control", value: brand.name || "", maxlength: "120", required: true, autocomplete: "off" });
    const price = el("select", { class: "form-control" },
      el("option", { value: "" }, "No price yet"),
      tierChoices(legend, brand.tier).map((step) => el("option", { value: String(step), selected: brand.tier === step }, tierText(step))));
    const tags = el("input", { class: "form-control", value: (brand.tags || []).join(", "), placeholder: "neutral colors, real leather", autocomplete: "off" });
    const standout = el("input", { class: "form-control", value: brand.standout || "", maxlength: "200", autocomplete: "off" });
    const origin = el("input", { class: "form-control", value: brand.origin || "", maxlength: "120", autocomplete: "off" });
    const url = el("input", { class: "form-control", type: "url", inputmode: "url", value: brand.url || "", placeholder: "https://…", autocomplete: "off" });
    const notes = el("textarea", { class: "form-control", rows: "3", maxlength: "2000" });
    notes.value = brand.notes || "";
    const finished = el("input", { type: "checkbox", class: "st-toggle-box", checked: brand.status === "partial" });
    const save = el("button", { type: "submit", class: "button button-primary" }, isNew ? "Add brand" : "Save");
    const form = el("form", { class: "sh-edit", novalidate: true },
      field("Name", name),
      el("div", { class: "sh-field-row" }, field("Price", price), field("Origin", origin)),
      field("Tags (comma separated)", tags),
      field("Standout product", standout),
      field("Notes", notes),
      field("Website", url),
      el("label", { class: "sh-check" }, finished, el("span", {}, "Mark the note as unfinished")),
      el("div", { class: "sh-card-actions" },
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editing = null; draw(); } }, "Cancel"),
        save));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const body = {
        name: name.value,
        tier: price.value === "" ? null : Number(price.value),
        tierText: null,
        tags: tags.value.split(",").map((tag) => tag.trim()).filter(Boolean),
        standout: standout.value,
        origin: origin.value,
        notes: notes.value,
        url: url.value,
        status: finished.checked ? "partial"
          : price.value === "" && !tags.value.trim() && !standout.value.trim() && !origin.value.trim() && !notes.value.trim() ? "no_details" : "complete"
      };
      save.disabled = true;
      state.busy = true;
      try {
        state.data = isNew
          ? await api.post(`${API}/categories/${id}/brands`, { ...body, groupId: brand.groupId })
          : await api.patch(`${API}/brands/${brand.id}`, body);
        state.editing = null;
        say(isNew ? `${body.name.trim()} added.` : "Saved.");
      } catch (error) {
        say(error.message, true);
        save.disabled = false;
      } finally {
        state.busy = false;
      }
      draw();
    });
    return form;
  }

  // ---- Page ----

  function header() {
    const { category, brands } = state.data;
    const priced = brands.filter((brand) => brand.tier !== null).map((brand) => brand.tier);
    const menu = state.menu
      ? el("div", { class: "sh-menu" },
        el("a", { class: "button button-secondary", href: `/shopping/${id}/update` }, icon("note"), el("span", {}, "Update from notes")),
        state.confirmDelete === "category"
          ? el("div", { class: "sh-card-actions" },
            el("span", { class: "sh-confirm" }, `Delete ${category.title} and its ${brands.length} brands?`),
            el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirmDelete = null; draw(); } }, "Keep"),
            el("button", {
              type: "button",
              class: "button button-danger",
              onclick: async () => {
                try {
                  await api.delete(`${API}/categories/${id}`);
                  navigate("/shopping");
                } catch (error) {
                  say(error.message, true);
                }
              }
            }, "Delete"))
          : el("button", { type: "button", class: "button button-secondary sh-delete", onclick: () => { state.confirmDelete = "category"; draw(); } },
            icon("trash"), el("span", {}, "Delete category")))
      : null;
    return el("header", { class: "sh-hero" },
      el("div", { class: "sh-hero-row" },
        el("div", { class: "sh-hero-text" },
          el("h2", { class: "sh-hero-title" }, category.title),
          el("p", { class: "sh-hero-meta" },
            `${brands.length} brand${brands.length === 1 ? "" : "s"}`,
            priced.length ? el("span", { class: "sh-dot", "aria-hidden": "true" }, "·") : null,
            priced.length ? el("span", {}, `${tierText(Math.min(...priced))} to ${tierText(Math.max(...priced))}`) : null)),
        el("a", { class: "button button-secondary sh-update", href: `/shopping/${id}/update` }, icon("note"), el("span", {}, "Update")),
        el("button", {
          type: "button",
          class: "sh-icon-button",
          "aria-label": "More for this category",
          "aria-expanded": String(state.menu),
          onclick: () => { state.menu = !state.menu; state.confirmDelete = null; draw(); }
        }, icon("more"))),
      menu,
      legendStrip());
  }

  function groupSection(group, custom) {
    const sortMode = state.data.category.sortMode;
    const all = state.data.brands.filter((brand) => brand.groupId === group.id);
    const shown = sortBrands(all.filter(visible), sortMode);
    const adding = state.editing === `new:${group.id}`;
    if (!shown.length && filtering()) return null;
    const list = el("ul", { class: "sh-cards", "data-group-id": group.id }, shown.map((brand) => card(brand, { custom: custom && !filtering() })));
    return el("section", { class: "sh-group", "data-section": group.id, "aria-label": group.name || "Brands" },
      group.name ? el("h3", { class: "sh-group-title" }, el("span", {}, group.name), el("span", { class: "sh-group-count" }, String(shown.length))) : null,
      list,
      adding
        ? el("div", { class: "sh-card is-open sh-card-new" }, editForm({ groupId: group.id, tags: [], tier: null }))
        : filtering() ? null : el("button", { type: "button", class: "sh-add", onclick: () => { state.editing = `new:${group.id}`; draw(); page.querySelector(".sh-card-new input")?.focus(); } },
          icon("plus"), el("span", {}, group.name ? `Add to ${group.name}` : "Add a brand")));
  }

  function draw() {
    if (sorter.isDragging()) return;
    const { groups, brands, category } = state.data;
    const custom = category.sortMode === "custom";
    const matched = brands.filter(visible).length;
    const sections = groups.map((group) => groupSection(group, custom)).filter(Boolean);
    setChildren(page,
      header(),
      el("div", { class: "sh-sticky" }, jumpBar(groups), controls()),
      tagCloud(),
      filtering() ? el("p", { class: "muted sh-filter-line", "aria-live": "polite" }, `${matched} of ${brands.length} brands match.`) : null,
      custom && !filtering() ? el("p", { class: "muted sh-hint" }, "Drag the handles to set your order.") : null,
      sections.length ? sections : el("div", { class: "card sh-empty" }, el("p", {}, filtering() ? "No brand matches those filters." : "No brands yet.")),
      status);
  }

  try {
    await load();
  } catch (error) {
    page.append(el("p", { class: "view-error", role: "alert" }, error.message));
    return undefined;
  }
  // From search: /shopping/<id>#brand-<n> opens and shows that brand.
  const target = /^#brand-([1-9]\d*)$/.exec(location.hash)?.[1];
  if (target && state.data.brands.some((brand) => brand.id === target)) state.open.add(target);
  draw();
  if (target) page.querySelector(`#brand-${target}`)?.scrollIntoView({ block: "center" });
  return () => { clearTimeout(statusTimer); sorter.dispose(); };
}
