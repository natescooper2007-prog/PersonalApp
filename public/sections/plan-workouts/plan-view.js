// "Plan workout": /plan-workouts/plan?date=… (new) and /plan-workouts/plan/<id> (edit).
// Sport, title, date, start time, planned duration, target distance, intensity, notes, and a
// weekly repeat (chosen days, until a date or for N weeks). Editing a repeating plan asks
// "this one or all future ones".
import { el, formatLocalDate } from "../../js/ui.js";
import { icon } from "../../js/icons.js";

const SPORT_ICONS = {
  run: "run", ride: "ride", swim: "swim", walk: "walk", hike: "hike", strength: "strength",
  yoga: "yoga", hiit: "hiit", row: "row", ski: "ski", other: "other"
};
const WEEKDAYS = [[1, "M", "Monday"], [2, "T", "Tuesday"], [3, "W", "Wednesday"], [4, "T", "Thursday"], [5, "F", "Friday"], [6, "S", "Saturday"], [7, "S", "Sunday"]];
const INTENSITIES = [["", "Not set"], ["easy", "Easy"], ["moderate", "Moderate"], ["hard", "Hard"]];

function isoWeekday(date) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7;
}

function field(labelText, control, { id, hint } = {}) {
  return el("div", { class: "wk-field" },
    el("label", { class: "wk-field-label", for: id }, labelText),
    control,
    hint ? el("p", { class: "wk-field-hint" }, hint) : null);
}

function textInput(attributes) {
  return el("input", { class: "form-control", type: "text", autocomplete: "off", ...attributes });
}

