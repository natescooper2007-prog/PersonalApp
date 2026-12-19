// Available now: dragons you don't own that can be bred right now (permanent,
// limited ones on sale, and the current event's), 50 at a time.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, availabilityTag, badge, createToast, errorBox, loading, searchBox, setChildren } from "./common.js";

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Available now");
  setBack(BASE, "Back to DragonVale");
  const toast = createToast();
  const state = { q: "", page: 1, dragons: [], total: 0, event: null, open: null, combos: new Map(), busy: new Set() };
  const summary = el("p", { class: "muted dv-hint", "aria-live": "polite" });
  const list = el("ul", { class: "card dv-available-list" });
  const more = el("div", { class: "dv-more" });
  let token = 0;

  async function load({ append = false } = {}) {
    const mine = ++token;
    if (!append) { state.page = 1; setChildren(list, el("li", {}, loading())); }
    try {
      const data = await api.get(`${API}/available?page=${state.page}${state.q ? `&q=${encodeURIComponent(state.q)}` : ""}`);
      if (mine !== token) return;
      state.dragons = append ? [...state.dragons, ...data.dragons] : data.dragons;
      Object.assign(state, { total: data.total, event: data.event });
      draw();
    } catch (error) {
      if (mine === token) setChildren(list, el("li", {}, errorBox(error)));
    }
  }

  async function toggleCombo(dragon) {
    state.open = state.open === dragon.id ? null : dragon.id;
    draw();
    if (state.open && !state.combos.has(dragon.id)) {
      try {
        const detail = await api.get(`${API}/dragons/${dragon.id}`);
        state.combos.set(dragon.id, detail.combo);
      } catch (error) {
        state.combos.set(dragon.id, { lines: [error.message] });
      }
      draw();
    }
  }

  async function add(dragon) {
    if (state.busy.has(dragon.id)) return;
    state.busy.add(dragon.id);
    draw();
    try {
      const result = await api.post(`${API}/breeding`, { dragonId: dragon.id });
      dragon.onList = true;
      toast.show(`Added ${dragon.name}${result.kind === "event" ? ` under ${result.eventName}` : ""}.`);
    } catch (error) {
      if (error.status === 409) dragon.onList = true;
      toast.show(error.message, { error: error.status !== 409 });
    } finally {
      state.busy.delete(dragon.id);
      draw();
    }
  }

  function row(dragon) {
    const combo = state.combos.get(dragon.id);
    const open = state.open === dragon.id;
    return el("li", { class: "dv-available-row" },
      el("div", { class: "dv-available-line" },
        badge(dragon, "dv-badge-sm"),
        el("a", { class: "dv-row-copy", href: `${BASE}/dragon/${dragon.id}` },
          el("span", { class: "dv-row-name" }, dragon.name),
          el("span", { class: "dv-row-meta" }, dragon.elements.join(", "))),
        availabilityTag(dragon.availability, { short: true })),
      el("div", { class: "dv-row-buttons" },
        el("button", { type: "button", class: "button button-secondary", "aria-expanded": String(open), onclick: () => toggleCombo(dragon) }, open ? "Hide combo" : "Show combo"),
        dragon.onList
          ? el("a", { class: "button button-secondary", href: `${BASE}/breeding` }, icon("check"), "On list")
          : el("button", { type: "button", class: "button button-primary", disabled: state.busy.has(dragon.id), onclick: () => add(dragon) }, icon("plus"), "Add to breeding list")),
      open ? el("div", { class: "dv-combo-inline" }, combo
        ? [el("ul", { class: "dv-lines" }, combo.lines.map((line) => el("li", {}, line))),
          combo.suggestion ? el("p", { class: "dv-pair-text" }, "Suggested: ", combo.suggestion.parents.map((parent) => `${parent.name}${parent.owned ? " (owned)" : parent.buyable ? " (buy)" : ""}`).join(" + ")) : null]
        : loading("Looking up the combo…")) : null);
  }

  function draw() {
    summary.textContent = `${state.total} dragon${state.total === 1 ? "" : "s"} you don't own can be bred now${state.event ? `, including ${state.event.name}` : " (no event set)"}.`;
    setChildren(list, state.dragons.length ? state.dragons.map(row) : el("li", { class: "muted dv-empty" }, state.q ? "Nothing matches." : "Nothing to breed right now: you own them all."));
    setChildren(more, state.dragons.length < state.total
      ? el("button", { type: "button", class: "button button-secondary dv-wide", onclick: () => { state.page += 1; load({ append: true }); } }, `Show more (${state.total - state.dragons.length} left)`)
      : null);
  }

  root.append(el("div", { class: "dv-page" },
    searchBox({ placeholder: "Filter by name", label: "Filter available dragons", onInput: (q) => { state.q = q; load(); } }),
    summary, list, more, toast.node));
  await load();
  return () => toast.hide();
}
