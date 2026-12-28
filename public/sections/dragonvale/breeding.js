// Breeding list: event combos first (when an event is set), then permanent.
// "Got it" ticks are saved at once; when you leave the page (another page,
// closing or hiding the app) the ticked combos move to My dragons, and the
// "Moved to My dragons" card offers Undo for a day.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { pairRow } from "./odds.js";
import { API, BASE, availabilityTag, createToast, dragonNameInput, errorBox, loading, ownedChip, prefs, segmented, setChildren, starButton } from "./common.js";

const COMMIT_URL = `${API}/breeding/commit`;

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Breeding");
  setBack(BASE, "Back to DragonVale");
  const toast = createToast();
  // addMode: "dragon" (type the dragon you want) or "parents" (type two parents,
  // pick what they make). pair: the typed parents and the /children answer.
  const state = {
    data: null, busy: false, editing: null, confirming: null, error: null, ticked: false,
    favoritesOnly: prefs.get("breeding.favorites", "0") === "1",
    addMode: "dragon", pair: { a: "", b: "", result: null, selected: null, error: null }
  };
  const page = el("div", { class: "dv-page dv-breeding" }, loading());
  root.append(page, toast.node);
  let disposed = false;

  // Leaving: move ticked combos. sendBeacon survives the page closing.
  function commit({ beacon = false } = {}) {
    if (!state.ticked) return;
    state.ticked = false;
    if (beacon && navigator.sendBeacon) {
      navigator.sendBeacon(COMMIT_URL, new Blob(["{}"], { type: "application/json" }));
    } else {
      api.post(COMMIT_URL).catch(() => {});
    }
  }
  const onHide = () => { if (document.visibilityState === "hidden") commit({ beacon: true }); };
  const onShow = () => { if (document.visibilityState === "visible" && !disposed) load(); };
  const onPageHide = () => commit({ beacon: true });
  document.addEventListener("visibilitychange", onHide);
  document.addEventListener("visibilitychange", onShow);
  window.addEventListener("pagehide", onPageHide);

  async function load() {
    try {
      state.data = await api.get(`${API}/breeding`);
      state.ticked = [...state.data.eventCombos, ...state.data.permanentCombos, ...state.data.otherEventCombos].some((entry) => entry.gotIt);
      state.error = null;
    } catch (error) {
      state.error = error;
    }
    if (!disposed) draw();
  }

  async function run(action, success) {
    if (state.busy) return;
    state.busy = true;
    draw();
    try {
      const result = await action();
      if (result?.permanentCombos) state.data = result;
      if (success) toast.show(typeof success === "function" ? success(result) : success);
    } catch (error) {
      toast.show(error.message, { error: true });
      if (error.status === 404 || error.status === 409) await load();
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  async function setGotIt(entry, gotIt, box) {
    entry.gotIt = gotIt;
    if (gotIt) state.ticked = true;
    box.closest(".dv-combo-row")?.classList.toggle("is-got", gotIt);
    drawTickNote();
    try {
      await api.patch(`${API}/breeding/${entry.id}`, { gotIt });
    } catch (error) {
      entry.gotIt = !gotIt;
      box.checked = !gotIt;
      box.closest(".dv-combo-row")?.classList.toggle("is-got", !gotIt);
      toast.show(error.message, { error: true });
      drawTickNote();
    }
  }

  const tickNote = el("p", { class: "dv-tick-note", role: "status" });
  function drawTickNote() {
    const count = state.data ? [...state.data.eventCombos, ...state.data.permanentCombos, ...state.data.otherEventCombos].filter((entry) => entry.gotIt).length : 0;
    tickNote.hidden = !count;
    tickNote.textContent = count ? `${count} ticked: ${count === 1 ? "it moves" : "they move"} to My dragons when you leave this page.` : "";
  }

  function addCard() {
    const modes = segmented({
      options: [["dragon", "By dragon"], ["parents", "By parents"]],
      value: state.addMode,
      label: "Add by",
      onChange: (mode) => { state.addMode = mode; draw(); }
    });
    return el("div", { class: "card dv-add-combo" }, modes, state.addMode === "parents" ? parentsForm() : addForm());
  }

  // Two parents -> the child the wiki names for them (picked for you), or
  // anything else they can breed now.
  function parentsForm() {
    const a = dragonNameInput(api, { label: "First parent", placeholder: "First parent", name: "parentA" });
    const b = dragonNameInput(api, { label: "Second parent", placeholder: "Second parent", name: "parentB" });
    a.input.value = state.pair.a;
    b.input.value = state.pair.b;
    a.input.id = "dv-pair-a";
    const remember = () => { state.pair.a = a.input.value; state.pair.b = b.input.value; };
    a.input.addEventListener("input", remember);
    b.input.addEventListener("input", remember);
    const form = el("form", { class: "dv-parent-form" },
      el("label", { class: "dv-field-label", for: "dv-pair-a" }, "Breed these two"),
      el("div", { class: "dv-parent-inputs" }, a.node, el("span", { class: "dv-plus", "aria-hidden": "true" }, "+"), b.node),
      el("button", { type: "submit", class: "button button-secondary", disabled: state.busy }, icon("search"), "See what they make"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      remember();
      const [first, second] = [state.pair.a.trim(), state.pair.b.trim()];
      if (!first) { a.input.focus(); return; }
      if (!second) { b.input.focus(); return; }
      findChildren(first, second);
    });
    return el("div", { class: "dv-pair-mode" }, form, pairResults());
  }

  async function findChildren(first, second) {
    if (state.busy) return;
    state.busy = true;
    state.pair.error = null;
    draw();
    try {
      const result = await api.get(`${API}/children?a=${encodeURIComponent(first)}&b=${encodeURIComponent(second)}`);
      // The wiki's named child comes first and is picked for you.
      const pick = result.exact.find((entry) => !entry.onList);
      state.pair = { ...state.pair, result, selected: pick?.id || null };
    } catch (error) {
      state.pair = { ...state.pair, result: null, selected: null, error };
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  function childOption(entry) {
    const radio = el("input", {
      type: "radio",
      name: "dv-child",
      class: "dv-child-radio",
      value: entry.id,
      checked: state.pair.selected === entry.id,
      disabled: entry.onList
    });
    radio.addEventListener("change", () => { state.pair.selected = entry.id; drawAddChild(); });
    return el("li", {},
      el("label", { class: `dv-child${entry.onList ? " is-on-list" : ""}` },
        radio,
        el("span", { class: "dv-child-copy" },
          el("span", { class: "dv-child-name" }, entry.name),
          el("span", { class: "dv-combo-tags" },
            availabilityTag(entry.availability, { short: true }),
            entry.percent ? el("span", { class: "dv-tag", title: "The wiki's base odds: an estimate" }, `≈ ${entry.percent}`) : null,
            entry.cave && entry.cave !== "Normal" ? el("span", { class: "dv-tag" }, `${entry.cave === "Coop" ? "Co-op" : entry.cave} cave`) : null,
            ...(entry.notes || []).map((note) => el("span", { class: "dv-tag" }, note)),
            entry.owned ? ownedChip() : null,
            entry.onList ? el("span", { class: "dv-tag" }, "On your list") : null))));
  }

  let drawAddChild = () => {};
  function pairResults() {
    const { result, error } = state.pair;
    if (error) return errorBox(error);
    if (!result) return el("p", { class: "muted dv-hint" }, "If the wiki names these two as the parents of a dragon, it's picked for you. Otherwise you get everything they can breed right now, by the wiki's breeding rules.");
    const [first, second] = result.parents;
    const all = [...result.exact, ...result.possible];
    const chosen = () => all.find((entry) => entry.id === state.pair.selected) || null;
    const options = (entries) => el("ul", { class: "dv-child-list", role: "radiogroup", "aria-label": "Dragon to add" }, entries.map(childOption));
    const add = () => run(async () => {
      const added = await api.post(`${API}/breeding`, { dragonId: chosen().id, parentA: first.name, parentB: second.name });
      state.pair = { a: "", b: "", result: null, selected: null, error: null };
      return added;
    }, (added) => `Added ${added.added}${added.kind === "event" ? ` under ${added.eventName}` : ""}.`);
    const addChild = el("button", { type: "button", class: "button button-primary dv-add-child", onclick: add });
    drawAddChild = () => {
      const pick = chosen();
      addChild.disabled = state.busy || !pick;
      setChildren(addChild, icon("plus"), pick ? `Add ${pick.name}` : "Pick a dragon to add");
    };
    drawAddChild();
    if (result.cannotBreed) {
      return el("div", { class: "dv-pair-results", "aria-live": "polite" },
        el("p", { class: "dv-pair-title" }, `${first.name} + ${second.name}`),
        el("p", { class: "dv-hint" }, "These two can't breed together (opposite primaries, or a dragon that can't be a parent)."));
    }
    return el("div", { class: "dv-pair-results", "aria-live": "polite" },
      el("p", { class: "dv-pair-title" }, `${first.name} + ${second.name}`),
      result.exactNotNow.length
        ? el("p", { class: "muted dv-hint" }, `${result.exactNotNow.map((entry) => entry.name).join(", ")} ${result.exactNotNow.length === 1 ? "needs" : "need"} these parents but can't be bred right now.`)
        : null,
      result.exact.length
        ? el("section", { class: "dv-child-group", "aria-label": "Needs these parents" },
          el("h3", { class: "dv-suggestion-label" }, result.exact.length === 1 ? "Needs exactly these parents" : "Need exactly these parents"),
          options(result.exact))
        : null,
      result.possible.length
        ? (result.exact.length
          ? el("details", { class: "dv-child-more" },
            el("summary", {}, `Other dragons they can make now (${result.possibleTotal})`),
            options(result.possible))
          : el("section", { class: "dv-child-group", "aria-label": "Can make now" },
            el("h3", { class: "dv-suggestion-label" }, `They can make now (${result.possibleTotal})`),
            options(result.possible)))
        : null,
      result.possibleTotal > result.possible.length
        ? el("p", { class: "muted dv-hint" }, `Showing the first ${result.possible.length}.`)
        : null,
      !all.length ? el("p", { class: "muted dv-hint" }, "Nothing these two can breed is available right now.") : null,
      all.length ? el("p", { class: "muted dv-hint" }, `≈ chances are estimates: ${result.assumptions} Dragons that need a trait aren't listed here; see Rift breeding.`) : null,
      all.length ? addChild : null);
  }

  function addForm() {
    const dragon = dragonNameInput(api, { label: "Dragon to breed", placeholder: "Dragon you want", name: "dragon" });
    const a = dragonNameInput(api, { label: "First parent (optional)", placeholder: "First parent", name: "parentA" });
    const b = dragonNameInput(api, { label: "Second parent (optional)", placeholder: "Second parent", name: "parentB" });
    const form = el("form", { class: "dv-parent-form" },
      el("label", { class: "dv-field-label", for: "dv-add-dragon" }, "Add a dragon"),
      dragon.node,
      el("details", { class: "dv-own-parents" }, el("summary", {}, "Type both parents yourself (optional)"),
        el("div", { class: "dv-parent-inputs" }, a.node, el("span", { class: "dv-plus", "aria-hidden": "true" }, "+"), b.node)),
      el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, icon("plus"), "Add"),
      el("p", { class: "muted dv-hint" }, "With no parents typed, the app looks up the combo and suggests a pair."));
    dragon.input.id = "dv-add-dragon";
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const name = dragon.input.value.trim();
      if (!name) { dragon.input.focus(); return; }
      run(async () => {
        const { dragons } = await api.get(`${API}/dragons?q=${encodeURIComponent(name)}`);
        const match = dragons.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
        if (!match) throw new Error(`No dragon is called “${name}”. Pick one from the suggestions.`);
        const result = await api.post(`${API}/breeding`, { dragonId: match.id, parentA: a.input.value, parentB: b.input.value });
        dragon.input.value = a.input.value = b.input.value = "";
        return result;
      }, (result) => `Added ${result.added}${result.kind === "event" ? ` under ${result.eventName}` : ""}.`);
    });
    return form;
  }

  function editPanel(entry) {
    const a = el("input", { type: "text", class: "form-control", value: entry.parentA || "", maxlength: "120", "aria-label": "First parent" });
    const b = el("input", { type: "text", class: "form-control", value: entry.parentB || "", maxlength: "120", "aria-label": "Second parent" });
    if (state.confirming === entry.id) {
      return el("div", { class: "dv-edit-panel", role: "group", "aria-label": `Remove ${entry.dragon.name}` },
        el("p", {}, `Remove ${entry.dragon.name} from your breeding list?`),
        el("div", { class: "dv-row-buttons" },
          el("button", { type: "button", class: "button button-danger", disabled: state.busy, onclick: () => { state.confirming = null; state.editing = null; run(() => api.delete(`${API}/breeding/${entry.id}`), `Removed ${entry.dragon.name}.`); } }, "Remove"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirming = null; draw(); } }, "Cancel")));
    }
    const form = el("form", { class: "dv-edit-panel" },
      el("div", { class: "dv-parent-inputs" }, a, el("span", { class: "dv-plus", "aria-hidden": "true" }, "+"), b),
      el("div", { class: "dv-row-buttons" },
        el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Save"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editing = null; draw(); } }, "Cancel"),
        el("button", { type: "button", class: "button button-secondary dv-danger-text", onclick: () => { state.confirming = entry.id; draw(); } }, icon("trash"), "Remove")));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      state.editing = null;
      run(() => api.patch(`${API}/breeding/${entry.id}`, { parentA: a.value, parentB: b.value }), "Parents saved.");
    });
    return form;
  }

  function row(entry) {
    const box = el("input", { type: "checkbox", class: "dv-got-box", checked: entry.gotIt, "aria-label": `Got ${entry.dragon.name}` });
    box.addEventListener("change", () => setGotIt(entry, box.checked, box));
    const parents = entry.parentA || entry.parentB ? `${entry.parentA || "?"} + ${entry.parentB || "?"}` : "Parents not set";
    return el("li", { class: `dv-combo-row${entry.gotIt ? " is-got" : ""}` },
      el("div", { class: "dv-combo-line" },
        el("label", { class: "dv-got" }, box, el("span", { class: "dv-got-text" }, "Got it")),
        el("div", { class: "dv-combo-copy" },
          el("a", { class: "dv-combo-name", href: `${BASE}/dragon/${entry.dragon.id}` }, entry.dragon.name),
          entry.odds && !entry.odds.invalid
            ? pairRow(api, { parents: [{ id: entry.odds.a, name: entry.parentA }, { id: entry.odds.b, name: entry.parentB }], percent: entry.odds.percent, cave: entry.odds.cave }, { targetId: entry.dragon.id })
            : el("span", { class: "dv-combo-parents" }, parents),
          entry.odds?.invalid ? el("span", { class: "dv-rift-note" }, `By the wiki's rules these two can't hatch ${entry.dragon.name}.`) : null,
          entry.lines.length ? el("span", { class: "dv-combo-lines" }, entry.lines.join(" ")) : null,
          el("span", { class: "dv-combo-tags" },
            entry.pathStep ? el("span", { class: "dv-tag" }, `Path step ${entry.pathStep}`) : null,
            entry.owned ? ownedChip() : null)),
        starButton(api, entry.favoriteRef ||= { id: entry.dragon.id, name: entry.dragon.name, favorite: entry.favorite }, {
          toast,
          onChange: (favorite) => {
            for (const other of allEntries()) if (other.dragon.id === entry.dragon.id) { other.favorite = favorite; other.favoriteRef = null; }
            if (state.favoritesOnly && !favorite) draw();
          }
        }),
        el("button", { type: "button", class: "dv-icon-button", "aria-label": `Edit ${entry.dragon.name}`, "aria-expanded": String(state.editing === entry.id), onclick: () => { state.editing = state.editing === entry.id ? null : entry.id; state.confirming = null; draw(); } }, icon("edit"))),
      state.editing === entry.id ? editPanel(entry) : null);
  }

  const allEntries = () => (state.data ? [...state.data.eventCombos, ...state.data.permanentCombos, ...state.data.otherEventCombos] : []);
  const visible = (entries) => (state.favoritesOnly ? entries.filter((entry) => entry.favorite) : entries);

  function favoritesToggle() {
    const box = el("input", { type: "checkbox", checked: state.favoritesOnly });
    box.addEventListener("change", () => { state.favoritesOnly = box.checked; prefs.set("breeding.favorites", box.checked ? "1" : "0"); draw(); });
    return el("label", { class: "dv-check-label" }, box, el("span", {}, "Favorites only"));
  }

  const group = (title, all, empty) => {
    const entries = visible(all);
    return el("section", { class: "dv-combo-group", "aria-label": title },
    el("h2", { class: "section-heading" }, `${title} (${entries.length})`),
    entries.length ? el("ul", { class: "card dv-combo-list" }, entries.map(row))
      : el("p", { class: "card muted" }, state.favoritesOnly && all.length ? "No favorites here. Untick Favorites only to see them all." : empty));
  };

  function draw() {
    if (state.error && !state.data) { setChildren(page, errorBox(state.error)); return; }
    if (!state.data) return;
    const { event, eventCombos, permanentCombos, otherEventCombos, recentlyMoved } = state.data;
    drawTickNote();
    setChildren(page,
      recentlyMoved.length
        ? el("section", { class: "card dv-moved", "aria-label": "Moved to My dragons" },
          el("h2", { class: "dv-card-title" }, "Moved to My dragons"),
          el("ul", { class: "dv-moved-list" }, recentlyMoved.map((entry) => el("li", {},
            el("span", {}, entry.dragon.name),
            el("button", { type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => run(() => api.post(`${API}/breeding/${entry.id}/undo`), `${entry.dragon.name} is back on your list.`) }, icon("restore"), "Undo")))))
        : null,
      addCard(),
      favoritesToggle(),
      tickNote,
      event
        ? group(`Event: ${event.name}`, eventCombos, "Nothing for this event yet. Limited dragons you add now are filed here.")
        : el("p", { class: "muted dv-hint" }, "No event set, so only permanent combos are shown."),
      group("Permanent", permanentCombos, "No permanent combos yet."),
      visible(otherEventCombos).length
        ? el("details", { class: "dv-other-events" },
          el("summary", {}, `From other events (${visible(otherEventCombos).length})`),
          el("p", { class: "muted dv-hint" }, "These show with the list again when their event is the current one."),
          el("ul", { class: "card dv-combo-list" }, visible(otherEventCombos).map(row)))
        : null);
  }

  await load();
  return () => {
    disposed = true;
    commit();
    toast.hide();
    document.removeEventListener("visibilitychange", onHide);
    document.removeEventListener("visibilitychange", onShow);
    window.removeEventListener("pagehide", onPageHide);
  };
}
