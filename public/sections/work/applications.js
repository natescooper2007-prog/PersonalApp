// Job applications: a status pipeline with counts, or one list by most recent
// activity. On a phone the pipeline is a row of status chips; from 900px wide
// it's a board of columns. One tap moves an application to the next status
// (any status from the Status menu), with Undo. Search and the company filter
// cover every status.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import {
  API, BASE, STATUSES, createToast, dateText, daysAgo, errorBox, loading, nextStatus, setChildren, statusChip, statusLabel,
  syncedAgo, workModeLabel
} from "./common.js";

const LIST = `${BASE}/applications`;
const PREF = "work.apps";
function readPref() {
  try { return { status: "applied", view: "pipeline", ...JSON.parse(sessionStorage.getItem(PREF) || "{}") }; } catch { return { status: "applied", view: "pipeline" }; }
}
const writePref = (value) => { try { sessionStorage.setItem(PREF, JSON.stringify(value)); } catch { /* private mode */ } };

export async function render(root, { api, setTitle, setBack }) {
  setTitle("Applications");
  setBack(BASE, "Back to Work");
  const toast = createToast();
  const pref = readPref();
  const state = { data: null, error: null, status: pref.status, view: pref.view, q: "", company: "", busy: false, menu: null, syncing: false };
  let disposed = false;

  const syncLine = el("div", { class: "wk-sync-line" });
  const searchInput = el("input", {
    type: "search", class: "form-control wk-search-input", placeholder: "Search applications", "aria-label": "Search all applications",
    autocomplete: "off", enterkeyhint: "search"
  });
  const companySelect = el("select", { class: "form-control wk-filter", "aria-label": "Filter by company" });
  const viewSwitch = el("div", { class: "segmented-control wk-view-switch", role: "group", "aria-label": "View" });
  const chips = el("div", { class: "wk-status-chips", role: "group", "aria-label": "Status" });
  const board = el("div", { class: "wk-board wk-app-board" });
  const resultLine = el("p", { class: "muted wk-result-line", role: "status" });
  const page = el("div", { class: "wk-page wk-apps" },
    syncLine,
    el("div", { class: "wk-toolbar" },
      el("label", { class: "wk-search" }, icon("search"), searchInput),
      el("a", { class: "button button-primary wk-add-button", href: `${LIST}/new` }, icon("plus"), "Add")),
    el("div", { class: "wk-filters" }, companySelect, viewSwitch),
    chips,
    resultLine,
    board);
  root.append(el("div", {}, loading()), toast.node);

  let timer = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => { state.q = searchInput.value.trim(); draw(); }, 120);
  });
  companySelect.addEventListener("change", () => { state.company = companySelect.value; draw(); });
  const save = () => writePref({ status: state.status, view: state.view });

  const filtering = () => Boolean(state.q || state.company);
  function matches(app) {
    if (state.company && app.company !== state.company) return false;
    if (!state.q) return true;
    const haystack = [app.company, app.role, app.location, app.salary, app.notes, statusLabel(app.status), workModeLabel(app.workMode),
      app.contacts.map((c) => c.name).join(" ")].filter(Boolean).join(" ").toLowerCase();
    return state.q.toLowerCase().split(/\s+/).every((word) => haystack.includes(word));
  }

  async function load() {
    try {
      state.data = await api.get(`${API}/applications`);
      state.error = null;
    } catch (error) {
      state.error = error;
    }
    if (disposed) return;
    if (root.firstChild !== page) root.replaceChildren(page, toast.node);
    draw();
    // Rows typed in the sheet come in when the page opens (if the last read is old).
    if (state.data?.mirror.stale && !state.syncing) syncNow({ quiet: true });
  }

  async function syncNow({ quiet = false } = {}) {
    if (state.syncing) return;
    state.syncing = true;
    drawSyncLine();
    try {
      const before = state.data?.applications.length || 0;
      state.data = await api.post(`${API}/applications/sync`);
      const added = state.data.applications.length - before;
      if (!quiet || added > 0) toast.show(added > 0 ? `${added} application${added === 1 ? "" : "s"} added from your sheet.` : "Synced with the Applications tab.");
    } catch (error) {
      if (!quiet) toast.show(error.message, { error: true, ms: 8000 });
      else { try { state.data = await api.get(`${API}/applications`); } catch { /* keep */ } }
    } finally {
      state.syncing = false;
      if (!disposed) draw();
    }
  }

  function drawSyncLine() {
    const mirror = state.data?.mirror;
    if (!mirror) return setChildren(syncLine);
    if (!mirror.configured) return setChildren(syncLine, el("span", { class: "muted" }, "Not linked to a Google Sheet."));
    setChildren(syncLine,
      el("span", { class: mirror.lastError ? "wk-sync-text is-error" : "wk-sync-text muted" },
        state.syncing ? "Syncing with the Applications tab…" : mirror.lastError ? `Sheet problem: ${mirror.lastError}`
          : mirror.lastSyncAt ? `Synced with the Applications tab ${syncedAgo(mirror.lastSyncAt)}` : "Synced with an Applications tab in your sheet"),
      el("button", { type: "button", class: "wk-text-button", disabled: state.syncing, onclick: () => syncNow() }, icon("sync"), "Sync now"),
      mirror.notes?.length && !state.syncing
        ? el("details", { class: "wk-sync-notes" },
          el("summary", { class: "wk-summary" }, `${mirror.notes.length} row${mirror.notes.length === 1 ? "" : "s"} in the sheet need a look`),
          el("ul", { class: "wk-list wk-hint" }, mirror.notes.map((note) => el("li", {}, note))))
        : null);
  }

  async function setStatus(id, status, { undo = true } = {}) {
    const app = state.data.applications.find((entry) => entry.id === id);
    if (!app || state.busy || app.status === status) return;
    const before = app.status;
    app.status = status;
    state.menu = null;
    state.busy = true;
    draw();
    try {
      await api.patch(`${API}/applications/${id}`, { status });
      state.data = await api.get(`${API}/applications`);
      if (undo) {
        toast.show(`${app.company} → ${statusLabel(status)}`, { actionLabel: "Undo", onAction: () => setStatus(id, before, { undo: false }) });
      }
    } catch (error) {
      toast.show(error.message, { error: true });
      await load();
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  function card(app) {
    const next = nextStatus(app.status);
    const place = [app.location, workModeLabel(app.workMode)].filter(Boolean).join(" · ");
    return el("li", { class: `wk-card card wk-app-card${app.nextDate && app.nextDate.date <= state.data.today ? " is-overdue" : ""}` },
      el("a", { class: "wk-card-main", href: `${LIST}/${app.id}` },
        el("span", { class: "wk-card-name" }, app.role),
        el("span", { class: "wk-card-sub" }, app.company),
        place ? el("span", { class: "wk-card-via" }, place) : null),
      el("div", { class: "wk-card-meta" },
        state.view === "recent" || filtering() ? statusChip(app.status) : null,
        app.nextDate ? el("span", { class: `wk-tag wk-follow ${app.nextDate.date <= state.data.today ? "is-today" : "is-upcoming"}` }, icon("calendar"), dateText(app.nextDate)) : null,
        el("span", { class: "wk-card-last" }, `Updated ${daysAgo(app.daysSinceActivity)}`),
        app.salary ? el("span", { class: "wk-card-last" }, app.salary) : null,
        app.inSheet === false ? el("span", { class: "wk-tag is-warning" }, "Not in the sheet") : null,
        app.contacts.length ? el("span", { class: "wk-card-next" }, icon("people"), ` ${app.contacts.map((c) => c.name).join(", ")}`) : null),
      el("div", { class: "wk-card-actions" },
        app.postingUrl ? el("a", { class: "wk-icon-link", href: app.postingUrl, target: "_blank", rel: "noopener", "aria-label": `Open the ${app.company} posting` }, icon("external")) : null,
        el("span", { class: "wk-spacer" }),
        el("button", {
          type: "button", class: "wk-text-button", "aria-expanded": String(state.menu === app.id),
          onclick: () => { state.menu = state.menu === app.id ? null : app.id; draw(); }
        }, "Status"),
        next ? el("button", {
          type: "button", class: "button button-secondary wk-next-button", disabled: state.busy,
          "aria-label": `Move ${app.role} at ${app.company} to ${statusLabel(next)}`, onclick: () => setStatus(app.id, next)
        }, statusLabel(next), icon("arrow")) : null),
      state.menu === app.id
        ? el("div", { class: "wk-move-menu wk-status-menu", role: "group", "aria-label": `Set the status of ${app.role} at ${app.company}` },
          STATUSES.filter(([key]) => key !== app.status).map(([key, label]) => el("button", {
            type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => setStatus(app.id, key)
          }, label)))
        : null);
  }

  function draw() {
    if (disposed) return;
    if (state.error && !state.data) { root.replaceChildren(errorBox(state.error), toast.node); return; }
    if (!state.data) return;
    drawSyncLine();
    const { applications, companies } = state.data;
    setChildren(companySelect, el("option", { value: "" }, "All companies"), companies.map((value) => el("option", { value, selected: value === state.company }, value)));
    companySelect.value = companies.includes(state.company) ? state.company : "";
    state.company = companySelect.value;
    const shown = applications.filter(matches);
    setChildren(viewSwitch, [["pipeline", "Pipeline"], ["recent", "Recent"]].map(([key, label]) => el("button", {
      type: "button", class: `segmented-tab${key === state.view ? " active" : ""}`, "aria-pressed": String(key === state.view),
      onclick: () => { state.view = key; state.menu = null; save(); draw(); }
    }, label)));
    chips.hidden = state.view !== "pipeline";
    page.classList.toggle("is-recent", state.view === "recent");
    setChildren(chips, STATUSES.map(([key, label]) => {
      const count = shown.filter((app) => app.status === key).length;
      return el("button", {
        type: "button", class: `wk-status-chip is-${key}${key === state.status ? " active" : ""}`, "aria-pressed": String(key === state.status),
        onclick: () => { state.status = key; state.menu = null; save(); draw(); }
      }, el("span", {}, label), el("span", { class: "wk-stage-count" }, String(count)));
    }));
    resultLine.textContent = filtering() ? `${shown.length} of ${applications.length} applications match` : "";
    resultLine.hidden = !filtering();
    if (!applications.length) {
      setChildren(board, el("div", { class: "card wk-empty-all" },
        el("p", {}, "No applications yet. Paste a posting link and Claude fills in the company, role and location for you to check."),
        el("a", { class: "button button-primary", href: `${LIST}/new` }, icon("plus"), "Add an application")));
      return;
    }
    if (state.view === "recent") {
      setChildren(board, el("section", { class: "wk-column is-active", "aria-label": "Most recent activity" },
        el("ul", { class: "wk-card-list" }, shown.map(card)),
        shown.length ? null : el("p", { class: "muted wk-empty" }, "Nothing matches.")));
      return;
    }
    setChildren(board, STATUSES.map(([key, label]) => {
      const entries = shown.filter((app) => app.status === key);
      return el("section", { class: `wk-column${key === state.status ? " is-active" : ""}`, "aria-label": label },
        el("h2", { class: "section-heading wk-column-heading" }, `${label} (${entries.length})`),
        el("ul", { class: "wk-card-list" }, entries.map(card)),
        entries.length ? null : el("p", { class: "muted wk-empty" }, filtering() ? "Nothing here matches." : "None here."));
    }));
  }

  const onVisible = () => { if (document.visibilityState === "visible" && !state.busy) load(); };
  document.addEventListener("visibilitychange", onVisible);
  await load();
  return () => {
    disposed = true;
    clearTimeout(timer);
    toast.hide();
    document.removeEventListener("visibilitychange", onVisible);
  };
}
