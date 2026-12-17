import { el, emptyState, formatLocalDate } from "../../js/ui.js";

const TYPES = [
  ["midterm", "Midterm"],
  ["lab", "Lab"],
  ["assignment", "Assignment"],
  ["other", "Other"]
];

function dayOf(localDateTime) {
  return localDateTime.slice(0, 10);
}

function weekStart(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return new Date(Date.UTC(year, month - 1, day - ((date.getUTCDay() + 6) % 7)))
    .toISOString().slice(0, 10);
}

function plusDays(dateString, days) {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function displayDateTime(value) {
  const [date, time] = value.split("T");
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const dateLabel = formatLocalDate(date, { weekday: "short", month: "short", day: "numeric" });
  const timeLabel = new Intl.DateTimeFormat(undefined, {
    hour: "numeric", minute: "2-digit", timeZone: "UTC"
  }).format(new Date(Date.UTC(year, month - 1, day, hour, minute)));
  return `${dateLabel} · ${timeLabel}`;
}

function courseClass(id) {
  return `course-color-${Number(id || 0) % 8}`;
}

function deadlineForm({ courses, deadline, isNew, onSave, onCancel }) {
  const course = el("select", { name: "courseId", required: true },
    el("option", { value: "" }, "Choose a course"),
    courses.map((item) => el("option", { value: item.id }, item.nickname
      ? `${item.nickname} — ${item.canonicalName}`
      : item.canonicalName))
  );
  const type = el("select", { name: "type", required: true },
    TYPES.map(([value, label]) => el("option", {
      value,
      selected: (deadline?.type || "assignment") === value
    }, label))
  );
  const customType = el("input", {
    name: "customType",
    type: "text",
    maxlength: "80",
    placeholder: "What is it?",
    value: deadline?.customType || "",
    hidden: (deadline?.type || "assignment") !== "other"
  });
  type.addEventListener("change", () => { customType.hidden = type.value !== "other"; });
  const form = el("form", { class: "card deadline-form" },
    el("label", {}, "Class", course),
    el("label", {}, "Type", type),
    customType,
    el("label", {}, "Title", el("input", {
      name: "title", type: "text", required: true, maxlength: "200",
      value: deadline?.title || "", placeholder: "Assignment title"
    })),
    el("label", {}, "Due date and time", el("input", {
      name: "dueLocal", type: "datetime-local", required: true,
      value: deadline?.dueLocal || ""
    })),
    el("label", {}, "Weight (%)", el("input", {
      name: "weight", type: "number", min: "0", max: "100", step: "0.01",
      value: deadline?.weight ?? "", placeholder: "Optional"
    })),
    el("label", {}, "Notes", el("textarea", {
      name: "notes", rows: "3", maxlength: "4000", placeholder: "Optional notes"
    }, deadline?.notes || "")),
    el("div", { class: "form-actions" },
      el("button", { type: "submit", class: "button-primary" }, isNew ? "Add deadline" : "Save changes"),
      el("button", { type: "button", class: "button-secondary", onclick: onCancel }, "Cancel")
    )
  );
  course.value = deadline?.courseId || "";
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    body.weight = body.weight || null;
    await onSave(body);
  });
  return form;
}

function groupLabel(dueDate, today) {
  const currentWeek = weekStart(today);
  const nextWeek = plusDays(currentWeek, 7);
  const dueWeek = weekStart(dueDate);
  if (dueWeek === currentWeek) return "This week";
  if (dueWeek === nextWeek) return "Next week";
  return "Later";
}

