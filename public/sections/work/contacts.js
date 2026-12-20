// Networking: contacts by stage. On a phone the stages are a switch with counts;
// from 900px wide they're a board of four columns. One tap moves a contact to
// the next stage (or any stage from Move); drag by the handle to reorder, or on
// the board to another column. Search and the company / tag filters cover all
// stages. The sheet is synced in the background when the last sync is old.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { sortableList } from "../../js/drag-list.js";
import {
  API, BASE, STAGES, createToast, errorBox, followUpTag, loading, nextStage, setChildren, shortDate, stageLabel, syncedAgo
} from "./common.js";

const PREF = "work.stage";
const readPref = () => { try { return sessionStorage.getItem(PREF) || "prospect"; } catch { return "prospect"; } };
const writePref = (value) => { try { sessionStorage.setItem(PREF, value); } catch { /* private mode */ } };

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Networking");
  setBack(BASE, "Back to Work");
  const toast = createToast();
  const state = {
    data: null, error: null, stage: readPref(), q: "", company: "", tag: "",
    busy: false, syncing: false, syncError: null, moveMenu: null
  };
  let disposed = false;

  const syncLine = el("div", { class: "wk-sync-line" });
  const searchInput = el("input", {
    type: "search", class: "form-control wk-search-input", placeholder: "Search contacts", "aria-label": "Search all contacts",
    autocomplete: "off", enterkeyhint: "search"
  });
  const companySelect = el("select", { class: "form-control wk-filter", "aria-label": "Filter by company" });
  const tagSelect = el("select", { class: "form-control wk-filter", "aria-label": "Filter by tag" });
  const stageSwitch = el("div", { class: "segmented-control wk-stage-switch", role: "group", "aria-label": "Stage" });
  const board = el("div", { class: "wk-board" });
  const resultLine = el("p", { class: "muted wk-result-line", role: "status" });
  const page = el("div", { class: "wk-page wk-contacts" },
    syncLine,
    el("div", { class: "wk-toolbar" },
      el("label", { class: "wk-search" }, icon("search"), searchInput),
      el("a", { class: "button button-primary wk-add-button", href: `${BASE}/contacts/new` }, icon("plus"), "Add")),
    el("div", { class: "wk-filters" }, companySelect, tagSelect),
    stageSwitch,
    resultLine,
    board);
  root.append(el("div", {}, loading()), toast.node);

  let timer = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => { state.q = searchInput.value.trim(); draw(); }, 120);
  });
  companySelect.addEventListener("change", () => { state.company = companySelect.value; draw(); });
  tagSelect.addEventListener("change", () => { state.tag = tagSelect.value; draw(); });

  let redrawAfterDrag = false;
  const lists = new Map();
  const sorter = sortableList({
    isBusy: () => state.busy,
    onIdle: () => { if (redrawAfterDrag) { redrawAfterDrag = false; draw(); } },
    targetLists: () => [...lists.values()],
    onMove: (id, index, target) => move(id, target.dataset.stage, index)
  });

  const filtering = () => Boolean(state.q || state.company || state.tag);
  function matches(contact) {
    if (state.company && contact.company !== state.company) return false;
    if (state.tag && !contact.tags.includes(state.tag)) return false;
    if (!state.q) return true;
    const haystack = [contact.name, contact.company, contact.role, contact.connectedVia, contact.notes, contact.nextStep,
      contact.email, contact.tags.join(" "), contact.logText].filter(Boolean).join(" ").toLowerCase();
    return state.q.toLowerCase().split(/\s+/).every((word) => haystack.includes(word));
  }

  async function load() {
    try {
      state.data = await api.get(`${API}/contacts`);
      state.error = null;
    } catch (error) {
      state.error = error;
    }
    if (disposed) return;
    if (root.firstChild !== page) root.replaceChildren(page, toast.node);
    draw();
    if (state.data?.sync.stale && !state.data.sync.syncing) syncNow({ quiet: true });
    // A write to the sheet is still running in the background: look again shortly.
    clearTimeout(recheck);
    const waiting = state.data && (state.data.sync.syncing || (state.data.sync.setUp && state.data.contacts.some((c) => c.waitingForSheet)));
    if (waiting && rechecks < 5) {
      rechecks += 1;
      recheck = setTimeout(() => { if (!disposed && !state.busy && !sorter.isDragging()) load(); }, 3000);
    } else if (!waiting) rechecks = 0;
  }
  let recheck = null;
  let rechecks = 0;

  async function syncNow({ quiet = false } = {}) {
    if (state.syncing) return;
    state.syncing = true;
    drawSyncLine();
    try {
      const result = await api.post(`${API}/sync`);
      if (!disposed && !sorter.isDragging() && !state.busy) state.data = result;
      else if (!disposed) state.data.sync = result.sync;
      state.syncError = null;
      if (!quiet) toast.show("Synced with your sheet.");
    } catch (error) {
      state.syncError = error.message;
      if (!quiet) toast.show(error.message, { error: true, ms: 8000 });
    } finally {
      state.syncing = false;
      if (!disposed) draw();
    }
  }

  function drawSyncLine() {
    const sync = state.data?.sync;
    if (!sync) return setChildren(syncLine);
    if (!sync.configured) return setChildren(syncLine, el("span", { class: "muted" }, "Not linked to a Google Sheet."));
    if (!sync.setUp) {
      return setChildren(syncLine, el("a", { class: "wk-sync-setup", href: `${BASE}/setup` }, icon("sync"), "Set up the Google Sheet"));
    }
    const problem = state.syncError || sync.lastError;
    setChildren(syncLine,
      el("span", { class: problem ? "wk-sync-text is-error" : "wk-sync-text muted" },
        state.syncing ? "Syncing with your sheet…" : problem ? `Sheet sync problem: ${problem}` : `Synced with your sheet ${syncedAgo(sync.lastSyncAt)}`),
      el("button", { type: "button", class: "wk-text-button", disabled: state.syncing, onclick: () => syncNow() }, icon("sync"), "Sync now"));
  }

  function fillSelect(select, values, allLabel, current) {
    setChildren(select, el("option", { value: "" }, allLabel), values.map((value) => el("option", { value, selected: value === current }, value)));
    select.value = values.includes(current) ? current : "";
  }

  // Optimistic: the card moves at once; the server's answer replaces the list.
  async function move(id, stage, index = 0, { undo = null } = {}) {
    const contact = state.data.contacts.find((entry) => entry.id === id);
    if (!contact || state.busy) return;
    const before = { stage: contact.stage, index: state.data.contacts.filter((entry) => entry.stage === contact.stage).indexOf(contact) };
    const others = state.data.contacts.filter((entry) => entry !== contact);
    const inStage = others.filter((entry) => entry.stage === stage);
    contact.stage = stage;
    inStage.splice(Math.min(index, inStage.length), 0, contact);
    state.data.contacts = [...others.filter((entry) => entry.stage !== stage), ...inStage];
    state.moveMenu = null;
    state.busy = true;
    draw();
    try {
      state.data = await api.post(`${API}/contacts/${id}/move`, { stage, index });
      if (undo !== false && before.stage !== stage) {
        toast.show(`${contact.name} → ${stageLabel(stage)}`, {
          actionLabel: "Undo",
          onAction: () => move(id, before.stage, before.index, { undo: false })
        });
      }
    } catch (error) {
      toast.show(error.message, { error: true });
      await load();
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  function card(contact, index, canDrag) {
    const next = nextStage(contact.stage);
    const row = el("li", { class: `wk-card card${contact.followUp === "overdue" ? " is-overdue" : ""}`, "data-item-id": contact.id });
    const handle = canDrag ? el("button", {
      type: "button", class: "wk-handle", "aria-label": `Reorder ${contact.name}. Drag, or use the up and down arrow keys.`
    }, icon("grip")) : null;
    if (handle) {
      handle.addEventListener("pointerdown", (event) => sorter.start(event, row));
      handle.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const target = index + (event.key === "ArrowUp" ? -1 : 1);
        if (target >= 0) move(contact.id, contact.stage, target, { undo: false });
      });
    }
    const subtitle = [contact.role, contact.company].filter(Boolean).join(" · ");
    const last = contact.lastContacted ? `Last contacted ${shortDate(contact.lastContacted)}`
      : contact.lastContactedText ? `Last contacted: ${contact.lastContactedText}` : null;
    setChildren(row,
      el("div", { class: "wk-card-top" },
        handle,
        el("a", { class: "wk-card-main", href: `${BASE}/contacts/${contact.id}` },
          el("span", { class: "wk-card-name" }, contact.name),
          subtitle ? el("span", { class: "wk-card-sub" }, subtitle) : null,
          contact.connectedVia ? el("span", { class: "wk-card-via" }, contact.connectedVia) : null)),
      el("div", { class: "wk-card-meta" },
        followUpTag(contact),
        last ? el("span", { class: "wk-card-last" }, last) : null,
        contact.nextStep && !contact.nextStepDone ? el("span", { class: "wk-card-next" }, `Next: ${contact.nextStep}`) : null,
        contact.tags.length ? el("span", { class: "wk-tags" }, contact.tags.map((tag) => el("span", { class: "chip" }, tag))) : null,
        !contact.inSheet && !contact.waitingForSheet ? el("span", { class: "wk-tag is-warning" }, "Not in the sheet anymore") : null,
        contact.waitingForSheet && state.data.sync.setUp ? el("span", { class: "wk-tag" }, "Being added to the sheet") : null),
      el("div", { class: "wk-card-actions" },
        contact.linkedin ? el("a", { class: "wk-icon-link", href: contact.linkedin, target: "_blank", rel: "noopener", "aria-label": `${contact.name} on LinkedIn` }, icon("link")) : null,
        contact.email ? el("a", { class: "wk-icon-link", href: `mailto:${contact.email}`, "aria-label": `Email ${contact.name}` }, icon("mail")) : null,
        el("span", { class: "wk-spacer" }),
        el("button", {
          type: "button", class: "wk-text-button", "aria-expanded": String(state.moveMenu === contact.id),
          onclick: () => { state.moveMenu = state.moveMenu === contact.id ? null : contact.id; draw(); }
        }, "Move"),
        next ? el("button", {
          type: "button", class: "button button-secondary wk-next-button", disabled: state.busy,
          "aria-label": `Move ${contact.name} to ${stageLabel(next)}`, onclick: () => move(contact.id, next)
        }, stageLabel(next), icon("arrow")) : null),
      state.moveMenu === contact.id
        ? el("div", { class: "wk-move-menu", role: "group", "aria-label": `Move ${contact.name} to` },
          STAGES.filter(([key]) => key !== contact.stage).map(([key, label]) => el("button", {
            type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => move(contact.id, key)
          }, label)))
        : null);
    return row;
  }

  function draw() {
    if (disposed) return;
    if (sorter.isDragging()) { redrawAfterDrag = true; return; }
    if (state.error && !state.data) { root.replaceChildren(errorBox(state.error), toast.node); return; }
    if (!state.data) return;
    drawSyncLine();
    const { contacts, companies, tags } = state.data;
    fillSelect(companySelect, companies, "All companies", state.company);
    fillSelect(tagSelect, tags, "All tags", state.tag);
    state.company = companySelect.value;
    state.tag = tagSelect.value;
    const shown = contacts.filter(matches);
    const canDrag = !filtering();
    setChildren(stageSwitch, STAGES.map(([key, label]) => {
      const count = shown.filter((contact) => contact.stage === key).length;
      return el("button", {
        type: "button", class: `segmented-tab${key === state.stage ? " active" : ""}`, "aria-pressed": String(key === state.stage),
        onclick: () => { state.stage = key; writePref(key); state.moveMenu = null; draw(); }
      }, el("span", { class: "wk-stage-name" }, label), el("span", { class: "wk-stage-count" }, String(count)));
    }));
    resultLine.textContent = filtering() ? `${shown.length} of ${contacts.length} contacts match` : "";
    resultLine.hidden = !filtering();
    lists.clear();
    setChildren(board, STAGES.map(([key, label]) => {
      const entries = shown.filter((contact) => contact.stage === key);
      const list = el("ul", { class: "wk-card-list", "data-stage": key, "aria-label": label },
        entries.map((contact, index) => card(contact, index, canDrag)));
      lists.set(key, list);
      return el("section", { class: `wk-column${key === state.stage ? " is-active" : ""}`, "aria-label": label },
        el("h2", { class: "section-heading wk-column-heading" }, `${label} (${entries.length})`),
        list,
        !entries.length
          ? el("p", { class: "muted wk-empty" }, filtering() ? "No one here matches." : key === "prospect" ? "No prospects yet. Add someone you might want to contact." : "No one here yet.")
          : null);
    }));
    if (!contacts.length) {
      board.prepend(el("div", { class: "card wk-empty-all" },
        el("p", {}, state.data.sync.setUp ? "No contacts yet." : "No contacts yet. Set up the sheet to bring in your networking contacts, or add one."),
        el("a", { class: "button button-primary", href: `${BASE}/contacts/new` }, icon("plus"), "Add a contact")));
    }
  }

  const onVisible = () => { if (document.visibilityState === "visible" && !state.busy) load(); };
  document.addEventListener("visibilitychange", onVisible);

  await load();
  return () => {
    disposed = true;
    clearTimeout(timer);
    clearTimeout(recheck);
    sorter.dispose();
    toast.hide();
    document.removeEventListener("visibilitychange", onVisible);
  };
}
