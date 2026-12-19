// Home "Reminders": things to remember on a future date. Due and overdue ones
// show here (overdue in red) until ticked; future ones sit under "Upcoming".
// Ticking a repeating reminder moves it to its next date. Dates come from the
// server (your time zone); no notifications yet.
import { el, formatLocalDate } from "../../js/ui.js";
import { icon } from "../../js/icons.js";

const REPEAT_LABELS = { none: "Doesn't repeat", daily: "Every day", weekly: "Every week", monthly: "Every month", yearly: "Every year" };
const SHORT_REPEAT = { daily: "Daily", weekly: "Weekly", monthly: "Monthly", yearly: "Yearly" };

function setChildren(node, ...children) {
  node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
}

function timeLabel(time) {
  const [hour, minute] = time.split(":").map(Number);
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" })
    .format(new Date(Date.UTC(2000, 0, 1, hour, minute)));
}

function dayLabel(date, data) {
  if (date === data.today) return "Today";
  if (date === data.tomorrow) return "Tomorrow";
  return formatLocalDate(date, { weekday: "short", month: "short", day: "numeric" });
}

export function remindersSection({ api }) {
  const state = {
    data: null,
    loadError: null,
    busy: false,
    form: null,        // { mode: "add" } | { mode: "edit", id }
    confirmDelete: false,
    message: null,     // { text, type, undo?: { id, previousDate } }
    openUpcoming: false
  };
  let undoTimer = null;

  const addButton = el("button", {
    type: "button",
    class: "button button-secondary home-reminder-add",
    "aria-expanded": "false",
    onclick: () => {
      state.form = state.form?.mode === "add" ? null : { mode: "add" };
      state.confirmDelete = false;
      draw();
    }
  }, icon("plus"), "Reminder");
  const header = el("div", { class: "home-reminder-header" },
    el("h2", { class: "section-heading" }, "Reminders"),
    addButton
  );
  const status = el("div", { class: "home-reminder-status", role: "status" });
  const body = el("div", { class: "home-reminder-body" });
  const node = el("section", { class: "home-reminders", "aria-label": "Reminders" }, header, status, body);

  function say(text, type = "info", undo = null) {
    clearTimeout(undoTimer);
    state.message = text ? { text, type, undo } : null;
    if (undo) {
      undoTimer = setTimeout(() => {
        if (state.message?.undo) { state.message = { ...state.message, undo: null }; drawStatus(); }
      }, 8000);
    }
    drawStatus();
  }

  function drawStatus() {
    const message = state.message;
    if (!message) { status.replaceChildren(); return; }
    setChildren(status,
      el("p", { class: message.type === "error" ? "view-error" : "home-reminder-message" }, message.text),
      message.undo ? el("button", {
        type: "button",
        class: "button button-secondary",
        disabled: state.busy,
        onclick: () => {
          const { id, previousDate } = message.undo;
          run(() => api.post(`/api/home/reminders/${id}/undo`, { previousDate }), { success: "Undone." });
        }
      }, "Undo") : null
    );
  }

  async function run(action, { success, undo } = {}) {
    if (state.busy) return;
    state.busy = true;
    draw();
    try {
      const result = await action();
      if (result?.due) state.data = result;
      if (success) say(typeof success === "function" ? success(result) : success, "info", typeof undo === "function" ? undo(result) : null);
    } catch (error) {
      say(error.message, "error");
      if (error.status === 404) await load();
    } finally {
      state.busy = false;
      draw();
    }
  }

  async function load() {
    try {
      state.data = await api.get("/api/home/reminders");
      state.loadError = null;
    } catch (error) {
      state.loadError = error;
    }
  }

  function find(id) {
    return [...state.data.due, ...state.data.upcoming].find((reminder) => reminder.id === id);
  }

  function meta(reminder, { showDay }) {
    const bits = [];
    if (reminder.overdueDays > 0) bits.push(reminder.overdueDays === 1 ? "Yesterday" : `${reminder.overdueDays} days ago`);
    else if (showDay) bits.push(dayLabel(reminder.remindOn, state.data));
    if (reminder.remindTime) bits.push(timeLabel(reminder.remindTime));
    if (reminder.repeat !== "none") bits.push(SHORT_REPEAT[reminder.repeat]);
    return bits.join(" · ");
  }

  function editButton(reminder) {
    return el("button", {
      type: "button",
      class: "home-reminder-edit",
      "aria-label": `Edit reminder: ${reminder.title}`,
      onclick: () => { state.form = { mode: "edit", id: reminder.id }; state.confirmDelete = false; draw(); }
    }, icon("edit"));
  }

  function dueRow(reminder) {
    const overdue = reminder.overdueDays > 0;
    const box = el("input", { type: "checkbox", "aria-describedby": `home-reminder-meta-${reminder.id}` });
    box.addEventListener("change", () => {
      run(() => api.post(`/api/home/reminders/${reminder.id}/done`), {
        success: (result) => result.nextDate
          ? `Done. Next: ${dayLabel(result.nextDate, result)}.`
          : `Done: ${reminder.title}.`,
        undo: (result) => ({ id: reminder.id, previousDate: result.previousDate })
      });
    });
    const metaText = meta(reminder, { showDay: false });
    return el("li", { class: `home-reminder-row${overdue ? " is-overdue" : ""}` },
      el("label", { class: "home-reminder-label" },
        box,
        el("span", { class: "home-reminder-copy" },
          el("span", { class: "home-reminder-title" }, reminder.title),
          metaText ? el("span", { class: "home-reminder-meta", id: `home-reminder-meta-${reminder.id}` }, metaText) : null
        )
      ),
      editButton(reminder)
    );
  }

  function upcomingRow(reminder) {
    return el("li", { class: "home-reminder-row" },
      el("div", { class: "home-reminder-copy home-reminder-upcoming-copy" },
        el("span", { class: "home-reminder-day" }, dayLabel(reminder.remindOn, state.data)),
        el("span", { class: "home-reminder-title" }, reminder.title),
        (() => {
          const text = meta(reminder, { showDay: false });
          return text ? el("span", { class: "home-reminder-meta" }, text) : null;
        })()
      ),
      editButton(reminder)
    );
  }

  function form() {
    const editing = state.form.mode === "edit" ? find(state.form.id) : null;
    if (state.form.mode === "edit" && !editing) { state.form = null; return null; }
    const title = el("input", { class: "form-control", name: "title", maxlength: "200", value: editing?.title || "", autocomplete: "off", required: true });
    const date = el("input", { class: "form-control", type: "date", name: "date", min: state.data.today, value: editing?.remindOn || state.data.tomorrow, required: true });
    const time = el("input", { class: "form-control", type: "time", name: "time", value: editing?.remindTime || "" });
    const repeat = el("select", { class: "form-control", name: "repeat" },
      Object.entries(REPEAT_LABELS).map(([value, label]) => el("option", { value, selected: (editing?.repeat || "none") === value }, label)));
    queueMicrotask(() => { if (!editing) title.focus(); });

    const submit = (event) => {
      event.preventDefault();
      const values = { title: title.value, remindOn: date.value, remindTime: time.value || null, repeat: repeat.value };
      if (!values.title.trim()) { title.focus(); return; }
      run(async () => {
        const result = editing
          ? await api.patch(`/api/home/reminders/${editing.id}`, values)
          : await api.post("/api/home/reminders", values);
        state.form = null;
        return result;
      }, {
        success: () => {
          const when = dayLabel(values.remindOn, state.data);
          return `${editing ? "Saved" : "Added"}: ${values.title.trim()} (${["Today", "Tomorrow"].includes(when) ? when.toLowerCase() : when}).`;
        }
      });
    };

    return el("form", { class: "card home-reminder-form", "aria-label": editing ? "Edit reminder" : "New reminder", onsubmit: submit },
      el("label", { class: "home-reminder-field" }, el("span", {}, "Remind me to"), title),
      el("div", { class: "home-reminder-when" },
        el("label", { class: "home-reminder-field" }, el("span", {}, "Date"), date),
        el("label", { class: "home-reminder-field" }, el("span", {}, "Time (optional)"), time)
      ),
      el("label", { class: "home-reminder-field" }, el("span", {}, "Repeat"), repeat),
      state.confirmDelete && editing
        ? el("div", { class: "home-reminder-confirm", role: "group", "aria-label": "Delete reminder" },
          el("p", {}, `Delete “${editing.title}”?`),
          el("div", { class: "form-actions" },
            el("button", {
              type: "button",
              class: "button button-danger",
              disabled: state.busy,
              onclick: () => run(async () => {
                const result = await api.delete(`/api/home/reminders/${editing.id}`);
                state.form = null;
                state.confirmDelete = false;
                return result;
              }, { success: `Deleted: ${editing.title}.` })
            }, "Delete"),
            el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirmDelete = false; draw(); } }, "Keep it")
          ))
        : el("div", { class: "form-actions" },
          el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, editing ? "Save" : "Add reminder"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.form = null; draw(); } }, "Cancel"),
          editing ? el("button", {
            type: "button",
            class: "button button-danger home-reminder-delete",
            onclick: () => { state.confirmDelete = true; draw(); }
          }, icon("trash"), "Delete") : null
        )
    );
  }

  function draw() {
    addButton.setAttribute("aria-expanded", state.form?.mode === "add" ? "true" : "false");
    addButton.disabled = !state.data;
    drawStatus();
    if (state.loadError) {
      setChildren(body, el("p", { class: "view-error", role: "alert" }, `Could not load reminders: ${state.loadError.message}`));
      return;
    }
    if (!state.data) {
      setChildren(body, el("p", { class: "muted" }, "Loading reminders…"));
      return;
    }
    const { due, upcoming } = state.data;
    const details = upcoming.length
      ? el("details", { class: "home-reminder-upcoming", open: state.openUpcoming },
        el("summary", {}, `Upcoming (${upcoming.length})`),
        el("ul", { class: "card home-reminder-list" }, upcoming.map(upcomingRow)))
      : null;
    details?.addEventListener("toggle", () => { state.openUpcoming = details.open; });
    setChildren(body,
      state.form ? form() : null,
      due.length
        ? el("ul", { class: "card home-reminder-list" }, due.map(dueRow))
        : el("p", { class: "muted home-reminder-empty" }, upcoming.length ? "Nothing to remember today." : "No reminders yet. Add one for a future day."),
      details
    );
  }

  draw();
  return {
    node,
    async load() { await load(); draw(); },
    dispose() { clearTimeout(undoTimer); }
  };
}
