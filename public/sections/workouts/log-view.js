// "Log workout" page: /workouts/log (new) and /workouts/log/<id> (edit); Plan Workouts uses it
// at /plan-workouts/log with its own API base (same manual_workouts rows), and
// /plan-workouts/log?plan=<id> for "Mark done": filled in from the plan, saved as a logged
// workout that marks the plan done.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { SPEED_PLACEHOLDERS, SPEED_UNITS, parseSpeed, solve, speedKind, speedText } from "./pace.js";

const SPORT_ICONS = {
  run: "run",
  ride: "ride",
  swim: "swim",
  walk: "walk",
  hike: "hike",
  strength: "strength",
  yoga: "yoga",
  hiit: "hiit",
  row: "row",
  ski: "ski",
  other: "other"
};
const TITLE_NAMES = { yoga: "Yoga" };

function partOfDay(startTime) {
  const hour = Number(String(startTime || "").slice(0, 2));
  if (!Number.isFinite(hour)) return "";
  if (hour >= 5 && hour < 12) return "Morning";
  if (hour >= 12 && hour < 17) return "Afternoon";
  if (hour >= 17 && hour < 21) return "Evening";
  return "Night";
}

function suggestedTitle(sport, startTime) {
  return `${partOfDay(startTime)} ${TITLE_NAMES[sport.id] || sport.label}`.trim();
}

function field(labelText, control, { id, hint } = {}) {
  return el("div", { class: "wk-field" },
    el("label", { class: "wk-field-label", for: id }, labelText),
    control,
    hint ? el("p", { class: "wk-field-hint" }, hint) : null
  );
}

function numberInput({ id, value, label, inputmode = "numeric", maxlength, placeholder }) {
  const input = el("input", {
    id,
    class: "form-control",
    type: "text",
    inputmode,
    autocomplete: "off",
    maxlength,
    placeholder,
    "aria-label": label
  });
  if (value !== null && value !== undefined) input.value = value;
  return input;
}

function parseWhole(input, max) {
  const text = input.value.trim();
  if (text === "") return 0;
  if (!/^\d+$/.test(text)) return Number.NaN;
  const value = Number(text);
  return value <= max ? value : Number.NaN;
}

function parseDecimal(input) {
  const text = input.value.trim().replace(",", ".");
  if (text === "") return null;
  if (!/^\d+(\.\d+)?$/.test(text)) return Number.NaN;
  return Number(text);
}

