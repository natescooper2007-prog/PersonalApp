import { el, emptyState, formatLocalDate } from "../../js/ui.js";
import { remindersSection } from "./reminders.js";

function checklistItem({ id, title, checked, onToggle, onDelete, onMove, canMoveUp, canMoveDown }) {
  return el("li", { class: "checklist-row" },
    el("label", { class: "checklist-label" },
      el("input", {
        type: "checkbox",
        checked,
        onchange: (event) => onToggle(event.target.checked)
      }),
      el("span", {}, title)
    ),
    el("span", { class: "row-actions" },
      onMove
        ? el("button", {
            type: "button",
            class: "icon-button",
            disabled: !canMoveUp,
            "aria-label": `Move ${title} up`,
            onclick: () => onMove(-1)
          }, "↑")
        : null,
      onMove
        ? el("button", {
            type: "button",
            class: "icon-button",
            disabled: !canMoveDown,
            "aria-label": `Move ${title} down`,
            onclick: () => onMove(1)
          }, "↓")
        : null,
      onDelete
        ? el("button", {
            type: "button",
            class: "icon-button danger",
            "aria-label": `Remove ${title}`,
            onclick: onDelete
          }, "×")
        : null
    )
  );
}

function addForm({ placeholder, submitLabel, onSubmit }) {
  const input = el("input", { type: "text", maxlength: "120", placeholder, "aria-label": placeholder });
  const form = el("form", { class: "add-form" },
    input,
    el("button", { type: "submit", class: "button-primary" }, submitLabel)
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = input.value.trim();
    if (!title) return;
    input.disabled = true;
    try {
      await onSubmit(title);
      input.value = "";
    } finally {
      input.disabled = false;
      input.focus();
    }
  });
  return form;
}

function deadlineDateTime(value) {
  const [date, time] = value.split("T");
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const dateLabel = formatLocalDate(date, { month: "short", day: "numeric" });
  const timeLabel = new Intl.DateTimeFormat(undefined, {
    hour: "numeric", minute: "2-digit", timeZone: "UTC"
  }).format(new Date(Date.UTC(year, month - 1, day, hour, minute)));
  return `${dateLabel}, ${timeLabel}`;
}

export async function render(root, { session, api }) {
  let data;
  const reminders = remindersSection({ api });
  const remindersLoaded = reminders.load();
  try {
    data = await api.get("/api/home");
  } catch (error) {
    root.append(el("p", { class: "view-error" }, error.message));
    return;
  }

  const listCard = el("div", { class: "card checklist-card" });
  const todoCard = el("div", { class: "card checklist-card" });
  const schoolCard = el("div", { class: "card school-deadlines" });

  async function renderSchoolDeadlines() {
    schoolCard.replaceChildren();
    try {
      const { deadlines } = await api.get("/api/school/home-upcoming");
      if (deadlines.length === 0) {
        schoolCard.append(el("p", { class: "muted" }, "No school deadlines due in the next 2 weeks."));
        return;
      }
      schoolCard.append(el("ul", { class: "checklist" },
        deadlines.map((deadline) =>
          el("li", {
            class: `checklist-row home-deadline${deadline.urgent ? " is-urgent" : ""}${deadline.status === "done" ? " is-done" : ""}`
          },
            el("label", { class: "checklist-label" },
              el("input", {
                type: "checkbox",
                checked: deadline.status === "done",
                "aria-label": `Mark ${deadline.title} ${deadline.status === "done" ? "not done" : "done"}`,
                onchange: async (event) => {
                  try {
                    await api.patch(`/api/school/deadlines/${deadline.id}`, {
                      status: event.target.checked ? "done" : "approved"
                    });
                    await renderSchoolDeadlines();
                  } catch (error) {
                    schoolCard.append(el("p", { class: "view-error", role: "alert" }, error.message));
                  }
                }
              }),
              el("span", { class: "home-deadline-title" },
                el("strong", {}, deadline.courseLabel),
                el("span", {}, deadline.title),
                el("span", { class: "home-deadline-meta" },
                  `${deadline.customType || deadline.type} · ${deadlineDateTime(deadline.dueLocal)}`
                )
              )
            )
          )
        )
      ));
    } catch (error) {
      schoolCard.append(el("p", { class: "view-error", role: "alert" },
        `Could not load school deadlines: ${error.message}`
      ));
    }
  }

  async function moveDaily(item, direction) {
    const index = data.dailyItems.findIndex((entry) => entry.id === item.id);
    const target = data.dailyItems[index + direction];
    if (!target) return;
    await Promise.all([
      api.patch(`/api/home/daily-items/${item.id}`, { position: target.position }),
      api.patch(`/api/home/daily-items/${target.id}`, { position: item.position })
    ]);
    [data.dailyItems[index], data.dailyItems[index + direction]] =
      [data.dailyItems[index + direction], data.dailyItems[index]];
    renderLists();
  }

  async function renderLists() {
    listCard.replaceChildren();
    if (data.dailyItems.length === 0) {
      listCard.append(emptyState({ iconName: "check", title: "Nothing daily yet", text: "" }));
    } else {
      listCard.append(el("ul", { class: "checklist" },
        data.dailyItems.map((item, index) => checklistItem({
          ...item,
          onToggle: async (checked) => {
            await api.put(`/api/home/daily-items/${item.id}/check`, { checked });
            item.checked = checked;
          },
          onDelete: async () => {
            await api.delete(`/api/home/daily-items/${item.id}`);
            data.dailyItems = data.dailyItems.filter((entry) => entry.id !== item.id);
            renderLists();
          },
          onMove: (direction) => moveDaily(item, direction),
          canMoveUp: index > 0,
          canMoveDown: index < data.dailyItems.length - 1
        }))
      ));
    }

    todoCard.replaceChildren(
      el("ul", { class: "checklist" },
        data.todos.map((todo) => checklistItem({
          ...todo,
          onToggle: async () => {
            await api.patch(`/api/home/todos/${todo.id}`, { completed: true });
            data.todos = data.todos.filter((entry) => entry.id !== todo.id);
            renderLists();
          },
          onDelete: async () => {
            await api.delete(`/api/home/todos/${todo.id}`);
            data.todos = data.todos.filter((entry) => entry.id !== todo.id);
            renderLists();
          }
        }))
      ),
      addForm({
        placeholder: "Add something to get done",
        submitLabel: "Add",
        onSubmit: async (title) => {
          const todo = await api.post("/api/home/todos", { list: "get_done", title });
          data.todos.push(todo);
          renderLists();
        }
      })
    );
  }

  renderLists();
  await Promise.all([renderSchoolDeadlines(), remindersLoaded]);
  root.append(
    el("p", { class: "section-heading" }, formatLocalDate(session.today.date)),
    el("h2", { class: "section-heading" }, "Every day"),
    listCard,
    addForm({
      placeholder: "Add a daily item",
      submitLabel: "Add",
      onSubmit: async (title) => {
        const item = await api.post("/api/home/daily-items", { title });
        data.dailyItems.push(item);
        renderLists();
      }
    }),
    reminders.node,
    el("h2", { class: "section-heading" }, "Things I want to get done"),
    todoCard,
    el("h2", { class: "section-heading" }, "School"),
    el("p", { class: "muted home-school-caption" }, "Next 2 weeks"),
    schoolCard
  );
  return () => reminders.dispose();
}