export async function render(root, { api }) {
  let courses = [];
  let activeCourse = "";
  let mode = "upcoming";
  let editing = null;
  let deadlineDraft = null;
  let errorMessage = "";

  async function loadCourses() {
    const result = await api.get("/api/school/courses?all=true");
    courses = result.courses;
  }

  async function loadDeadlines() {
    if (mode === "pending") return (await api.get("/api/school/pending")).deadlines;
    if (mode === "schedule") return (await api.get("/api/school/schedule")).events;
    const query = new URLSearchParams({
      ...(activeCourse ? { courseId: activeCourse } : {}),
      ...(mode === "history" ? { history: "true" } : {})
    });
    return (await api.get(`/api/school/deadlines?${query}`)).deadlines;
  }

  async function redraw() {
    root.replaceChildren();
    try {
      await loadCourses();
      const data = await loadDeadlines();
      renderPage(data);
    } catch (error) {
      root.append(el("p", { class: "view-error", role: "alert" }, error.message));
    }
  }

  function renderPage(deadlines) {
    const nav = el("div", { class: "school-tabs", role: "tablist", "aria-label": "School views" },
      [["upcoming", "Upcoming"], ["history", "History"], ["pending", "Pending"], ["schedule", "Schedule"]]
        .map(([value, label]) => el("button", {
          type: "button",
          role: "tab",
          class: `school-tab${mode === value ? " active" : ""}`,
          "aria-selected": mode === value ? "true" : "false",
          onclick: () => { mode = value; editing = null; deadlineDraft = null; redraw(); }
        }, label))
    );
    const content = el("div", { class: "school-content" });

    if (mode === "upcoming") {
      const controls = el("div", { class: "school-controls" });
      const filter = el("select", { "aria-label": "Filter by course" },
        el("option", { value: "" }, "All courses"),
        courses.map((course) => el("option", { value: course.id },
          course.nickname ? `${course.nickname} — ${course.canonicalName}` : course.canonicalName))
      );
      filter.value = activeCourse;
      filter.addEventListener("change", () => { activeCourse = filter.value; redraw(); });
      controls.append(
        filter,
        el("button", {
          type: "button",
          class: "button-primary",
          onclick: () => {
            editing = editing === "new" ? null : "new";
            deadlineDraft = null;
            renderPage(deadlines);
          }
        }, editing === "new" ? "Close form" : "Add deadline")
      );
      content.append(controls);
      if (editing) {
        const formCourses = courses.filter((course) =>
          course.active || (editing !== "new" && String(course.id) === String(editing.courseId))
        );
        content.append(deadlineForm({
          deadline: editing === "new"
            ? deadlineDraft
            : { ...editing, ...deadlineDraft },
          isNew: editing === "new",
          courses: formCourses,
          onCancel: () => { editing = null; deadlineDraft = null; renderPage(deadlines); },
          onSave: async (body) => {
            deadlineDraft = body;
            try {
              if (editing === "new") await api.post("/api/school/deadlines", body);
              else await api.patch(`/api/school/deadlines/${editing.id}`, body);
              editing = null;
              deadlineDraft = null;
              await redraw();
            } catch (error) {
              errorMessage = error.message;
              renderPage(deadlines);
            }
          }
        }));
      }
    }

    if (mode === "pending") {
      content.append(emptyState({
        iconName: "school",
        title: "No deadlines to review",
        text: "Deadlines found in email will appear here for approval in a later step."
      }));
    } else if (mode === "schedule") {
      content.append(emptyState({
        iconName: "school",
        title: "Calendar schedule coming later",
        text: "Google Calendar events for today and this week will appear here after calendar connection is added."
      }));
    } else if (deadlines.length === 0) {
      content.append(emptyState({
        iconName: "school",
        title: mode === "history" ? "No past deadlines" : "No upcoming deadlines",
        text: mode === "history"
          ? "Past deadlines stay here after they disappear from Home."
          : "Add a deadline or choose a course to get started."
      }));
    } else if (mode === "history") {
      content.append(renderDeadlineGroup("Past deadlines", deadlines));
    } else {
      const groups = new Map([["This week", []], ["Next week", []], ["Later", []]]);
      for (const deadline of deadlines) groups.get(groupLabel(dayOf(deadline.dueLocal), deadline.today || currentToday))?.push(deadline);
      for (const [label, items] of groups) {
        if (items.length) content.append(renderDeadlineGroup(label, items));
      }
    }

    root.append(
      el("p", { class: "section-heading" }, "Manual entry is available now; feed, email, syllabus and calendar sources are coming in later steps."),
      nav,
      errorMessage ? el("p", { class: "view-error", role: "alert" }, errorMessage) : null,
      content
    );
  }

  function renderDeadlineGroup(title, deadlines) {
    return el("section", { class: "deadline-group" },
      el("h2", { class: "section-heading" }, title),
      el("ul", { class: "deadline-list" },
        deadlines.map((deadline) => {
          const item = el("li", { class: `deadline-card ${courseClass(deadline.courseId)}${deadline.status === "done" ? " is-done" : ""}` },
            el("div", { class: "deadline-main" },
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
                      await redraw();
                    } catch (error) {
                      errorMessage = error.message;
                      renderPage(deadlines);
                    }
                  }
                }),
                el("span", { class: "deadline-title" }, deadline.title)
              ),
              el("span", { class: "course-badge" }, deadline.courseLabel),
              el("span", { class: "deadline-due" }, displayDateTime(deadline.dueLocal))
            ),
            el("details", { class: "deadline-details" },
              el("summary", {}, "Details"),
              el("p", {}, `${deadline.courseLabel} · ${deadline.customType || deadline.type}`),
              deadline.weight != null ? el("p", {}, `Weight: ${deadline.weight}%`) : null,
              deadline.notes ? el("p", {}, deadline.notes) : null,
              el("p", { class: "muted" }, `Source: ${deadline.source}${deadline.userEdited ? " · Edited by you" : ""}`),
              deadline.source === "manual"
                ? el("div", { class: "form-actions" },
                    el("button", {
                      type: "button",
                      class: "button-secondary",
                      onclick: () => {
                        editing = deadline;
                        deadlineDraft = null;
                        mode = "upcoming";
                        renderPage([deadline]);
                      }
                    }, "Edit"),
                    el("button", {
                      type: "button",
                      class: "button-secondary danger-text",
                      onclick: async () => {
                        try {
                          await api.delete(`/api/school/deadlines/${deadline.id}`);
                          await redraw();
                        } catch (error) {
                          errorMessage = error.message;
                          renderPage(deadlines);
                        }
                      }
                    }, "Delete")
                  )
                : null
            )
          );
          return item;
        })
      )
    );
  }

  let currentToday;
  try {
    const session = await api.get("/api/session");
    currentToday = session.today.date;
  } catch (error) {
    root.append(el("p", { class: "view-error", role: "alert" }, error.message));
    return;
  }
  await redraw();
}