export async function renderPlanPage(root, { api, navigate, setTitle }, planId, { base, apiBase }) {
  const editing = Boolean(planId);
  setTitle(editing ? "Edit planned workout" : "Plan workout");
  document.title = `${editing ? "Edit planned workout" : "Plan workout"} · Hub`;
  let data;
  try {
    const date = new URLSearchParams(location.search).get("date");
    data = editing
      ? await api.get(`${apiBase}/planned/${planId}`)
      : await api.get(`${apiBase}/planned/new${date ? `?date=${encodeURIComponent(date)}` : ""}`);
  } catch (error) {
    root.replaceChildren(el("p", { class: "view-error", role: "alert" }, error.message));
    return undefined;
  }
  const plan = data.plan || null;
  const series = data.series || null;
  const sports = data.sports;
  let sport = sports.find((entry) => entry.typeKey === plan?.typeKey) || sports[0];
  let titleEdited = editing;

  const sportTiles = el("div", { class: "wk-sport-grid" }, sports.map((entry) => {
    const radio = el("input", {
      type: "radio", name: "sport", id: `wk-plan-sport-${entry.id}`, value: entry.id, class: "wk-sport-radio",
      checked: entry.id === sport.id,
      onchange: () => {
        sport = entry;
        distanceField.hidden = !sport.distance;
        if (!titleEdited) title.value = sport.label;
      }
    });
    return el("div", { class: "wk-sport-option" }, radio,
      el("label", { class: "wk-sport-tile", for: `wk-plan-sport-${entry.id}` }, icon(SPORT_ICONS[entry.id] || "other"), el("span", {}, entry.label)));
  }));

  const title = textInput({ id: "wk-plan-title", maxlength: "120", required: true });
  title.value = plan?.title || sport.label;
  title.addEventListener("input", () => { titleEdited = title.value.trim() !== ""; });

  const date = el("input", { id: "wk-plan-date", class: "form-control", type: "date", required: true });
  date.value = plan?.date || data.date;
  const startTime = el("input", { id: "wk-plan-time", class: "form-control", type: "time", required: true });
  startTime.value = plan?.startTime || data.startTime;

  const seconds = plan?.durationSeconds || 3600;
  const hours = textInput({ id: "wk-plan-hours", inputmode: "numeric", maxlength: "2", "aria-label": "Hours", value: String(Math.floor(seconds / 3600)) });
  const minutes = textInput({ id: "wk-plan-minutes", inputmode: "numeric", maxlength: "2", "aria-label": "Minutes", value: String(Math.floor((seconds % 3600) / 60)).padStart(2, "0") });
  const duration = el("div", { class: "wk-duration wk-plan-duration", role: "group", "aria-labelledby": "wk-plan-duration-label" },
    el("div", { class: "wk-unit-input" }, hours, el("span", { "aria-hidden": "true" }, "h")),
    el("div", { class: "wk-unit-input" }, minutes, el("span", { "aria-hidden": "true" }, "m")));

  const distance = textInput({ id: "wk-plan-distance", inputmode: "decimal", maxlength: "8", placeholder: "Optional",
    value: plan?.targetDistanceMeters ? String(Math.round(plan.targetDistanceMeters / 10) / 100) : "" });
  const distanceField = el("div", { class: "wk-field" },
    el("label", { class: "wk-field-label", for: "wk-plan-distance" }, "Target distance"),
    el("div", { class: "wk-unit-input" }, distance, el("span", { "aria-hidden": "true" }, "km")));
  distanceField.hidden = !sport.distance;

  let intensity = plan?.intensity || "";
  const intensityGroup = el("div", { class: "segmented-control wk-plan-intensity", role: "radiogroup", "aria-labelledby": "wk-plan-intensity-label" });
  function drawIntensity() {
    intensityGroup.replaceChildren(...INTENSITIES.map(([value, label]) => el("button", {
      type: "button",
      role: "radio",
      class: `segmented-tab${intensity === value ? " active" : ""}`,
      "aria-checked": intensity === value ? "true" : "false",
      onclick: () => { intensity = value; drawIntensity(); }
    }, label)));
  }
  drawIntensity();

  const notes = el("textarea", { id: "wk-plan-notes", class: "form-control", rows: "3", maxlength: "1000" });
  notes.value = plan?.notes || "";

  // ---- Repeat ----
  const repeatOn = el("input", { type: "checkbox", id: "wk-plan-repeat", checked: Boolean(series) });
  const chosenDays = new Set(series ? series.weekdays : [isoWeekday(date.value)]);
  const dayButtons = el("div", { class: "wk-plan-days", role: "group", "aria-label": "Repeat on" });
  function drawDays() {
    dayButtons.replaceChildren(...WEEKDAYS.map(([value, letter, name]) => el("button", {
      type: "button",
      class: `wk-plan-day${chosenDays.has(value) ? " is-on" : ""}`,
      "aria-pressed": chosenDays.has(value) ? "true" : "false",
      "aria-label": name,
      onclick: () => {
        if (chosenDays.has(value)) chosenDays.delete(value);
        else chosenDays.add(value);
        drawDays();
      }
    }, letter)));
  }
  drawDays();
  let endMode = "weeks";
  const until = el("input", { type: "date", class: "form-control", "aria-label": "Repeat until" });
  until.value = series?.until || "";
  if (series) endMode = "until";
  const weeks = textInput({ inputmode: "numeric", maxlength: "2", value: "8", "aria-label": "Number of weeks" });
  const endChoice = (value, label, control) => {
    const radio = el("input", { type: "radio", name: "wk-plan-end", value, checked: endMode === value, onchange: () => { endMode = value; } });
    return el("label", { class: "wk-plan-end" }, radio, el("span", {}, label), control);
  };
  const repeatDetails = el("div", { class: "wk-plan-repeat-details" },
    dayButtons,
    endChoice("weeks", "For", el("span", { class: "wk-plan-weeks" }, weeks, el("span", {}, "weeks"))),
    endChoice("until", "Until", until));
  const repeatField = el("fieldset", { class: "wk-fieldset wk-plan-repeat" },
    el("legend", { class: "wk-field-label" }, "Repeat"),
    el("label", { class: "wk-plan-check", for: "wk-plan-repeat" }, repeatOn, el("span", {}, "Repeat weekly")),
    repeatDetails);
  const syncRepeat = () => { repeatDetails.hidden = !repeatOn.checked; };
  repeatOn.addEventListener("change", syncRepeat);
  syncRepeat();

  // ---- Editing a repeating plan: this one or all future ones ----
  let scope = "one";
  const scopeGroup = plan?.repeats ? el("fieldset", { class: "wk-fieldset wk-plan-scope" },
    el("legend", { class: "wk-field-label" }, "Change"),
    ...[["one", "This one only"], ["future", `This and all future ones (from ${formatLocalDate(plan.date, { month: "short", day: "numeric" })})`]].map(([value, label]) =>
      el("label", { class: "wk-plan-end" },
        el("input", { type: "radio", name: "wk-plan-scope", value, checked: value === scope, onchange: () => { scope = value; drawScope(); } }),
        el("span", {}, label)))) : null;
  const dateField = field("Date", date, { id: "wk-plan-date" });
  function drawScope() {
    // "This one" can move to another day; "all future" keeps each one's day and can change the repeat.
    dateField.hidden = editing && scope === "future";
    repeatField.hidden = editing && !(plan?.repeats && scope === "future");
    // Changing the rest of a repeat keeps it repeating (delete it from the day panel instead).
    if (editing && scope === "future") repeatOn.checked = true;
    repeatOn.disabled = editing && scope === "future";
    syncRepeat();
  }
  drawScope();

  const error = el("p", { class: "wk-form-error", role: "alert", hidden: true });
  const save = el("button", { type: "submit", class: "button button-primary wk-save" }, editing ? "Save changes" : "Save plan");
  const showError = (message, target) => { error.textContent = message; error.hidden = false; target?.focus(); };

  const form = el("form", { class: "wk-log-form wk-plan-form", novalidate: true },
    el("fieldset", { class: "wk-fieldset" }, el("legend", { class: "wk-field-label" }, "Sport"), sportTiles),
    scopeGroup,
    field("Title", title, { id: "wk-plan-title" }),
    el("div", { class: "wk-field-row" }, dateField, field("Start time", startTime, { id: "wk-plan-time" })),
    el("div", { class: "wk-field" }, el("span", { class: "wk-field-label", id: "wk-plan-duration-label" }, "Planned duration"), duration),
    distanceField,
    el("div", { class: "wk-field" }, el("span", { class: "wk-field-label", id: "wk-plan-intensity-label" }, "Intensity"), intensityGroup),
    field("Notes", notes, { id: "wk-plan-notes" }),
    repeatField,
    error,
    save);
  form.addEventListener("input", () => { error.hidden = true; });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const h = /^\d{0,2}$/.test(hours.value.trim()) ? Number(hours.value.trim() || 0) : NaN;
    const m = /^\d{0,2}$/.test(minutes.value.trim()) ? Number(minutes.value.trim() || 0) : NaN;
    if (!Number.isFinite(h) || !Number.isFinite(m) || m > 59 || h > 24) return showError("Enter the planned duration as hours and minutes (0–59).", hours);
    const durationSeconds = h * 3600 + m * 60;
    if (durationSeconds < 60) return showError("Enter how long you plan to go.", hours);
    if (!title.value.trim()) return showError("Enter a title.", title);
    if (!date.value || !startTime.value) return showError("Enter the date and start time.", date);
    const kmText = distance.value.trim().replace(",", ".");
    if (sport.distance && kmText && !/^\d+(\.\d+)?$/.test(kmText)) return showError("Enter the target distance in kilometers, like 5.", distance);
    const body = {
      typeKey: sport.typeKey,
      title: title.value.trim(),
      date: date.value,
      startTime: startTime.value.slice(0, 5),
      durationSeconds,
      targetDistanceMeters: sport.distance && kmText ? Math.round(Number(kmText) * 1000 * 100) / 100 : null,
      intensity: intensity || null,
      notes: notes.value
    };
    const wantsRepeat = !repeatField.hidden && repeatOn.checked;
    if (wantsRepeat) {
      if (!chosenDays.size) return showError("Pick the days it repeats on.", dayButtons.querySelector("button"));
      const weekdays = [...chosenDays].sort();
      if (endMode === "weeks") {
        const count = Number(weeks.value.trim());
        if (!Number.isInteger(count) || count < 1 || count > 52) return showError("Repeat for 1 to 52 weeks.", weeks);
        body.repeat = { weekdays, weeks: count };
      } else {
        if (!until.value) return showError("Choose when it stops repeating.", until);
        body.repeat = { weekdays, until: until.value };
      }
    }
    if (editing) {
      body.scope = scope;
      if (scope === "future") delete body.date;
    }
    save.disabled = true;
    try {
      const result = editing
        ? await api.patch(`${apiBase}/planned/${planId}`, body)
        : await api.post(`${apiBase}/planned`, body);
      navigate(`${base}?date=${result.date}`);
    } catch (caught) {
      save.disabled = false;
      showError(caught.message);
    }
  });

  root.replaceChildren(form);
  return undefined;
}
