// Workouts: quick log, days since, a history calendar and Garmin sync.
// Sub-pages: /workouts/log (new manual workout) and /workouts/log/<id> (edit one).
import { el, formatLocalDate } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { addSwipe, calendarGrid, categoryLegend } from "./calendar.js";
import {
  SOURCE_LABELS,
  durationLabel,
  distanceLabel,
  entryIcon,
  entryStats,
  isDateString,
  monthLabel,
  shiftMonth
} from "./format.js";

const QUICK_KINDS = [
  ["legs", "Legs"],
  ["chest", "Chest"],
  ["back", "Back"],
  ["shoulders", "Shoulders"],
  ["stretch", "Stretch"]
];
const SINCE_TILES = [
  ["legs", "Legs", "legs"],
  ["chest", "Chest", "chest"],
  ["back", "Back", "back"],
  ["shoulders", "Shoulders", "shoulders"],
  ["strength", "Strength", "strength"],
  ["stretch", "Stretch", "stretch"],
  ["run", "Runs", "run"],
  ["ride", "Rides", "ride"],
  ["swim", "Swims", "swim"]
];
const LONG_PRESS_MS = 500;

// replaceChildren() would print null as the text "null"; skip empty slots instead.
function setChildren(node, ...children) {
  node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
}

// Section stylesheet, loaded once before the first render so nothing flashes unstyled.
let stylesheet = null;
export function loadStylesheet() {
  stylesheet ||= new Promise((resolve) => {
    const link = el("link", { rel: "stylesheet", href: "/sections/workouts/workouts.css" });
    link.addEventListener("load", resolve);
    link.addEventListener("error", resolve);
    document.head.append(link);
  });
  return stylesheet;
}

// A short message above the bottom nav. One at a time.
function createToast() {
  const node = el("div", { class: "wk-toast", role: "status", hidden: true });
  let timer = null;
  return {
    node,
    show(message, type = "success") {
      clearTimeout(timer);
      node.textContent = message;
      node.className = `wk-toast${type === "error" ? " is-error" : ""}`;
      node.hidden = false;
      timer = setTimeout(() => { node.hidden = true; }, type === "error" ? 6000 : 3500);
    },
    dispose() { clearTimeout(timer); }
  };
}

function tone(days) {
  if (days === null || days === undefined) return "never";
  if (days <= 2) return "good";
  if (days <= 6) return "warn";
  return "bad";
}

function sinceTile([kind, label, iconName], entry) {
  const days = entry?.days;
  const value = days === null || days === undefined ? "—" : days === 0 ? "Today" : String(days);
  const unit = days === null || days === undefined || days === 0 ? "" : days === 1 ? "day ago" : "days ago";
  const spoken = days === null || days === undefined ? "never" : days === 0 ? "today" : `${days} ${unit}`;
  return el("div", { class: `wk-since-tile tone-${tone(days)}`, role: "listitem", "aria-label": `${label}: ${spoken}` },
    el("span", { class: "wk-since-label", "aria-hidden": "true" }, icon(iconName), el("span", {}, label)),
    el("strong", { class: `wk-since-value${value.length > 3 ? " is-word" : ""}`, "aria-hidden": "true" }, value),
    el("span", { class: "wk-since-unit", "aria-hidden": "true" }, unit || "\u00a0")
  );
}

function sourceChip(source) {
  return el("span", { class: `chip wk-chip-${source}` }, SOURCE_LABELS[source]);
}

