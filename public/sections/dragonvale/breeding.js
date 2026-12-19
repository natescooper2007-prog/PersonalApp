// Breeding list: event combos first (when an event is set), then permanent.
// "Got it" ticks are saved at once; when you leave the page (another page,
// closing or hiding the app) the ticked combos move to My dragons, and the
// "Moved to My dragons" card offers Undo for a day.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createToast, dragonNameInput, errorBox, loading, ownedChip, setChildren } from "./common.js";

const COMMIT_URL = `${API}/breeding/commit`;

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Breeding");
  setBack(BASE, "Back to DragonVale");
  const toast = createToast();
  const state = { data: null, busy: false, editing: null, confirming: null, error: null, ticked: false };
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

  function addForm() {
    const dragon = dragonNameInput(api, { label: "Dragon to breed", placeholder: "Dragon you want", name: "dragon" });
    const a = dragonNameInput(api, { label: "First parent (optional)", placeholder: "First parent", name: "parentA" });
    const b = dragonNameInput(api, { label: "Second parent (optional)", placeholder: "Second parent", name: "parentB" });
    const form = el("form", { class: "card dv-add-combo" },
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
          el("span", { class: "dv-combo-parents" }, parents),
          entry.lines.length ? el("span", { class: "dv-combo-lines" }, entry.lines.join(" ")) : null,
          el("span", { class: "dv-combo-tags" },
            entry.pathStep ? el("span", { class: "dv-tag" }, `Path step ${entry.pathStep}`) : null,
            entry.owned ? ownedChip() : null)),
        el("button", { type: "button", class: "dv-icon-button", "aria-label": `Edit ${entry.dragon.name}`, "aria-expanded": String(state.editing === entry.id), onclick: () => { state.editing = state.editing === entry.id ? null : entry.id; state.confirming = null; draw(); } }, icon("edit"))),
      state.editing === entry.id ? editPanel(entry) : null);
  }

  const group = (title, entries, empty) => el("section", { class: "dv-combo-group", "aria-label": title },
    el("h2", { class: "section-heading" }, `${title} (${entries.length})`),
    entries.length ? el("ul", { class: "card dv-combo-list" }, entries.map(row)) : el("p", { class: "card muted" }, empty));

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
      addForm(),
      tickNote,
      event
        ? group(`Event: ${event.name}`, eventCombos, "Nothing for this event yet. Limited dragons you add now are filed here.")
        : el("p", { class: "muted dv-hint" }, "No event set, so only permanent combos are shown."),
      group("Permanent", permanentCombos, "No permanent combos yet."),
      otherEventCombos.length
        ? el("details", { class: "dv-other-events" },
          el("summary", {}, `From other events (${otherEventCombos.length})`),
          el("p", { class: "muted dv-hint" }, "These show with the list again when their event is the current one."),
          el("ul", { class: "card dv-combo-list" }, otherEventCombos.map(row)))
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
