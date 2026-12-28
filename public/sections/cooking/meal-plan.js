// Meal plan (cooking.mealplan): a Monday-to-Sunday planner at the top of the grocery page.
// Each meal is a recipe from the site, a recipe-board card or plain text, in a slot
// (breakfast, lunch, dinner, snack). Meals move by dragging the grip or with "Move to…".
// The week's recipe ingredients can go to the grocery list (never twice by accident), and
// meals sync both ways with a "Meals" calendar in Google. Dates come from the server.
import { el, formatLocalDate } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { sortableList } from "../../js/drag-list.js";

const SLOTS = ["breakfast", "lunch", "dinner", "snack"];
const SLOT_LABELS = { breakfast: "Breakfast", lunch: "Lunch", dinner: "Dinner", snack: "Snack" };
const SYNC_EVERY_MS = 15 * 60 * 1000;
const API = "/api/cooking/meals";

function setChildren(node, ...children) {
  node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
}

function addDays(date, days) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function timeLabel(hhmm) {
  if (!hhmm) return "";
  const [hours, minutes] = hhmm.split(":").map(Number);
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" })
    .format(new Date(Date.UTC(2000, 0, 1, hours, minutes)));
}

function servingsLabel(value) {
  if (value === null || value === undefined) return null;
  return `${value} serving${Number(value) === 1 ? "" : "s"}`;
}

function agoLabel(iso) {
  if (!iso) return "never";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : formatLocalDate(String(iso).slice(0, 10), { month: "short", day: "numeric" });
}

