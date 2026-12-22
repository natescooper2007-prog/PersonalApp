// My rift dragons: the dragons you have in the Rift, each with its trait and a
// count (the same dragon can be listed once per trait). A name the app doesn't
// know is looked up on the wiki when you add it; no wiki page = unable to save.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import {
  API, BASE, allTraits, createToast, dragonNameInput, errorBox, loading, setChildren, traitPicker, traitWords
} from "./common.js";

export async function render(root, { api, setTitle, setBack }) {
  setTitle("My rift dragons");
  setBack(`${BASE}/rift`, "Back to Rift breeding");
  const toast = createToast();
  const state = { dragons: null, busy: false, found: undefined, trait: null };
  const list = el("div", { class: "dv-body" }, loading());
  const name = dragonNameInput(api, { label: "Dragon", placeholder: "Dragon name", name: "dragon" });
  const traitBox = el("div", { class: "dv-trait-box" });
  const lookup = el("p", { class: "muted dv-hint", "aria-live": "polite" });
  const count = el("input", { type: "number", class: "form-control dv-count-input", min: "1", max: "999", step: "1", value: "1", inputmode: "numeric", "aria-label": "How many" });
  const status = el("p", { class: "dv-form-status", role: "status" });
  const addButton = el("button", { type: "submit", class: "button button-primary" }, icon("plus"), "Add");
  let lookupToken = 0;

  function drawTraits(traits) {
    if (!traits.includes(state.trait)) state.trait = null;
    if (!traits.length) { setChildren(traitBox, el("p", { class: "muted dv-hint" }, "This dragon has no traits.")); return; }
    setChildren(traitBox, traitPicker(traits, { value: state.trait, label: "Trait", onPick: (trait) => { state.trait = trait; } }).node);
  }

  // As you type: is it in the app's database, and which traits can it have?
  async function check() {
    const typed = name.input.value.trim();
    const mine = ++lookupToken;
    if (!typed) { state.found = undefined; lookup.textContent = ""; drawTraits(allTraits()); return; }
    try {
      const { dragon } = await api.get(`${API}/rift/dragon?name=${encodeURIComponent(typed)}`);
      if (mine !== lookupToken) return;
      state.found = dragon;
      lookup.textContent = dragon
        ? `${dragon.name}: can have ${traitWords(dragon.traits)}.`
        : "Not in the app yet: Add looks it up on the wiki.";
      drawTraits(dragon ? dragon.traits : allTraits());
    } catch { /* the hint is optional */ }
  }
  let timer = null;
  name.input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(check, 250); });
  name.input.addEventListener("change", () => { clearTimeout(timer); check(); });

  const form = el("form", { class: "card dv-rift-add", "aria-label": "Add a rift dragon" },
    el("label", { class: "dv-field" }, el("span", { class: "dv-field-label" }, "Dragon"), name.node),
    lookup,
    el("div", { class: "dv-field" }, el("span", { class: "dv-field-label" }, "Trait"), traitBox),
    el("div", { class: "dv-rift-add-row" },
      el("label", { class: "dv-field dv-count-field" }, el("span", { class: "dv-field-label" }, "How many"), count),
      addButton),
    status);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (state.busy) return;
    const typed = name.input.value.trim();
    if (!typed) { name.input.focus(); return; }
    const n = Number(count.value);
    if (!Number.isInteger(n) || n < 1 || n > 999) { status.textContent = "How many: a whole number from 1 to 999."; status.className = "form-error"; return; }
    state.busy = true;
    addButton.disabled = true;
    status.className = "muted dv-form-status";
    status.textContent = state.found ? "Saving…" : "Looking it up on the wiki…";
    try {
      const result = await api.post(`${API}/rift/mine`, { name: typed, trait: state.trait, count: n });
      state.dragons = result.dragons;
      status.textContent = "";
      toast.show(`Added ${n > 1 ? `${n} × ` : ""}${result.added.name}${result.added.trait ? ` · ${result.added.trait}` : " · no trait"}.`);
      name.input.value = "";
      count.value = "1";
      state.trait = null;
      state.found = undefined;
      lookup.textContent = "";
      drawTraits(allTraits());
      drawList();
      name.input.focus();
    } catch (error) {
      status.className = "form-error";
      status.textContent = error.message;
    } finally {
      state.busy = false;
      addButton.disabled = false;
    }
  });

  async function change(request, message) {
    if (state.busy) return;
    state.busy = true;
    try {
      const result = await request();
      state.dragons = result.dragons;
      if (message) message();
    } catch (error) {
      toast.show(error.message, { error: true });
    } finally {
      state.busy = false;
      drawList();
    }
  }

  function row(entry) {
    const trait = el("select", { class: "form-control dv-select dv-trait-select", "aria-label": `${entry.dragon.name}'s trait` },
      el("option", { value: "" }, "No trait"),
      entry.traits.map((option) => el("option", { value: option }, option)));
    trait.value = entry.trait || "";
    trait.addEventListener("change", () => change(() => api.patch(`${API}/rift/mine/${entry.id}`, { trait: trait.value || null })));
    const setCount = (n) => change(() => api.patch(`${API}/rift/mine/${entry.id}`, { count: n }));
    const remove = () => change(() => api.delete(`${API}/rift/mine/${entry.id}`), () => toast.show(`Removed ${entry.dragon.name}${entry.trait ? ` · ${entry.trait}` : ""} from your Rift (still owned).`, {
      actionLabel: "Undo",
      onAction: () => change(() => api.post(`${API}/rift/mine`, { dragonId: entry.dragon.id, trait: entry.trait, count: entry.count }))
    }));
    return el("li", { class: "dv-rift-mine-row" },
      el("a", { class: "dv-row-copy", href: `${BASE}/dragon/${entry.dragon.id}` },
        el("span", { class: "dv-row-name" }, entry.dragon.name),
        el("span", { class: "dv-row-meta" }, entry.dragon.elements.join(", "))),
      el("div", { class: "dv-rift-mine-controls" },
        entry.traits.length ? trait : el("span", { class: "muted dv-no-trait" }, "No traits"),
        el("div", { class: "dv-stepper", role: "group", "aria-label": `How many ${entry.dragon.name}` },
          el("button", { type: "button", class: "dv-icon-button", "aria-label": "One fewer", disabled: entry.count <= 1, onclick: () => setCount(entry.count - 1) }, icon("minus")),
          el("span", { class: "dv-stepper-value", "aria-live": "polite" }, `×${entry.count}`),
          el("button", { type: "button", class: "dv-icon-button", "aria-label": "One more", disabled: entry.count >= 999, onclick: () => setCount(entry.count + 1) }, icon("plus"))),
        el("button", { type: "button", class: "dv-icon-button dv-danger-text", "aria-label": `Remove ${entry.dragon.name}${entry.trait ? ` · ${entry.trait}` : ""}`, onclick: remove }, icon("trash"))));
  }

  function drawList() {
    const total = state.dragons.reduce((sum, entry) => sum + entry.count, 0);
    setChildren(list,
      el("h2", { class: "section-heading" }, `In your Rift (${total})`),
      state.dragons.length
        ? el("ul", { class: "card dv-link-list" }, state.dragons.map(row))
        : el("p", { class: "card muted" }, "No rift dragons yet. Add the ones you have, with their traits, to see what you can breed."));
  }

  root.append(el("div", { class: "dv-page" }, form, list, toast.node));
  drawTraits(allTraits());
  const prefill = new URLSearchParams(location.search).get("dragon");
  if (prefill) { name.input.value = prefill; check(); }
  try {
    state.dragons = (await api.get(`${API}/rift/mine`)).dragons;
    drawList();
  } catch (error) {
    setChildren(list, errorBox(error));
  }
  return () => { clearTimeout(timer); toast.hide(); };
}