export async function renderLogPage(root, { api, navigate, setTitle }, workoutId, { base = "/workouts", apiBase = "/api/workouts", planId = null } = {}) {
  const editing = Boolean(workoutId);
  const fromPlan = !editing && Boolean(planId);
  const heading = editing ? "Edit workout" : fromPlan ? "Log planned workout" : "Log workout";
  setTitle(heading);
  document.title = `${heading} · Hub`;

  let data;
  try {
    data = editing
      ? await api.get(`${apiBase}/manual/${workoutId}`)
      : fromPlan
        ? await api.get(`${apiBase}/planned/${planId}/done`)
        : await api.get(`${apiBase}/manual/new`);
  } catch (error) {
    root.replaceChildren(el("p", { class: "view-error", role: "alert" }, error.message));
    return undefined;
  }

  const sports = data.sports;
  const workout = data.workout || null;
  let sport = sports.find((entry) => entry.typeKey === workout?.typeKey) || sports[0];
  let titleEdited = editing || fromPlan;

  // ---- Sport picker (a real radio group, drawn as tiles) ----
  const sportTiles = el("div", { class: "wk-sport-grid" },
    sports.map((entry) => {
      const radio = el("input", {
        type: "radio",
        name: "sport",
        id: `wk-sport-${entry.id}`,
        value: entry.id,
        class: "wk-sport-radio",
        checked: entry.id === sport.id,
        onchange: () => {
          sport = entry;
          updateSportFields();
          if (!titleEdited) title.value = suggestedTitle(sport, startTime.value);
        }
      });
      return el("div", { class: "wk-sport-option" },
        radio,
        el("label", { class: "wk-sport-tile", for: `wk-sport-${entry.id}` },
          icon(SPORT_ICONS[entry.id] || "other"),
          el("span", {}, entry.label)
        )
      );
    })
  );

  // ---- Fields ----
  const date = el("input", { id: "wk-date", class: "form-control", type: "date", required: true });
  date.value = workout?.date || data.date;
  const startTime = el("input", { id: "wk-time", class: "form-control", type: "time", required: true });
  startTime.value = workout?.startTime || data.startTime;
  startTime.addEventListener("input", () => {
    if (!titleEdited) title.value = suggestedTitle(sport, startTime.value);
  });

  const title = el("input", {
    id: "wk-title",
    class: "form-control",
    type: "text",
    maxlength: "120",
    autocomplete: "off",
    required: true
  });
  title.value = workout?.title || suggestedTitle(sport, startTime.value);
  title.addEventListener("input", () => {
    titleEdited = title.value.trim() !== "";
  });
  title.addEventListener("blur", () => {
    if (!title.value.trim()) {
      titleEdited = false;
      title.value = suggestedTitle(sport, startTime.value);
    }
  });

  const seconds = workout?.durationSeconds || 0;
  const hours = numberInput({ id: "wk-hours", label: "Hours", maxlength: "2", placeholder: "0",
    value: workout ? String(Math.floor(seconds / 3600)) : "" });
  const minutes = numberInput({ id: "wk-minutes", label: "Minutes", maxlength: "2", placeholder: "00",
    value: workout ? String(Math.floor((seconds % 3600) / 60)).padStart(2, "0") : "" });
  const secs = numberInput({ id: "wk-seconds", label: "Seconds", maxlength: "2", placeholder: "00",
    value: workout ? String(seconds % 60).padStart(2, "0") : "" });
  const duration = el("div", { class: "wk-duration", role: "group", "aria-labelledby": "wk-duration-label" },
    el("div", { class: "wk-unit-input" }, hours, el("span", { "aria-hidden": "true" }, "h")),
    el("div", { class: "wk-unit-input" }, minutes, el("span", { "aria-hidden": "true" }, "m")),
    el("div", { class: "wk-unit-input" }, secs, el("span", { "aria-hidden": "true" }, "s"))
  );

  const distance = numberInput({
    id: "wk-distance", label: "Distance in kilometers", inputmode: "decimal", maxlength: "8", placeholder: "0.0",
    value: workout?.distanceMeters ? String(Math.round(workout.distanceMeters / 10) / 100) : ""
  });
  const elevation = numberInput({
    id: "wk-elevation", label: "Elevation gain in meters", maxlength: "5", placeholder: "0",
    value: workout?.elevationGainMeters !== null && workout?.elevationGainMeters !== undefined
      ? String(Math.round(workout.elevationGainMeters)) : ""
  });
  const distanceField = el("div", { class: "wk-field" },
    el("label", { class: "wk-field-label", for: "wk-distance" }, "Distance"),
    el("div", { class: "wk-unit-input" }, distance, el("span", { "aria-hidden": "true" }, "km"))
  );
  const elevationField = el("div", { class: "wk-field" },
    el("label", { class: "wk-field-label", for: "wk-elevation" }, "Elevation gain"),
    el("div", { class: "wk-unit-input" }, elevation, el("span", { "aria-hidden": "true" }, "m"))
  );
  const measures = el("div", { class: "wk-field-row" }, distanceField, elevationField);

  // Speed (run, ride, swim): any two of distance, duration and speed give the third.
  const speed = numberInput({ id: "wk-speed", label: "Speed", inputmode: "decimal", maxlength: "6" });
  const speedUnit = el("span", { "aria-hidden": "true" });
  const speedField = el("div", { class: "wk-field" },
    el("label", { class: "wk-field-label", for: "wk-speed" }, "Speed"),
    el("div", { class: "wk-unit-input wk-speed-input" }, speed, speedUnit),
    el("p", { class: "wk-field-hint" }, "Fill in any two of distance, duration and speed; the third is worked out.")
  );
  const typed = []; // the fields you typed in, most recent last
  const currentKind = () => speedKind(sport.typeKey);

  function durationValue() {
    const [h, m, s] = [parseWhole(hours, 99), parseWhole(minutes, 59), parseWhole(secs, 59)];
    if (![h, m, s].every(Number.isFinite)) return Number.NaN;
    return h * 3600 + m * 60 + s;
  }
  function readValues() {
    const km = parseDecimal(distance);
    return {
      meters: km === null ? null : km * 1000,
      seconds: durationValue() || null,
      speed: parseSpeed(currentKind(), speed.value)
    };
  }
  function fill({ field: name, value }) {
    if (name === "seconds") {
      if (!(value >= 1 && value <= 99 * 3600 + 59 * 60 + 59)) return;
      hours.value = String(Math.floor(value / 3600));
      minutes.value = String(Math.floor((value % 3600) / 60)).padStart(2, "0");
      secs.value = String(value % 60).padStart(2, "0");
    } else if (name === "meters") {
      if (!(value > 0 && value <= 1_000_000)) return;
      distance.value = String(Math.round(value / 10) / 100);
    } else {
      speed.value = speedText(currentKind(), value);
    }
  }
  function onTyped(name) {
    if (!currentKind()) return;
    const index = typed.indexOf(name);
    if (index >= 0) typed.splice(index, 1);
    const previous = typed[typed.length - 1] || null;
    typed.push(name);
    const values = readValues();
    if (Object.values(values).some(Number.isNaN)) return;
    const result = solve(values, name, previous);
    if (result) fill(result);
  }
  distance.addEventListener("input", () => onTyped("meters"));
  for (const input of [hours, minutes, secs]) input.addEventListener("input", () => onTyped("seconds"));
  speed.addEventListener("input", () => onTyped("speed"));

  function updateSportFields() {
    distanceField.hidden = !sport.distance;
    elevationField.hidden = !sport.elevation;
    measures.hidden = !sport.distance && !sport.elevation;
    measures.classList.toggle("is-single", sport.distance !== sport.elevation);
    // Speed in this sport's unit, from the distance and duration when both are set.
    const kind = currentKind();
    speedField.hidden = !kind;
    const typedSpeed = typed.indexOf("speed");
    if (typedSpeed >= 0) typed.splice(typedSpeed, 1);
    if (kind) {
      speedUnit.textContent = SPEED_UNITS[kind];
      speed.placeholder = SPEED_PLACEHOLDERS[kind];
      const { meters, seconds } = readValues();
      speed.value = meters > 0 && seconds > 0 ? speedText(kind, meters / seconds) : "";
    } else {
      speed.value = "";
    }
  }
  updateSportFields();

  // Effort is optional: the slider reads "Not set" until it is moved.
  let effort = workout?.effort ?? null;
  const effortValue = el("span", { class: "wk-effort-value", "aria-hidden": "true" });
  const effortSlider = el("input", {
    id: "wk-effort",
    class: "wk-range",
    type: "range",
    min: "1",
    max: "10",
    step: "1"
  });
  const effortClear = el("button", {
    type: "button",
    class: "button button-secondary wk-effort-clear",
    onclick: () => { effort = null; drawEffort(); }
  }, "Clear");
  function drawEffort() {
    effortSlider.value = String(effort ?? 5);
    effortSlider.classList.toggle("is-unset", effort === null);
    effortSlider.setAttribute("aria-valuetext", effort === null ? "Not set" : `${effort} out of 10`);
    effortValue.textContent = effort === null ? "Not set" : `${effort} / 10`;
    effortClear.hidden = effort === null;
    // The filled part of the track is drawn by CSS rules keyed on this value (no inline styles).
    effortSlider.dataset.value = effortSlider.value;
  }
  effortSlider.addEventListener("input", () => {
    effort = Number(effortSlider.value);
    drawEffort();
  });
  // While unset the thumb rests on 5, and tapping 5 changes nothing, so no "input" event
  // fires. A tap on an unset slider still sets the value under the finger.
  effortSlider.addEventListener("pointerup", () => {
    if (effort === null) {
      effort = Number(effortSlider.value);
      drawEffort();
    }
  });
  drawEffort();

  const notes = el("textarea", { id: "wk-notes", class: "form-control", rows: "3", maxlength: "1000" });
  notes.value = workout?.notes || "";

  const error = el("p", { class: "wk-form-error", role: "alert", hidden: true });
  const save = el("button", { type: "submit", class: "button button-primary wk-save" },
    editing ? "Save changes" : "Save workout");

  function showError(message, focusTarget) {
    error.textContent = message;
    error.hidden = false;
    focusTarget?.focus();
  }

  const form = el("form", { class: "wk-log-form", novalidate: true },
    el("fieldset", { class: "wk-fieldset" },
      el("legend", { class: "wk-field-label" }, "Sport"),
      sportTiles
    ),
    field("Title", title, { id: "wk-title" }),
    el("div", { class: "wk-field-row" },
      field("Date", date, { id: "wk-date" }),
      field("Start time", startTime, { id: "wk-time" })
    ),
    el("div", { class: "wk-field" },
      el("span", { class: "wk-field-label", id: "wk-duration-label" }, "Duration"),
      duration
    ),
    measures,
    speedField,
    el("div", { class: "wk-field" },
      el("div", { class: "wk-effort-head" },
        el("label", { class: "wk-field-label", for: "wk-effort" }, "Effort"),
        effortValue,
        effortClear
      ),
      effortSlider,
      el("div", { class: "wk-effort-scale", "aria-hidden": "true" }, el("span", {}, "Easy"), el("span", {}, "All out"))
    ),
    field("Notes", notes, { id: "wk-notes" }),
    error,
    save
  );

  // An error stays only until the next change.
  form.addEventListener("input", () => { error.hidden = true; });
  form.addEventListener("change", () => { error.hidden = true; });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.hidden = true;

    const h = parseWhole(hours, 99);
    const m = parseWhole(minutes, 59);
    const s = parseWhole(secs, 59);
    if (![h, m, s].every(Number.isFinite)) {
      return showError("Enter the duration as hours, minutes (0–59) and seconds (0–59).", hours);
    }
    const durationSeconds = h * 3600 + m * 60 + s;
    if (durationSeconds < 1) return showError("Enter how long the workout took.", hours);
    if (!title.value.trim()) return showError("Enter a title.", title);
    if (!date.value || !startTime.value) return showError("Enter the date and start time.", date);

    const km = sport.distance ? parseDecimal(distance) : null;
    if (Number.isNaN(km)) return showError("Enter the distance in kilometers, like 5.2.", distance);
    if (currentKind() && Number.isNaN(parseSpeed(currentKind(), speed.value))) {
      return showError(currentKind() === "ride" ? "Enter the speed in km/h, like 28.5." : `Enter the speed as minutes:seconds ${SPEED_UNITS[currentKind()]}, like ${SPEED_PLACEHOLDERS[currentKind()]}.`, speed);
    }
    const climb = sport.elevation ? parseDecimal(elevation) : null;
    if (Number.isNaN(climb)) return showError("Enter the elevation gain in meters.", elevation);

    const body = {
      typeKey: sport.typeKey,
      title: title.value.trim(),
      date: date.value,
      startTime: startTime.value.slice(0, 5),
      durationSeconds,
      distanceMeters: km === null ? null : Math.round(km * 1000 * 100) / 100,
      elevationGainMeters: climb,
      effort,
      notes: notes.value
    };

    save.disabled = true;
    try {
      const result = editing
        ? await api.patch(`${apiBase}/manual/${workoutId}`, body)
        : fromPlan
          ? await api.post(`${apiBase}/planned/${planId}/done`, body)
          : await api.post(`${apiBase}/manual`, body);
      navigate(`${base}?date=${result.date}`);
    } catch (caught) {
      save.disabled = false;
      showError(caught.message);
    }
  });

  root.replaceChildren(...[
    fromPlan ? el("p", { class: "card wk-plan-note" }, "Filled in from your plan. Change anything that went differently, then save.") : null,
    form
  ].filter(Boolean));
  return undefined;
}