export function createMealPlan({ api, onGroceriesAdded = () => {} }) {
  const state = {
    data: null,
    week: null,
    error: null,
    busy: false,
    open: null, // { type: "add" | "edit" | "move" | "menu", date, slot, id }
    panel: null, // "groceries" | "settings"
    groceries: null,
    busyBlocks: [],
    message: null
  };
  let disposed = false;
  let timer = null;

  const node = el("section", { class: "mp card", "aria-label": "Meal plan" });
  const status = el("p", { class: "ck-status", role: "status" });

  const sorter = sortableList({
    isBusy: () => state.busy || Boolean(state.open),
    targetLists: () => [...node.querySelectorAll(".mp-meals")],
    onMove: (id, index, target) => move(id, { date: target.dataset.date, slot: target.dataset.slot, index }),
    onIdle: () => draw()
  });

  function say(text, type = "info") {
    state.message = text ? { text, type } : null;
  }

  async function load({ quiet = false } = {}) {
    try {
      const query = state.week ? `?week=${encodeURIComponent(state.week)}` : "";
      state.data = await api.get(`${API}${query}`);
      state.week = state.data.week;
      state.error = null;
      if (state.data.settings.showBusy && state.data.google.connected) loadBusy();
      else state.busyBlocks = [];
    } catch (error) {
      if (!quiet || !state.data) state.error = error.message;
    }
  }

  async function loadBusy() {
    const week = state.week;
    try {
      const { busy } = await api.get(`${API}/busy?week=${encodeURIComponent(week)}`);
      if (disposed || week !== state.week) return;
      state.busyBlocks = busy;
      draw();
    } catch {
      state.busyBlocks = [];
    }
  }

  async function act(work, { reload = true } = {}) {
    if (state.busy) return;
    state.busy = true;
    say(null);
    draw();
    try {
      await work();
      if (reload) await load();
    } catch (error) {
      say(error.message, "error");
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  function move(id, target) {
    return act(async () => {
      await api.post(`${API}/${encodeURIComponent(id)}/move`, target);
      state.open = null;
    });
  }

  async function sync({ quiet = false } = {}) {
    if (!state.data?.google.connected || !state.data.google.canWriteMeals) return;
    try {
      await api.post(`${API}/sync`, {});
    } catch (error) {
      if (!quiet) say(error.message, "error");
    }
    if (!state.busy && !state.open && !sorter.isDragging()) {
      await load({ quiet: true });
      if (!disposed) draw();
    }
  }

  function changeWeek(week) {
    state.week = week;
    state.open = null;
    state.panel = null;
    state.groceries = null;
    act(async () => {}, { reload: true });
  }

  // ---- Header and week ----

  function header() {
    const data = state.data;
    const collapsed = data?.settings.collapsed;
    return el("div", { class: "mp-header" },
      el("button", {
        type: "button",
        class: "mp-toggle",
        "aria-expanded": collapsed ? "false" : "true",
        onclick: () => act(async () => {
          await api.put("/api/cooking/meal-settings", { collapsed: !collapsed });
        })
      },
      icon("calendar"),
      el("span", { class: "mp-title" }, "Meal plan"),
      data ? el("span", { class: "mp-count muted" }, `This week: ${data.thisWeekCount} meal${data.thisWeekCount === 1 ? "" : "s"}`) : null,
      el("span", { class: `mp-chevron${collapsed ? "" : " is-open"}` }, icon("chevron"))));
  }

  function weekNav() {
    const data = state.data;
    const end = addDays(data.week, 6);
    const label = `${formatLocalDate(data.week, { month: "short", day: "numeric" })} – ${formatLocalDate(end, { month: "short", day: "numeric" })}`;
    return el("div", { class: "mp-week" },
      el("button", { type: "button", class: "icon-button mp-prev", "aria-label": "Previous week", onclick: () => changeWeek(addDays(data.week, -7)) }, icon("chevron")),
      el("div", { class: "mp-week-label" },
        el("strong", {}, data.week === data.thisWeek ? "This week" : label),
        data.week === data.thisWeek ? el("span", { class: "muted" }, label) : null),
      data.week !== data.thisWeek
        ? el("button", { type: "button", class: "small-button", onclick: () => changeWeek(data.thisWeek) }, "This week")
        : null,
      el("button", { type: "button", class: "icon-button", "aria-label": "Next week", onclick: () => changeWeek(addDays(data.week, 7)) }, icon("chevron")));
  }

  function googleLine() {
    const google = state.data.google;
    if (!google.configured) return null;
    if (!google.connected) {
      return el("p", { class: "mp-google muted" },
        el("a", { href: "/api/school/google/connect?return=cooking" }, "Connect Google"),
        " to put your meals in a Meals calendar.");
    }
    if (google.error === "needs_scope") {
      return el("p", { class: "mp-google is-warn" }, google.message, " ",
        el("a", { href: "/api/school/google/connect?return=cooking" }, "Reconnect Google"));
    }
    if (google.error === "calendar_gone") {
      return el("div", { class: "mp-google is-warn" }, el("p", {}, google.message),
        el("button", {
          type: "button",
          class: "small-button",
          onclick: () => act(async () => {
            await api.post(`${API}/google/recreate`, {});
            await api.post(`${API}/sync`, {});
          })
        }, "Create it again"));
    }
    return el("div", { class: "mp-google" },
      el("span", { class: google.error ? "is-warn" : "muted" },
        google.error ? google.message : `Meals calendar synced ${agoLabel(google.lastSyncedAt)}`),
      el("button", {
        type: "button",
        class: "small-button",
        disabled: state.busy,
        onclick: () => act(async () => { await api.post(`${API}/sync`, {}); })
      }, icon("sync"), "Sync"));
  }

  function toolbar() {
    return el("div", { class: "mp-toolbar" },
      el("button", {
        type: "button",
        class: "button button-secondary",
        disabled: state.busy || !state.data.recipeSite,
        onclick: () => openGroceries()
      }, icon("cooking"), "Add this week's ingredients"),
      el("button", {
        type: "button",
        class: "icon-button",
        "aria-label": "Meal plan settings",
        "aria-expanded": state.panel === "settings" ? "true" : "false",
        onclick: () => { state.panel = state.panel === "settings" ? null : "settings"; draw(); }
      }, icon("settings")));
  }

  // ---- Days ----

  function dayCard(day) {
    const data = state.data;
    const isToday = day.date === data.today;
    const busy = state.busyBlocks.filter((block) => block.date === day.date);
    return el("section", { class: `mp-day${isToday ? " is-today" : ""}${day.date < data.today ? " is-past" : ""}`, "aria-label": formatLocalDate(day.date) },
      el("h3", { class: "mp-day-heading" },
        el("span", {}, formatLocalDate(day.date, { weekday: "short", month: "short", day: "numeric" })),
        isToday ? el("span", { class: "mp-today" }, "Today") : null),
      busy.length
        ? el("p", { class: "mp-busy" }, icon("lock"), "Busy ", busy.map((block) => `${timeLabel(block.start)}–${timeLabel(block.end)}`).join(", "))
        : null,
      SLOTS.filter((slot) => data.settings.slots[slot].on || day.meals.some((meal) => meal.slot === slot))
        .map((slot) => slotBlock(day, slot)));
  }

  function slotBlock(day, slot) {
    const meals = day.meals.filter((meal) => meal.slot === slot);
    const adding = state.open?.type === "add" && state.open.date === day.date && state.open.slot === slot;
    return el("div", { class: "mp-slot" },
      el("div", { class: "mp-slot-head" },
        el("span", { class: "mp-slot-name" }, SLOT_LABELS[slot]),
        el("span", { class: "mp-slot-time muted" }, timeLabel(state.data.settings.slots[slot].time)),
        el("button", {
          type: "button",
          class: "icon-button mp-add",
          "aria-label": `Add ${SLOT_LABELS[slot].toLowerCase()} on ${formatLocalDate(day.date)}`,
          "aria-expanded": adding ? "true" : "false",
          disabled: state.busy,
          onclick: () => {
            state.open = adding ? null : { type: "add", date: day.date, slot, kind: "recipe", query: "", picked: null };
            draw();
            if (!adding) loadPicker();
          }
        }, icon("plus"))),
      el("ul", { class: "mp-meals", "data-date": day.date, "data-slot": slot }, meals.map(mealRow)),
      adding ? addForm() : null);
  }

  function mealRow(meal) {
    const open = state.open?.id === meal.id ? state.open : null;
    const handle = el("button", { type: "button", class: "ck-handle mp-handle", "aria-label": `Drag ${meal.title}` }, icon("grip"));
    const row = el("li", { class: `mp-meal${meal.fromGoogle ? " is-from-google" : ""}`, "data-item-id": meal.id });
    handle.addEventListener("pointerdown", (event) => sorter.start(event, row));
    const title = meal.recipeUrl
      ? el("a", { class: "mp-meal-title", href: meal.recipeUrl, target: "_blank", rel: "noopener noreferrer" }, meal.title)
      : el("span", { class: "mp-meal-title" }, meal.title);
    const details = [
      meal.timeOverride ? timeLabel(meal.timeOverride) : null,
      servingsLabel(meal.servings),
      meal.groceriesAddedAt ? "on grocery list" : null
    ].filter(Boolean).join(" · ");
    setChildren(row,
      el("div", { class: "mp-meal-line" },
        handle,
        el("div", { class: "mp-meal-copy" },
          title,
          details ? el("span", { class: "mp-meal-meta muted" }, details) : null,
          meal.note ? el("span", { class: "mp-meal-note" }, meal.note) : null,
          meal.fromGoogle ? el("span", { class: "mp-badge" }, "updated from Google") : null),
        el("button", {
          type: "button",
          class: "icon-button mp-more",
          "aria-label": `Options for ${meal.title}`,
          "aria-expanded": open?.type === "menu" ? "true" : "false",
          onclick: () => { state.open = open ? null : { type: "menu", id: meal.id }; draw(); }
        }, "…")),
      open?.type === "menu" ? mealMenu(meal) : null,
      open?.type === "edit" ? editForm(meal) : null,
      open?.type === "move" ? moveForm(meal) : null);
    return row;
  }

  function mealMenu(meal) {
    return el("div", { class: "mp-menu" },
      el("button", { type: "button", class: "small-button", onclick: () => { state.open = { type: "edit", id: meal.id }; draw(); } }, icon("edit"), "Edit"),
      el("button", { type: "button", class: "small-button", onclick: () => { state.open = { type: "move", id: meal.id }; draw(); } }, icon("arrow"), "Move to…"),
      el("button", {
        type: "button",
        class: "small-button danger",
        onclick: () => act(async () => {
          await api.delete(`${API}/${encodeURIComponent(meal.id)}`);
          state.open = null;
        })
      }, icon("trash"), "Delete"));
  }

  function field(label, input, hint) {
    return el("label", { class: "mp-field" }, el("span", {}, label), input, hint ? el("span", { class: "field-hint" }, hint) : null);
  }

  function editForm(meal) {
    const title = el("input", { type: "text", maxlength: "200", value: meal.title, required: true });
    const servings = el("input", { type: "number", min: "0.25", max: "100", step: "0.25", inputmode: "decimal", value: meal.servings ?? "" });
    const time = el("input", { type: "time", value: meal.time });
    const note = el("textarea", { maxlength: "1000", rows: "2" });
    note.value = meal.note || "";
    return el("form", {
      class: "mp-form",
      onsubmit: (event) => {
        event.preventDefault();
        act(async () => {
          const slotTime = state.data.settings.slots[meal.slot].time;
          await api.patch(`${API}/${encodeURIComponent(meal.id)}`, {
            ...(meal.kind === "text" && { title: title.value }),
            servings: servings.value === "" ? null : Number(servings.value),
            note: note.value,
            time: time.value && time.value !== slotTime ? time.value : null
          });
          state.open = null;
        });
      }
    },
    meal.kind === "text" ? field("Meal", title) : null,
    field("Servings", servings),
    field("Time", time, "Leave it at the slot's time unless this meal is different."),
    field("Note", note),
    formActions("Save"));
  }

  function moveForm(meal) {
    const date = el("input", { type: "date", value: meal.date, required: true });
    const slot = el("select", {}, SLOTS.map((value) => el("option", { value, selected: value === meal.slot }, SLOT_LABELS[value])));
    const quick = el("div", { class: "mp-quick-days" }, state.data.days.map((day) => el("button", {
      type: "button",
      class: `small-button${day.date === meal.date ? " is-current" : ""}`,
      onclick: () => { date.value = day.date; }
    }, formatLocalDate(day.date, { weekday: "short" }))));
    return el("form", {
      class: "mp-form",
      onsubmit: (event) => {
        event.preventDefault();
        if (!date.value) return;
        move(meal.id, { date: date.value, slot: slot.value });
      }
    }, quick, field("Day", date), field("Meal", slot), formActions("Move"));
  }

  function formActions(label) {
    return el("div", { class: "form-actions" },
      el("button", { type: "button", class: "button button-secondary", onclick: () => { state.open = null; draw(); } }, "Cancel"),
      el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, label));
  }

  // ---- Adding a meal ----

  let pickerTimer = null;
  async function loadPicker() {
    const open = state.open;
    if (open?.type !== "add") return;
    try {
      if (open.kind === "recipe") {
        const { recipes } = await api.get(`${API}/recipes?q=${encodeURIComponent(open.query || "")}`);
        if (state.open === open) open.options = recipes.map((recipe) => ({ id: recipe.id, title: recipe.title }));
      } else if (open.kind === "card") {
        const { cards } = await api.get(`${API}/cards`);
        if (state.open === open) open.options = cards.map((card) => ({ id: card.id, title: card.title }));
      }
      open.error = null;
    } catch (error) {
      open.options = [];
      open.error = error.message;
    }
    if (state.open === open && !disposed) drawAddOptions();
  }

  let optionsNode = null;
  function drawAddOptions() {
    const open = state.open;
    if (!optionsNode || open?.type !== "add") return;
    const options = open.options;
    setChildren(optionsNode,
      open.error ? el("p", { class: "ck-status is-error" }, open.error) : null,
      !options ? el("p", { class: "muted" }, "Loading…") : null,
      options && !options.length && !open.error
        ? el("p", { class: "muted" }, open.kind === "card" ? "Your recipe board is empty." : "No recipes match.")
        : null,
      options?.length
        ? el("ul", { class: "mp-options", role: "listbox", "aria-label": open.kind === "card" ? "Board cards" : "Recipes" },
          options.map((option) => el("li", {},
            el("button", {
              type: "button",
              role: "option",
              class: `mp-option${open.picked === option.id ? " is-picked" : ""}`,
              "aria-selected": open.picked === option.id ? "true" : "false",
              onclick: () => { open.picked = option.id; drawAddOptions(); }
            }, open.picked === option.id ? icon("check") : null, option.title))))
        : null);
  }

  function addForm() {
    const open = state.open;
    const kinds = [["recipe", "Recipe"], ...(state.data.boardOn ? [["card", "Board"]] : []), ["text", "Text"]];
    const text = el("input", { type: "text", maxlength: "200", placeholder: "Leftovers, eat out…", "aria-label": "Meal" });
    const search = el("input", { type: "search", placeholder: "Search your recipes", "aria-label": "Search recipes", value: open.query || "" });
    search.addEventListener("input", () => {
      open.query = search.value;
      clearTimeout(pickerTimer);
      pickerTimer = setTimeout(loadPicker, 250);
    });
    const servings = el("input", { type: "number", min: "0.25", max: "100", step: "0.25", inputmode: "decimal", placeholder: "Recipe's" });
    const note = el("input", { type: "text", maxlength: "1000", placeholder: "Optional" });
    optionsNode = el("div", { class: "mp-picker" });
    const form = el("form", {
      class: "mp-form mp-add-form",
      onsubmit: (event) => {
        event.preventDefault();
        const body = {
          date: open.date,
          slot: open.slot,
          kind: open.kind,
          servings: servings.value === "" ? null : Number(servings.value),
          note: note.value
        };
        if (open.kind === "text") {
          if (!text.value.trim()) return text.focus();
          body.title = text.value;
        } else if (!open.picked) {
          say(open.kind === "card" ? "Pick a card." : "Pick a recipe.", "error");
          return draw();
        } else if (open.kind === "card") {
          body.cardId = open.picked;
        } else {
          body.recipeId = open.picked;
        }
        act(async () => {
          await api.post(API, body);
          state.open = null;
        });
      }
    },
    el("div", { class: "segmented-control mp-kinds", role: "tablist", "aria-label": "Meal type" }, kinds.map(([value, label]) => el("button", {
      type: "button",
      role: "tab",
      class: `segmented-tab${open.kind === value ? " active" : ""}`,
      "aria-selected": open.kind === value ? "true" : "false",
      onclick: () => {
        if (open.kind === value) return;
        Object.assign(open, { kind: value, picked: null, options: null, error: null });
        draw();
        loadPicker();
      }
    }, label))),
    open.kind === "recipe" ? search : null,
    open.kind === "text" ? text : optionsNode,
    el("div", { class: "mp-form-row" }, field("Servings", servings), field("Note", note)),
    formActions("Add"));
    if (open.kind !== "text") drawAddOptions();
    return form;
  }

  // ---- Ingredients to the grocery list ----

  function openGroceries() {
    act(async () => {
      state.groceries = await api.get(`${API}/groceries?week=${encodeURIComponent(state.week)}`);
      state.groceries.chosen = new Set(state.groceries.items.filter((item) => item.state === "new").map((item) => item.id));
      state.panel = "groceries";
    }, { reload: false });
  }

  function groceriesPanel() {
    const preview = state.groceries;
    const items = preview.items;
    const stateText = (item) => item.state === "added" ? "Already on your list"
      : item.state === "servings_changed" ? `Added before for ${servingsLabel(item.addedServings) || "the recipe's servings"}` : null;
    return el("div", { class: "mp-panel", role: "region", "aria-label": "Add ingredients" },
      el("h3", { class: "mp-panel-title" }, "Add this week's ingredients"),
      items.length
        ? el("ul", { class: "mp-grocery-list" }, items.map((item) => {
          const box = el("input", { type: "checkbox", checked: preview.chosen.has(item.id) });
          box.addEventListener("change", () => { box.checked ? preview.chosen.add(item.id) : preview.chosen.delete(item.id); });
          return el("li", { class: "mp-grocery-item" },
            el("label", { class: "mp-check" }, box,
              el("span", {},
                el("strong", {}, item.title),
                el("span", { class: "muted" }, ` · ${formatLocalDate(item.date, { weekday: "short" })} ${SLOT_LABELS[item.slot].toLowerCase()}${item.servings ? ` · ${servingsLabel(item.servings)}` : ""}`),
                stateText(item) ? el("span", { class: "mp-grocery-state" }, stateText(item)) : null)),
            item.ingredients?.length
              ? el("details", { class: "mp-ingredients" },
                el("summary", {}, `${item.ingredients.length} ingredient${item.ingredients.length === 1 ? "" : "s"} (the site scales them)`),
                el("ul", {}, item.ingredients.map((line) => el("li", {}, line))))
              : item.ingredients === null ? el("p", { class: "muted mp-ingredients" }, "Couldn't load this recipe's ingredients.") : null);
        }))
        : el("p", { class: "muted" }, "No recipes planned this week."),
      preview.skipped.length
        ? el("p", { class: "muted" }, `Not recipes, so not added: ${preview.skipped.map((item) => item.title).join(", ")}`)
        : null,
      el("div", { class: "form-actions" },
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.panel = null; state.groceries = null; draw(); } }, "Cancel"),
        el("button", {
          type: "button",
          class: "button button-primary",
          disabled: state.busy || !items.length,
          onclick: () => act(async () => {
            const ids = [...preview.chosen];
            if (!ids.length) { say("Tick at least one meal."); return; }
            const again = items.filter((item) => item.state !== "new" && preview.chosen.has(item.id)).map((item) => item.id);
            try {
              const result = await api.post(`${API}/groceries`, { week: state.week, ids, again });
              const count = result.added.reduce((sum, item) => sum + item.items, 0);
              say(`Added ${count} item${count === 1 ? "" : "s"} from ${result.added.length} recipe${result.added.length === 1 ? "" : "s"}.`);
            } finally {
              state.panel = null;
              state.groceries = null;
              onGroceriesAdded();
            }
          })
        }, "Add to grocery list")));
  }

  // ---- Settings ----

  function settingsPanel() {
    const settings = state.data.settings;
    const rows = SLOTS.map((slot) => {
      const value = settings.slots[slot];
      return {
        slot,
        on: el("input", { type: "checkbox", checked: value.on, "aria-label": `Show ${SLOT_LABELS[slot]}` }),
        time: el("input", { type: "time", value: value.time, required: true, "aria-label": `${SLOT_LABELS[slot]} time` }),
        minutes: el("input", { type: "number", min: "5", max: "240", step: "5", value: value.minutes, inputmode: "numeric", "aria-label": `${SLOT_LABELS[slot]} length in minutes` })
      };
    });
    const showBusy = el("input", { type: "checkbox", checked: settings.showBusy });
    return el("form", {
      class: "mp-panel mp-form",
      onsubmit: (event) => {
        event.preventDefault();
        act(async () => {
          await api.put("/api/cooking/meal-settings", {
            slots: Object.fromEntries(rows.map((row) => [row.slot, { on: row.on.checked, time: row.time.value, minutes: Number(row.minutes.value) }])),
            showBusy: showBusy.checked
          });
          state.panel = null;
          say("Saved.");
        });
      }
    },
    el("h3", { class: "mp-panel-title" }, "Meal slots"),
    el("p", { class: "field-hint" }, "Times and lengths are used for the Meals calendar in Google."),
    el("div", { class: "mp-slot-settings" }, rows.map((row) => el("div", { class: "mp-slot-setting" },
      el("label", { class: "mp-check" }, row.on, el("span", {}, SLOT_LABELS[row.slot])),
      row.time,
      el("label", { class: "mp-minutes" }, row.minutes, el("span", { class: "muted" }, "min"))))),
    state.data.google.connected
      ? el("label", { class: "mp-check" }, showBusy, el("span", {}, "Show when I'm busy (from my main Google calendar, read only)"))
      : null,
    el("div", { class: "form-actions" },
      el("button", { type: "button", class: "button button-secondary", onclick: () => { state.panel = null; draw(); } }, "Cancel"),
      el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Save")));
  }

  // ---- Drawing ----

  function draw() {
    if (disposed || sorter.isDragging()) return;
    const data = state.data;
    if (state.message) {
      status.textContent = state.message.text;
      status.className = `ck-status${state.message.type === "error" ? " is-error" : ""}`;
    } else {
      status.textContent = "";
      status.className = "ck-status";
    }
    if (!data) {
      setChildren(node, header(), state.error ? el("p", { class: "ck-status is-error" }, state.error) : el("p", { class: "muted mp-loading" }, "Loading…"));
      return;
    }
    if (data.settings.collapsed) {
      setChildren(node, header(), status);
      return;
    }
    const focused = document.activeElement && node.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = focused?.getAttribute("aria-label");
    setChildren(node,
      header(),
      weekNav(),
      googleLine(),
      toolbar(),
      status,
      state.panel === "settings" ? settingsPanel() : null,
      state.panel === "groceries" && state.groceries ? groceriesPanel() : null,
      el("div", { class: "mp-days" }, data.days.map(dayCard)));
    if (focusKey) node.querySelector(`[aria-label="${CSS.escape(focusKey)}"]`)?.focus();
    const form = node.querySelector(".mp-form input:not([type=checkbox]), .mp-add-form input");
    if (state.open && state.open.type !== "menu" && form && !node.contains(document.activeElement)) form.focus({ preventScroll: true });
  }

  function startTimer() {
    clearInterval(timer);
    timer = setInterval(() => { if (document.visibilityState === "visible") sync({ quiet: true }); }, SYNC_EVERY_MS);
  }

  const onVisible = () => {
    if (document.visibilityState === "visible" && !state.busy && !state.open) load({ quiet: true }).then(draw);
  };
  document.addEventListener("visibilitychange", onVisible);

  return {
    node,
    async start() {
      draw();
      await load();
      draw();
      startTimer();
      // Pick up edits made in Google since the last sync.
      sync({ quiet: true });
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
      clearTimeout(pickerTimer);
      sorter.dispose();
      document.removeEventListener("visibilitychange", onVisible);
    }
  };
}