function renderMain(root, { api, navigate, has = () => true }) {
  // Manual workouts and Garmin are separate features; their controls hide when off.
  const manualOn = has("workouts.manual");
  const garminOn = has("workouts.garmin");
  const toast = createToast();
  const state = {
    overview: null,
    todayDate: null,
    month: null,
    selectedDate: null,
    calendars: new Map(),
    loadingMonth: null,
    noteKind: null,
    confirmDelete: null
  };

  const quickSection = el("section", { class: "wk-section", "aria-labelledby": "wk-today-heading" });
  // The note editor lives in its own slot, so opening it never rebuilds the tiles (a
  // long-press must not replace the button that is being pressed).
  const noteSlot = el("div", { class: "wk-note-slot" });
  const sinceSection = el("section", { class: "wk-section", "aria-labelledby": "wk-since-heading" });
  const historySection = el("section", { class: "wk-section", "aria-labelledby": "wk-history-heading" });
  const garminSection = el("section", { class: "wk-section wk-garmin", "aria-label": "Garmin" });

  // ---- Data ----

  async function loadOverview() {
    state.overview = await api.get("/api/workouts");
    state.todayDate = state.overview.date;
  }

  async function loadMonth(month, { force = false } = {}) {
    if (!force && state.calendars.has(month)) return state.calendars.get(month);
    state.loadingMonth = month;
    const data = await api.get(`/api/workouts/calendar?month=${month}`);
    state.calendars.set(month, data);
    if (state.loadingMonth === month) state.loadingMonth = null;
    return data;
  }

  async function refreshAfterChange(months = [state.month]) {
    for (const month of new Set(months)) state.calendars.delete(month);
    await Promise.all([loadOverview(), loadMonth(state.month, { force: true })]);
    drawQuickLog();
    drawSince();
    drawHistory();
  }

  // ---- Quick log ----

  async function toggleLog(kind, logged, button) {
    button.disabled = true;
    try {
      await api.put(`/api/workouts/logs/${kind}`, { logged });
      if (!logged && state.noteKind === kind) state.noteKind = null;
      await refreshAfterChange([state.todayDate.slice(0, 7)]);
    } catch (error) {
      toast.show(error.message, "error");
      button.disabled = false;
    }
  }

  function quickTile([kind, label], log) {
    const logged = Boolean(log);
    let pressTimer = null;
    let longPressed = false;
    const clearPress = () => { clearTimeout(pressTimer); pressTimer = null; };

    const main = el("button", {
      type: "button",
      class: "wk-quick-main",
      "aria-pressed": String(logged),
      "aria-label": logged ? `${label}, logged today. Tap to undo.` : `Log ${label} for today`,
      onpointerdown: () => {
        longPressed = false;
        if (!logged) return;
        pressTimer = setTimeout(() => {
          longPressed = true;
          openNote(kind);
        }, LONG_PRESS_MS);
      },
      onpointerup: clearPress,
      onpointerleave: clearPress,
      onpointercancel: clearPress,
      oncontextmenu: (event) => { if (logged) event.preventDefault(); },
      onclick: (event) => {
        if (longPressed) { longPressed = false; return; }
        toggleLog(kind, !logged, event.currentTarget);
      }
    },
      logged ? el("span", { class: "wk-quick-check" }, icon("check")) : null,
      el("span", { class: "wk-quick-icon" }, icon(kind)),
      el("span", { class: "wk-quick-label" }, label)
    );

    const more = logged
      ? el("button", {
          type: "button",
          class: `wk-quick-more${log.note ? " has-note" : ""}`,
          "data-kind": kind,
          "aria-label": log.note ? `Edit note for ${label}` : `Add a note for ${label}`,
          "aria-expanded": String(state.noteKind === kind),
          onclick: () => (state.noteKind === kind ? closeNote() : openNote(kind))
        }, icon("more"))
      : null;

    return el("div", { class: `wk-quick-tile${logged ? " is-logged" : ""}` }, main, more);
  }

  function drawNote() {
    const logs = new Map(state.overview.todayLogs.map((entry) => [entry.kind, entry]));
    if (state.noteKind && !logs.has(state.noteKind)) state.noteKind = null;
    const noteEntry = state.noteKind ? QUICK_KINDS.find(([kind]) => kind === state.noteKind) : null;
    setChildren(noteSlot, noteEntry ? notePanel(noteEntry[0], noteEntry[1], logs.get(noteEntry[0])?.note) : null);
    for (const button of quickSection.querySelectorAll(".wk-quick-more")) {
      button.setAttribute("aria-expanded", String(button.dataset.kind === state.noteKind));
    }
  }

  function openNote(kind) {
    state.noteKind = kind;
    drawNote();
    noteSlot.querySelector("textarea")?.focus();
  }

  function closeNote() {
    state.noteKind = null;
    drawNote();
  }

  function notePanel(kind, label, note) {
    const textarea = el("textarea", {
      class: "form-control wk-note-input",
      id: "wk-note-input",
      maxlength: "500",
      rows: "3",
      placeholder: "How did it go?"
    });
    textarea.value = note || "";
    const save = el("button", {
      type: "button",
      class: "button button-primary",
      onclick: async () => {
        save.disabled = true;
        try {
          await api.put(`/api/workouts/logs/${kind}`, { logged: true, note: textarea.value });
          state.noteKind = null;
          await refreshAfterChange([state.todayDate.slice(0, 7)]);
          toast.show("Note saved.");
        } catch (error) {
          toast.show(error.message, "error");
          save.disabled = false;
        }
      }
    }, "Save note");
    return el("div", { class: "card wk-note-panel" },
      el("label", { class: "wk-note-label", for: "wk-note-input" }, `Note for ${label}`),
      textarea,
      el("div", { class: "wk-note-actions" },
        el("button", { type: "button", class: "button button-secondary", onclick: closeNote }, "Cancel"),
        save
      )
    );
  }

  function drawQuickLog() {
    const logs = new Map(state.overview.todayLogs.map((entry) => [entry.kind, entry]));
    setChildren(quickSection,
      el("div", { class: "wk-today-head" },
        el("h2", { class: "wk-today-date", id: "wk-today-heading" }, formatLocalDate(state.todayDate)),
        manualOn ? el("a", { class: "button button-primary wk-log-link", href: "/workouts/log" },
          icon("plus"), el("span", {}, "Log workout")) : null
      ),
      el("div", { class: "wk-quick-grid" },
        QUICK_KINDS.map((entry) => quickTile(entry, logs.get(entry[0])))
      ),
      noteSlot
    );
    drawNote();
  }

  // ---- Days since ----

  function drawSince() {
    setChildren(sinceSection,
      el("h2", { class: "section-heading", id: "wk-since-heading" }, "Days since"),
      el("div", { class: "wk-since-grid", role: "list" },
        SINCE_TILES.map((tile) => sinceTile(tile, state.overview.daysSince[tile[0]]))
      )
    );
  }

  // ---- History ----

  async function showMonth(month, { select } = {}) {
    state.month = month;
    if (select) state.selectedDate = select;
    drawHistory();
    try {
      await loadMonth(month);
    } catch (error) {
      toast.show(error.message, "error");
    }
    if (state.month === month) drawHistory();
  }

  function selectDate(date) {
    state.selectedDate = date;
    state.confirmDelete = null;
    drawHistory();
    historySection.querySelector(".wk-day-panel")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  function summaryLine(data) {
    if (!data) return "Loading…";
    const { workouts, durationSeconds, distanceMeters } = data.summary;
    if (!workouts) return "No workouts this month";
    return [
      `${workouts} workout${workouts === 1 ? "" : "s"}`,
      durationSeconds ? durationLabel(durationSeconds) : null,
      distanceLabel(distanceMeters)
    ].filter(Boolean).join(" · ");
  }

  async function deleteManual(entry, button) {
    button.disabled = true;
    try {
      await api.delete(`/api/workouts/manual/${entry.manualId}`);
      state.confirmDelete = null;
      await refreshAfterChange();
      toast.show("Workout deleted.");
    } catch (error) {
      toast.show(error.message, "error");
      button.disabled = false;
    }
  }

  function manualActions(entry) {
    if (state.confirmDelete === entry.id) {
      return el("div", { class: "wk-entry-actions" },
        el("span", { class: "wk-confirm-text" }, "Delete this workout?"),
        el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: () => { state.confirmDelete = null; drawHistory(); }
        }, "Keep"),
        el("button", {
          type: "button",
          class: "button button-danger",
          onclick: (event) => deleteManual(entry, event.currentTarget)
        }, "Delete")
      );
    }
    if (!manualOn) return null;
    return el("div", { class: "wk-entry-actions" },
      el("a", { class: "button button-secondary", href: `/workouts/log/${entry.manualId}` },
        icon("edit"), el("span", {}, "Edit")),
      el("button", {
        type: "button",
        class: "button button-secondary wk-delete",
        onclick: () => { state.confirmDelete = entry.id; drawHistory(); }
      }, icon("trash"), el("span", {}, "Delete"))
    );
  }

  function entryCard(entry) {
    const stats = entryStats(entry);
    const extras = [
      entry.effort ? `Effort ${entry.effort}/10` : null
    ].filter(Boolean);
    return el("li", { class: "card wk-entry" },
      el("span", { class: `wk-entry-icon cat-${entry.category}` }, icon(entryIcon(entry))),
      el("div", { class: "wk-entry-body" },
        el("div", { class: "wk-entry-top" },
          el("strong", { class: "wk-entry-title" }, entry.title),
          sourceChip(entry.source)
        ),
        stats.length ? el("p", { class: "wk-entry-stats" }, stats.join(" · ")) : null,
        extras.length ? el("p", { class: "wk-entry-stats" }, extras.join(" · ")) : null,
        entry.note ? el("p", { class: "wk-entry-note" }, entry.note) : null,
        entry.linked.map((linked) =>
          el("div", { class: "wk-entry-linked" },
            sourceChip(linked.source),
            el("span", {}, [linked.title, ...entryStats(linked)].join(" · "))
          )
        ),
        entry.source === "manual" ? manualActions(entry) : null
      )
    );
  }

  function dayPanel(data) {
    const date = state.selectedDate;
    if (!date || date.slice(0, 7) !== state.month) return null;
    const entries = data?.days[date]?.entries || [];
    return el("div", { class: "wk-day-panel" },
      el("h3", { class: "wk-day-heading" },
        formatLocalDate(date),
        date === state.todayDate ? el("span", { class: "chip" }, "Today") : null
      ),
      !data
        ? el("p", { class: "muted wk-day-empty" }, "Loading…")
        : entries.length
          ? el("ul", { class: "wk-entry-list" }, entries.map(entryCard))
          : el("div", { class: "card wk-day-empty" },
              el("p", {}, "Nothing logged this day."),
              manualOn ? el("a", { class: "button button-secondary", href: "/workouts/log" }, icon("plus"), el("span", {}, "Log workout")) : null
            )
    );
  }

  function drawHistory() {
    const data = state.calendars.get(state.month);
    const isCurrentMonth = state.month === state.todayDate.slice(0, 7);
    const grid = calendarGrid({
      month: state.month,
      todayDate: state.todayDate,
      selectedDate: state.selectedDate,
      days: data?.days || {},
      onSelect: selectDate
    });
    const gridWrap = el("div", { class: `wk-cal-wrap${data ? "" : " is-loading"}` }, grid);
    addSwipe(gridWrap, (delta) => showMonth(shiftMonth(state.month, delta)));

    setChildren(historySection,
      el("h2", { class: "section-heading", id: "wk-history-heading" }, "History"),
      el("div", { class: "card wk-cal-card" },
        el("p", { class: "wk-cal-summary", "aria-live": "polite" }, summaryLine(data)),
        el("div", { class: "wk-cal-nav" },
          el("button", {
            type: "button",
            class: "wk-icon-button",
            "aria-label": `Previous month, ${monthLabel(shiftMonth(state.month, -1))}`,
            onclick: () => showMonth(shiftMonth(state.month, -1))
          }, icon("chevron-left")),
          el("h3", { class: "wk-cal-month" }, monthLabel(state.month)),
          el("button", {
            type: "button",
            class: "wk-icon-button",
            "aria-label": `Next month, ${monthLabel(shiftMonth(state.month, 1))}`,
            onclick: () => showMonth(shiftMonth(state.month, 1))
          }, icon("chevron")),
          el("button", {
            type: "button",
            class: "button button-secondary wk-today-button",
            "aria-pressed": String(isCurrentMonth && state.selectedDate === state.todayDate),
            onclick: () => showMonth(state.todayDate.slice(0, 7), { select: state.todayDate })
          }, "Today")
        ),
        gridWrap,
        categoryLegend()
      ),
      dayPanel(data)
    );
  }

  // ---- Garmin ----

  function drawGarmin() {
    const status = state.overview.garmin;
    if (!status.configured) {
      setChildren(garminSection,
        el("div", { class: "card wk-garmin-card" },
          el("div", { class: "wk-garmin-text" },
            el("strong", {}, "Garmin"),
            el("span", { class: "muted" }, "Not connected. ", el("a", { href: "/settings/connections" }, "Add your Garmin key in Settings"), ".")
          )
        )
      );
      return;
    }
    const syncButton = el("button", {
      type: "button",
      class: "button button-secondary",
      onclick: async () => {
        syncButton.disabled = true;
        syncButton.lastChild.textContent = "Syncing…";
        try {
          const result = await api.post("/api/workouts/garmin/sync", {}, { timeoutMs: 120_000 });
          state.calendars.clear();
          await refreshAfterChange();
          drawGarmin();
          toast.show(`Garmin synced: ${result.added} new ${result.added === 1 ? "activity" : "activities"}.`);
        } catch (error) {
          await loadOverview().catch(() => {});
          drawGarmin();
          toast.show(error.message, "error");
        }
      }
    }, icon("sync"), el("span", {}, "Sync now"));

    const synced = status.lastSyncedAt
      ? `Synced ${new Date(status.lastSyncedAt).toLocaleString(undefined, {
          month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
        })}`
      : "Not synced yet";
    setChildren(garminSection,
      status.error ? el("p", { class: "wk-alert", role: "alert" }, status.message) : null,
      el("div", { class: "card wk-garmin-card" },
        el("div", { class: "wk-garmin-text" },
          el("strong", {}, "Garmin"),
          el("span", { class: "muted" }, synced)
        ),
        syncButton
      )
    );
  }

  // ---- First render ----

  return {
    async start() {
      await loadOverview();
      const requested = new URLSearchParams(location.search).get("date");
      if (isDateString(requested)) {
        state.selectedDate = requested;
        history.replaceState(null, "", "/workouts");
      } else {
        state.selectedDate = state.todayDate;
      }
      state.month = state.selectedDate.slice(0, 7);
      await loadMonth(state.month);
      drawQuickLog();
      drawSince();
      drawHistory();
      if (garminOn) drawGarmin();
      root.replaceChildren(...[quickSection, sinceSection, historySection, garminOn ? garminSection : null, toast.node].filter(Boolean));
      if (isDateString(requested)) {
        historySection.querySelector(".wk-day-panel")?.scrollIntoView({ block: "start" });
      }
    },
    dispose() { toast.dispose(); }
  };
}

export async function render(root, ctx) {
  await loadStylesheet();
  const subpath = ctx.subpath || "";
  const match = /^\/log(?:\/([1-9]\d{0,17}))?\/?$/.exec(subpath);
  if (subpath && !match) {
    ctx.navigate("/workouts", { replace: true });
    return undefined;
  }
  if (match) {
    const { renderLogPage } = await import("./log-view.js");
    return renderLogPage(root, ctx, match[1] || null);
  }

  const page = renderMain(root, ctx);
  try {
    await page.start();
  } catch (error) {
    root.replaceChildren(el("p", { class: "view-error", role: "alert" }, error.message));
  }
  return () => page.dispose();
}
