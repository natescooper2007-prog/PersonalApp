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

function calendarEventGroup(title, events, timeZone, showDate) {
  return el("section", { class: "card calendar-event-group" },
    el("h2", { class: "section-heading" }, title),
    events.length
      ? el("ul", { class: "calendar-event-list" },
          events.map((event) => {
            const start = event.allDay
              ? "All day"
              : new Intl.DateTimeFormat(undefined, {
                  timeZone, hour: "numeric", minute: "2-digit"
                }).format(new Date(event.startAt));
            const end = !event.allDay && event.endAt
              ? new Intl.DateTimeFormat(undefined, {
                  timeZone, hour: "numeric", minute: "2-digit"
                }).format(new Date(event.endAt))
              : "";
            const timeLabel = end ? `${start}–${end}` : start;
            return el("li", { class: "calendar-event" },
              el("time", { class: "calendar-event-time" },
                showDate
                  ? `${formatLocalDate(event.startDate, { weekday: "short", month: "short", day: "numeric" })} · ${timeLabel}`
                  : timeLabel
              ),
              el("div", { class: "calendar-event-copy" },
                el("strong", {}, event.summary),
                event.location ? el("span", { class: "muted" }, event.location) : null
              )
            );
          })
        )
      : el("p", { class: "muted calendar-empty" }, "No events.")
  );
}

function courseClass(id) {
  return `course-color-${Number(id || 0) % 8}`;
}

function deadlineForm({ courses, deadline, isNew, onSave, onCancel }) {
  const course = el("select", { class: "form-control", name: "courseId", required: true },
    el("option", { value: "" }, "Choose a course"),
    courses.map((item) => el("option", { value: item.id }, item.nickname
      ? `${item.nickname} — ${item.canonicalName}`
      : item.canonicalName))
  );
  const type = el("select", { class: "form-control", name: "type", required: true },
    TYPES.map(([value, label]) => el("option", {
      value,
      selected: (deadline?.type || "assignment") === value
    }, label))
  );
  const customType = el("input", {
    name: "customType",
    class: "form-control",
    type: "text",
    maxlength: "80",
    placeholder: "What is it?",
    value: deadline?.customType || ""
  });
  const customTypeField = el("label", {
    hidden: (deadline?.type || "assignment") !== "other"
  }, "Other type", customType);
  type.addEventListener("change", () => { customTypeField.hidden = type.value !== "other"; });
  const form = el("form", { class: "card deadline-form" },
    el("label", {}, "Class", course),
    el("label", {}, "Type", type),
    customTypeField,
    el("label", {}, "Title", el("input", {
      class: "form-control", name: "title", type: "text", required: true, maxlength: "200",
      value: deadline?.title || "", placeholder: "Assignment title"
    })),
    el("label", {}, "Due date and time", el("input", {
      class: "form-control", name: "dueLocal", type: "datetime-local", required: true,
      value: deadline?.dueLocal || ""
    })),
    el("label", {}, "Weight (%)", el("input", {
      class: "form-control", name: "weight", type: "number", min: "0", max: "100", step: "0.01",
      value: deadline?.weight ?? "", placeholder: "Optional"
    })),
    el("label", {}, "Notes", el("textarea", {
      class: "form-control", name: "notes", rows: "3", maxlength: "4000", placeholder: "Optional notes"
    }, deadline?.notes || "")),
    el("div", { class: "form-actions" },
      el("button", { type: "submit", class: "button button-primary" }, isNew ? "Save deadline" : "Save changes"),
      el("button", { type: "button", class: "button button-secondary", onclick: onCancel }, "Cancel")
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

export async function render(root, { api, session, has = () => true }) {
  // Parts of School that are off for this person (Admin or Settings → Sections) aren't shown.
  const tabs = [["upcoming", "Upcoming"], ["history", "History"],
    ...(has("school.email") ? [["pending", "Pending"]] : []),
    ...(has("school.calendar") ? [["schedule", "Schedule"]] : [])];
  let courses = [];
  let activeCourse = "";
  let mode = "upcoming";
  let editing = null;
  let deadlineDraft = null;
  let errorMessage = "";
  let successMessage = "";
  let noteDismissed = false;
  let syllabusOpen = false;
  let syllabusUpload = null;
  let syllabusDrafts = [];
  let syllabusDraftsLoaded = false;
  let syllabusDraftsLoading = false;
  let syllabusPanelError = "";
  let syllabusBusy = false;
  let selectedPdf = null;
  let duplicateWarnings = [];
  let duplicateActions = {};
  let nextOccurrenceId = 0;
  let currentDeadlines = [];
  let scheduleData = null;
  let calendarWarning = "";
  let pendingMessages = [];
  let pendingDrafts = new Map();
  let pendingBusyId = "";
  let pendingError = "";

  async function loadCourses() {
    const result = await api.get("/api/school/calendar/classes");
    courses = result.courses;
    calendarWarning = result.calendarWarning || "";
  }

  async function loadDeadlines() {
    if (mode === "pending") {
      const result = await api.get("/api/school/pending");
      pendingMessages = result.messages;
      for (const message of pendingMessages) {
        if (!pendingDrafts.has(message.id)) {
          pendingDrafts.set(message.id, message.candidates.map((candidate) => ({ ...candidate })));
        }
      }
      return [];
    }
    scheduleData = null;
    if (mode === "schedule") {
      scheduleData = await api.get("/api/school/schedule");
      return [];
    }
    const query = new URLSearchParams({
      ...(activeCourse ? { courseId: activeCourse } : {}),
      ...(mode === "history" ? { history: "true" } : {})
    });
    return (await api.get(`/api/school/deadlines?${query}`)).deadlines;
  }

  async function loadSyllabusDrafts() {
    if (syllabusDraftsLoaded || syllabusDraftsLoading) return;
    syllabusDraftsLoading = true;
    syllabusPanelError = "";
    try {
      syllabusDrafts = (await api.get("/api/school/syllabus-uploads")).uploads;
      syllabusDraftsLoaded = true;
    } catch (error) {
      syllabusPanelError = error.message;
    } finally {
      syllabusDraftsLoading = false;
    }
  }

  async function openSyllabusDraft(id) {
    syllabusBusy = true;
    syllabusPanelError = "";
    renderPage(currentDeadlines);
    try {
      const result = await api.get(`/api/school/syllabus-uploads/${id}`);
      result.upload.candidates = result.upload.candidates.map((candidate) => ({
        ...candidate,
        occurrences: []
      }));
      syllabusUpload = result;
      duplicateWarnings = [];
      duplicateActions = {};
      syllabusDrafts = syllabusDrafts.filter((draft) => draft.id !== id);
    } catch (error) {
      syllabusPanelError = error.message;
    } finally {
      syllabusBusy = false;
      renderPage(currentDeadlines);
    }
  }

  async function uploadSyllabus(file) {
    syllabusBusy = true;
    syllabusPanelError = "";
    renderPage(currentDeadlines);
    try {
      const result = await api.uploadPdf("/api/school/syllabus-uploads", file);
      result.upload.candidates = result.upload.candidates.map((candidate) => ({
        ...candidate,
        occurrences: []
      }));
      syllabusUpload = result;
      duplicateWarnings = [];
      duplicateActions = {};
      syllabusDraftsLoaded = false;
      selectedPdf = null;
    } catch (error) {
      syllabusPanelError = error.message;
    } finally {
      syllabusBusy = false;
      renderPage(currentDeadlines);
    }
  }

  function reviewItemBody(candidate, courseSelect, courseNameInput, dueInput, yearConfirm, timeConfirm) {
    return {
      id: candidate.id,
      include: candidate.include,
      courseId: courseSelect.value === "__new__" ? "" : courseSelect.value,
      courseName: courseSelect.value === "__new__"
        ? courseNameInput.value.trim()
        : candidate.courseName,
      createCourse: courseSelect.value === "__new__",
      title: candidate.title,
      type: candidate.type,
      customType: candidate.customType || "",
      dueLocal: candidate.recurring ? "" : dueInput.value,
      yearConfirmed: yearConfirm?.checked === true,
      timeConfirmed: timeConfirm?.checked === true,
      weight: candidate.weight,
      notes: candidate.notes || "",
      occurrences: candidate.occurrences.map((occurrence) => ({ ...occurrence }))
    };
  }

  async function saveSyllabusReview(items) {
    syllabusBusy = true;
    syllabusPanelError = "";
    renderPage(currentDeadlines);
    let renderAfterSave = false;
    try {
      const result = await api.post(
        `/api/school/syllabus-uploads/${syllabusUpload.upload.id}/save`,
        { items, duplicateActions },
        { timeoutMs: 30000 }
      );
      syllabusUpload = null;
      duplicateWarnings = [];
      duplicateActions = {};
      syllabusDraftsLoaded = false;
      syllabusOpen = false;
      successMessage = result.alreadySaved
        ? "This syllabus review was already saved."
        : `Saved ${result.count} syllabus deadline${result.count === 1 ? "" : "s"}.`;
      await redraw();
    } catch (error) {
      if (error.status === 409 && Array.isArray(error.data?.warnings)) {
        duplicateWarnings = error.data.warnings;
        for (const warning of duplicateWarnings) {
          duplicateActions[warning.key] ||= "merge";
        }
      } else {
        syllabusPanelError = error.name === "TimeoutError" || error.name === "AbortError"
          ? "Saving syllabus deadlines timed out after 30 seconds. Please try again."
          : error.message;
      }
      renderAfterSave = true;
    } finally {
      syllabusBusy = false;
      if (renderAfterSave) renderPage(currentDeadlines);
    }
  }

  async function redraw() {
    root.replaceChildren();
    try {
      await loadCourses();
      const data = await loadDeadlines();
      currentDeadlines = data;
      renderPage(data);
    } catch (error) {
      root.append(el("p", { class: "view-error", role: "alert" }, error.message));
    }
  }

  function renderPage(deadlines) {
    root.replaceChildren();
    const nav = el("div", { class: `school-tabs segmented-control school-cols-${tabs.length}`, role: "tablist", "aria-label": "School views" },
      tabs
        .map(([value, label]) => el("button", {
          type: "button",
          role: "tab",
          class: `school-tab segmented-tab${mode === value ? " active" : ""}`,
          "aria-selected": mode === value ? "true" : "false",
          onclick: () => { mode = value; editing = null; deadlineDraft = null; redraw(); }
        }, label))
    );
    const content = el("div", { class: "school-content" });

    if (mode === "upcoming") {
      const controls = el("div", { class: "school-controls" });
      const filter = el("select", { class: "form-control course-filter", "aria-label": "Filter by course" },
        el("option", { value: "" }, "All courses"),
        courses.filter((course) => course.active).map((course) => el("option", { value: course.id },
          course.nickname ? `${course.nickname} — ${course.canonicalName}` : course.canonicalName))
      );
      filter.value = activeCourse;
      filter.addEventListener("change", () => { activeCourse = filter.value; redraw(); });
      controls.append(
        filter,
        el("button", {
          type: "button",
          class: "button button-primary school-add-button",
          onclick: () => {
            editing = editing === "new" ? null : "new";
            deadlineDraft = null;
            renderPage(deadlines);
          }
        }, editing === "new" ? "Close" : "+ Add")
      );
      content.append(controls);
      if (has("school.syllabus")) content.append(el("button", {
        type: "button",
        class: "button button-secondary syllabus-toggle",
        "aria-expanded": syllabusOpen ? "true" : "false",
        onclick: async () => {
          syllabusOpen = !syllabusOpen;
          renderPage(deadlines);
          if (syllabusOpen) {
            await loadSyllabusDrafts();
            renderPage(currentDeadlines);
          }
        }
      }, syllabusOpen ? "Close syllabus import" : "Upload syllabus PDF"));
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
      if (syllabusOpen) content.append(renderSyllabusPanel());
    }

    if (mode === "pending") {
      if (pendingMessages.length) {
        content.append(el("div", { class: "email-review-list" }, pendingMessages.map(renderPendingEmail)));
      } else {
        content.append(emptyState({
          iconName: "school",
          title: "No deadlines to review",
          text: "Deadlines found in labeled emails will appear here for approval."
        }));
      }
    } else if (mode === "schedule") {
      const schedule = scheduleData || { configured: false, connected: false };
      const calendarPanel = el("section", { class: "calendar-schedule" });
      if (!schedule.configured) {
        calendarPanel.append(el("p", { class: "view-error", role: "alert" },
          "Google Calendar is not configured. Add the Google OAuth environment variables to connect it."
        ));
      } else if (!schedule.connected) {
        calendarPanel.append(
          emptyState({
            iconName: "school",
            title: "Connect Google Calendar",
            text: "School can read your events and use class codes to fill the course list. It cannot change your calendar."
          }),
          el("button", {
            type: "button",
            class: "button button-primary",
            onclick: () => { location.assign("/api/school/google/connect"); }
          }, "Connect Google Calendar")
        );
      } else {
        calendarPanel.append(
          calendarEventGroup("Today", schedule.todayEvents || [], schedule.timeZone || session.user.timeZone, false),
          calendarEventGroup(
            `Rest of this week · ${formatLocalDate(schedule.weekStart, { month: "short", day: "numeric" })}–${formatLocalDate(schedule.weekEnd, { month: "short", day: "numeric" })}`,
            schedule.weekEvents || [],
            schedule.timeZone || session.user.timeZone,
            true
          ),
          el("button", {
            type: "button",
            class: "button button-secondary calendar-disconnect",
            onclick: async () => {
              try {
                await api.delete("/api/school/google");
                await redraw();
              } catch (error) {
                errorMessage = error.message;
                renderPage(currentDeadlines);
              }
            }
          }, "Disconnect Google Calendar")
        );
      }
      content.append(calendarPanel);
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
      for (const deadline of deadlines) groups.get(groupLabel(dayOf(deadline.dueLocal), currentToday))?.push(deadline);
      for (const [label, items] of groups) {
        if (items.length) content.append(renderDeadlineGroup(label, items));
      }
    }

    const note = !noteDismissed && el("aside", { class: "school-note", "aria-label": "School integrations" },
      el("span", {}, "Manual entry, Brightspace sync, syllabus review, Google Calendar and email approvals are available."),
      el("button", {
        type: "button",
        class: "school-note-dismiss",
        "aria-label": "Dismiss information",
        onclick: () => { noteDismissed = true; note.remove(); }
      }, "×")
    );
    root.append(
      ...[
        note,
        nav,
        calendarWarning ? el("p", { class: "view-error", role: "alert" }, calendarWarning) : null,
        errorMessage ? el("p", { class: "view-error", role: "alert" }, errorMessage) : null,
        successMessage ? el("p", { class: "success-message", role: "status" }, successMessage) : null,
        content
      ].filter((child) => child !== null && child !== undefined && child !== false)
    );
  }

  function renderSyllabusPanel() {
    const panel = el("section", { class: "card syllabus-panel", "aria-label": "Syllabus import" });
    panel.append(
      el("h2", { class: "section-heading" }, syllabusUpload ? "Review syllabus deadlines" : "Import a syllabus"),
      el("p", { class: "muted" }, syllabusUpload
        ? `Review the extracted items from ${syllabusUpload.upload.filename}. Nothing is saved until you confirm below.`
        : "Upload a text-based PDF up to 10 MB. The PDF is processed in memory and is not stored.")
    );
    if (syllabusPanelError) {
      panel.append(el("p", { class: "view-error", role: "alert" }, syllabusPanelError));
    }

    if (!syllabusUpload) {
      const uploadButton = el("button", {
        type: "submit",
        class: "button button-primary",
        disabled: !selectedPdf || syllabusBusy
      }, syllabusBusy ? "Extracting…" : "Extract deadlines");
      const fileInput = el("input", {
        type: "file",
        accept: "application/pdf,.pdf",
        class: "form-control",
        "aria-label": "Syllabus PDF",
        onchange: (event) => {
          selectedPdf = event.target.files?.[0] || null;
          uploadButton.disabled = !selectedPdf || syllabusBusy;
        }
      });
      const uploadForm = el("form", { class: "syllabus-upload-form" },
        el("label", {}, "Syllabus PDF", fileInput),
        uploadButton
      );
      uploadForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!selectedPdf) {
          syllabusPanelError = "Choose a PDF file first.";
          renderPage(currentDeadlines);
        } else if (selectedPdf.size > 10 * 1024 * 1024) {
          syllabusPanelError = "PDFs must be 10 MB or smaller.";
          renderPage(currentDeadlines);
        } else if (selectedPdf.type !== "application/pdf" && !selectedPdf.name.toLowerCase().endsWith(".pdf")) {
          syllabusPanelError = "Choose a PDF file.";
          renderPage(currentDeadlines);
        } else {
          await uploadSyllabus(selectedPdf);
        }
      });
      panel.append(uploadForm);

      if (syllabusDraftsLoading) {
        panel.append(el("p", { class: "muted" }, "Loading saved reviews…"));
      } else if (syllabusDrafts.length) {
        panel.append(
          el("h3", {}, "Saved reviews"),
          el("ul", { class: "syllabus-draft-list" },
            syllabusDrafts.map((draft) => el("li", {},
              el("span", {}, draft.filename),
              el("button", {
                type: "button",
                class: "button button-secondary",
                disabled: syllabusBusy,
                onclick: () => openSyllabusDraft(draft.id)
              }, "Continue")
            ))
          )
        );
      }
      return panel;
    }

    function renderEmailCandidate(candidate) {
      const card = el("article", { class: "card email-candidate" });
      const actionOptions = [
        ...(candidate.changeType === "changed" && candidate.possibleMatches.length
          ? [el("option", { value: "" }, "Choose how to handle this change")]
          : []),
        el("option", { value: "create" }, "Save as a separate deadline"),
        ...(candidate.possibleMatches.length
          ? [el("option", { value: "update" }, "Update a matching deadline")]
          : []),
        el("option", { value: "skip" }, "Skip this item")
      ];
      const action = el("select", { class: "form-control", "aria-label": "Action for this deadline" }, actionOptions);
      action.value = candidate.action ?? "create";

      const course = el("select", { class: "form-control", "aria-label": "Class" },
        el("option", { value: "" }, "Choose a course"),
        courses.filter((item) => item.active).map((item) => el("option", {
          value: item.id
        }, item.nickname ? `${item.nickname} — ${item.canonicalName}` : item.canonicalName)),
        el("option", { value: "__new__" }, "Create a new course…")
      );
      course.value = candidate.createCourse ? "__new__" : candidate.courseId || "";
      if (candidate.courseNeedsReview && !candidate.courseId) course.value = "__new__";
      candidate.createCourse = course.value === "__new__";
      if (candidate.createCourse) candidate.courseId = "";
      const courseName = el("input", {
        type: "text",
        class: "form-control",
        maxlength: "120",
        value: candidate.courseName || ""
      });
      const newCourseField = el("label", {
        class: "email-new-course-field",
        hidden: course.value !== "__new__"
      }, "Confirm or edit the course name", courseName);

      const title = el("input", {
        type: "text", class: "form-control", maxlength: "200", required: true,
        value: candidate.title
      });
      const type = el("select", { class: "form-control" },
        TYPES.map(([value, label]) => el("option", { value }, label))
      );
      type.value = candidate.type;
      const customType = el("input", {
        type: "text", class: "form-control", maxlength: "80", value: candidate.customType || ""
      });
      const customTypeField = el("label", {
        hidden: type.value !== "other"
      }, "Other type", customType);
      const dueLocal = el("input", {
        type: "datetime-local", class: "form-control", required: true, value: candidate.dueLocal || ""
      });
      const weight = el("input", {
        type: "number", class: "form-control", min: "0", max: "100", step: "0.01",
        value: candidate.weight ?? ""
      });
      const notes = el("textarea", { class: "form-control", rows: "2", maxlength: "4000" },
        candidate.notes || ""
      );
      const match = el("select", {
        class: "form-control",
        "aria-label": "Existing deadline to update"
      }, candidate.possibleMatches.map((item) => el("option", {
        value: item.id
      }, `${item.title} · ${displayDateTime(item.dueLocal)} (${item.source})`)));
      const matchField = el("label", {}, "Matching existing deadline", match);
      matchField.hidden = action.value !== "update" || !candidate.possibleMatches.length;
      if (candidate.deadlineId) match.value = candidate.deadlineId;
      else if (candidate.possibleMatches[0]) {
        candidate.deadlineId = candidate.possibleMatches[0].id;
        match.value = candidate.deadlineId;
      }

      action.addEventListener("change", () => {
        candidate.action = action.value;
        matchField.hidden = action.value !== "update" || !candidate.possibleMatches.length;
      });
      course.addEventListener("change", () => {
        const previousCourseId = candidate.courseId;
        candidate.createCourse = course.value === "__new__";
        candidate.courseId = candidate.createCourse ? "" : course.value;
        newCourseField.hidden = !candidate.createCourse;
        if (candidate.courseId !== previousCourseId) {
          candidate.possibleMatches = [];
          candidate.action = "create";
          action.value = "create";
          matchField.hidden = true;
          action.querySelector('option[value="update"]')?.remove();
        }
      });
      courseName.addEventListener("input", () => { candidate.courseName = courseName.value; });
      title.addEventListener("input", () => { candidate.title = title.value; });
      type.addEventListener("change", () => {
        candidate.type = type.value;
        customTypeField.hidden = type.value !== "other";
      });
      customType.addEventListener("input", () => { candidate.customType = customType.value; });
      dueLocal.addEventListener("input", () => { candidate.dueLocal = dueLocal.value; });
      weight.addEventListener("input", () => { candidate.weight = weight.value || null; });
      notes.addEventListener("input", () => { candidate.notes = notes.value; });
      match.addEventListener("change", () => { candidate.deadlineId = match.value; });

      const fields = el("div", { class: "email-candidate-fields" },
        el("label", {}, "Action", action),
        el("label", {}, "Class", course),
        newCourseField,
        el("label", {}, "Title", title),
        el("label", {}, "Type", type),
        customTypeField,
        el("label", {}, "Due date and time", dueLocal),
        candidate.yearNeedsReview
          ? el("label", { class: "syllabus-confirm" },
              el("input", {
                type: "checkbox",
                checked: candidate.yearConfirmed === true,
                onchange: (event) => { candidate.yearConfirmed = event.target.checked; }
              }),
              "Confirm or correct the inferred year"
            )
          : null,
        candidate.timeNeedsReview
          ? el("label", { class: "syllabus-confirm" },
              el("input", {
                type: "checkbox",
                checked: candidate.timeConfirmed === true,
                onchange: (event) => { candidate.timeConfirmed = event.target.checked; }
              }),
              "Confirm 11:59 PM or choose another time"
            )
          : null,
        candidate.dateNeedsReview
          ? el("p", { class: "email-review-flag" },
              `Resolve this date before saving. Source wording: “${candidate.dateText}”.`
            )
          : null,
        candidate.changeType === "changed"
          ? el("p", { class: "email-review-flag" },
              `Proposed change${candidate.previousDateText ? ` from ${candidate.previousDateText}` : ""}.`
            )
          : null,
        matchField,
        el("label", {}, "Weight (%)", weight),
        el("label", {}, "Notes", notes)
      );
      card.append(
        el("div", { class: "email-candidate-heading" },
          el("span", { class: "chip" }, candidate.changeType === "changed" ? "Changed date" : "New deadline"),
          el("strong", {}, candidate.title)
        ),
        el("p", { class: "email-evidence" }, `Email evidence: “${candidate.evidence}”`),
        fields
      );
      return card;
    }

    function renderPendingEmail(message) {
      const drafts = pendingDrafts.get(message.id) || message.candidates.map((candidate) => ({ ...candidate }));
      pendingDrafts.set(message.id, drafts);
      const card = el("section", { class: "card email-review-message" },
        el("div", { class: "email-message-heading" },
          el("h2", { class: "section-heading" }, message.subject || "Email deadline notice"),
          el("time", {}, new Intl.DateTimeFormat(undefined, {
            dateStyle: "medium", timeStyle: "short"
          }).format(new Date(message.receivedAt)))
        ),
        el("p", { class: "muted email-message-sender" }, `From ${message.sender}`)
      );
      if (message.textTruncated) {
        card.append(el("p", { class: "email-review-flag", role: "note" },
          "The email body was shortened before extraction. Verify every detail against the original email."
        ));
      }
      if (pendingError) card.append(el("p", { class: "view-error", role: "alert" }, pendingError));
      if (!drafts.length) {
        card.append(el("p", { class: "muted" }, "No deadline candidates were found."));
        return card;
      }

      card.append(el("div", { class: "email-candidate-list" }, drafts.map(renderEmailCandidate)));
      card.append(el("div", { class: "form-actions" },
        el("button", {
          type: "button",
          class: "button button-primary",
          disabled: pendingBusyId === message.id,
          onclick: async () => {
            pendingBusyId = message.id;
            pendingError = "";
            renderPage(currentDeadlines);
            const items = drafts.map((candidate) => ({
              id: candidate.id,
              action: candidate.action ?? "create",
              deadlineId: candidate.deadlineId || "",
              courseId: candidate.createCourse ? "" : candidate.courseId || "",
              courseName: candidate.courseName || "",
              createCourse: candidate.createCourse === true,
              title: candidate.title,
              type: candidate.type,
              customType: candidate.customType || "",
              dueLocal: candidate.dueLocal || "",
              yearConfirmed: candidate.yearConfirmed === true,
              timeConfirmed: candidate.timeConfirmed === true,
              weight: candidate.weight ?? null,
              notes: candidate.notes || ""
            }));
            try {
              const result = await api.post(`/api/school/email-messages/${message.id}/review`, { items });
              pendingDrafts.delete(message.id);
              successMessage = `Email review complete. Saved ${result.count} deadline${result.count === 1 ? "" : "s"}.`;
              pendingBusyId = "";
              await redraw();
            } catch (error) {
              pendingBusyId = "";
              pendingError = error.message;
              renderPage(currentDeadlines);
            }
          }
        }, pendingBusyId === message.id ? "Saving…" : "Save review"),
        el("button", {
          type: "button",
          class: "button button-secondary",
          disabled: pendingBusyId === message.id,
          onclick: () => {
            for (const candidate of drafts) candidate.action = "skip";
            pendingDrafts.set(message.id, drafts);
            renderPage(currentDeadlines);
          }
        }, "Skip all")
      ));
      return card;
    }

    const warningByKey = new Map(duplicateWarnings.map((warning) => [warning.key, warning]));
    const itemControls = new Map();
    const candidateCards = syllabusUpload.upload.candidates.map((candidate) => {
      const card = el("article", { class: "syllabus-candidate card" });
      const include = el("input", {
        type: "checkbox",
        checked: candidate.include,
        onchange: (event) => {
          candidate.include = event.target.checked;
          card.classList.toggle("is-excluded", !candidate.include);
        }
      });
      card.append(el("label", { class: "syllabus-include" }, include, "Include this deadline"));
      if (candidate.courseNeedsReview) {
        card.append(el("p", { class: "syllabus-flag" },
          "Confirm the matching course, or choose to create a new course."
        ));
      }

      const courseSelect = el("select", { class: "form-control", required: true },
        el("option", { value: "" }, "Choose a course"),
        courses.filter((course) => course.active).map((course) => el("option", { value: course.id },
          course.nickname ? `${course.nickname} — ${course.canonicalName}` : course.canonicalName)),
        el("option", { value: "__new__" }, "Create a new course…")
      );
      courseSelect.value = candidate.createCourse ? "__new__" : candidate.courseId || "";
      const courseNameInput = el("input", {
        type: "text",
        class: "form-control",
        maxlength: "120",
        value: candidate.courseName
      });
      courseNameInput.addEventListener("input", () => { candidate.courseName = courseNameInput.value; });
      const newCourseField = el("label", {
        class: "syllabus-new-course-field",
        hidden: courseSelect.value !== "__new__"
      }, "Confirm or edit the new course name", courseNameInput);
      courseSelect.addEventListener("change", () => {
        candidate.createCourse = courseSelect.value === "__new__";
        candidate.courseId = candidate.createCourse ? null : courseSelect.value || null;
        newCourseField.hidden = courseSelect.value !== "__new__";
      });

      const titleInput = el("input", {
        type: "text", class: "form-control", maxlength: "200", value: candidate.title, required: true
      });
      titleInput.addEventListener("input", () => { candidate.title = titleInput.value; });
      const typeSelect = el("select", { class: "form-control" },
        TYPES.map(([value, label]) => el("option", { value }, label))
      );
      typeSelect.value = candidate.type;
      const customTypeInput = el("input", {
        type: "text", class: "form-control", maxlength: "80", value: candidate.customType || ""
      });
      const customTypeField = el("label", {
        hidden: typeSelect.value !== "other"
      }, "Other type", customTypeInput);
      typeSelect.addEventListener("change", () => {
        candidate.type = typeSelect.value;
        customTypeField.hidden = typeSelect.value !== "other";
      });
      customTypeInput.addEventListener("input", () => { candidate.customType = customTypeInput.value; });

      const dateInput = el("input", {
        type: "datetime-local", class: "form-control", value: candidate.dueLocal,
        required: !candidate.recurring
      });
      dateInput.addEventListener("input", () => {
        candidate.dueLocal = dateInput.value;
        candidate.dateNeedsReview = !dateInput.value;
      });
      const dateFields = [];
      if (!candidate.recurring) {
        dateFields.push(el("label", {}, "Due date and time", dateInput));
        if (candidate.dateNeedsReview) {
          dateFields.push(el("p", { class: "syllabus-flag" },
            `Date needs review. Source text: “${candidate.dateText || "Not specified"}”.`
          ));
        }
        if (candidate.yearNeedsReview) {
          const confirm = el("input", {
            type: "checkbox",
            checked: candidate.yearConfirmed === true,
            onchange: (event) => { candidate.yearConfirmed = event.target.checked; }
          });
          dateFields.push(el("label", { class: "syllabus-confirm" },
            confirm, "Confirm or correct the inferred year"
          ));
        }
        if (candidate.timeNeedsReview) {
          const confirm = el("input", {
            type: "checkbox",
            checked: candidate.timeConfirmed === true,
            onchange: (event) => { candidate.timeConfirmed = event.target.checked; }
          });
          dateFields.push(el("label", { class: "syllabus-confirm" },
            confirm, "Confirm the default 11:59 PM time, or choose another time"
          ));
        }
      } else {
        dateFields.push(
          el("p", { class: "syllabus-flag" },
            `Recurring pattern: ${candidate.recurrenceText}. Add individual dates; none have been invented.`
          )
        );
        const occurrenceList = el("div", { class: "syllabus-occurrences" },
          candidate.occurrences.map((occurrence) => {
            const input = el("input", {
              type: "datetime-local",
              class: "form-control",
              value: occurrence.dueLocal,
              required: true,
              "aria-label": `Occurrence date ${candidate.occurrences.indexOf(occurrence) + 1}`,
              onchange: (event) => { occurrence.dueLocal = event.target.value; }
            });
            return el("div", { class: "syllabus-occurrence" },
              input,
              el("button", {
                type: "button",
                class: "button button-secondary",
                "aria-label": "Remove occurrence date",
                onclick: () => {
                  candidate.occurrences = candidate.occurrences.filter((item) => item.id !== occurrence.id);
                  renderPage(currentDeadlines);
                }
              }, "Remove")
            );
          })
        );
        dateFields.push(occurrenceList, el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: () => {
            candidate.occurrences.push({ id: `o${nextOccurrenceId++}`, dueLocal: "" });
            renderPage(currentDeadlines);
          }
        }, "Add occurrence date"));
      }

      const weightInput = el("input", {
        type: "number", class: "form-control", min: "0", max: "100", step: "0.01",
        value: candidate.weight ?? ""
      });
      weightInput.addEventListener("input", () => { candidate.weight = weightInput.value || null; });
      const notesInput = el("textarea", { class: "form-control", rows: "3", maxlength: "4000" },
        candidate.notes || ""
      );
      notesInput.addEventListener("input", () => { candidate.notes = notesInput.value; });
      const fields = el("div", { class: "syllabus-fields" },
        el("label", {}, "Class", courseSelect),
        newCourseField,
        el("label", {}, "Title", titleInput),
        el("label", {}, "Type", typeSelect),
        customTypeField,
        ...dateFields,
        el("label", {}, "Weight (%)", weightInput),
        el("label", {}, "Notes", notesInput)
      );
      card.append(fields);

      const warningKeys = candidate.recurring
        ? candidate.occurrences.map((occurrence) => `${candidate.id}:${occurrence.id}`)
        : [candidate.id];
      for (const key of warningKeys) {
        const warning = warningByKey.get(key);
        if (!warning) continue;
        const action = el("select", { class: "form-control" },
          el("option", { value: "merge" }, "Merge with Brightspace item"),
          el("option", { value: "separate" }, "Save as a separate deadline"),
          el("option", { value: "skip" }, "Skip this deadline")
        );
        action.value = duplicateActions[key] || "merge";
        action.addEventListener("change", () => { duplicateActions[key] = action.value; });
        card.append(
          el("div", { class: "syllabus-duplicate-warning" },
            el("strong", {}, "Possible Brightspace duplicate"),
            el("p", {}, `${warning.match.courseLabel}: ${warning.match.title} · ${displayDateTime(warning.match.dueLocal)}`),
            el("label", {}, "Choose what to do", action)
          )
        );
      }
      itemControls.set(candidate.id, { candidate, courseSelect, courseNameInput, dateInput });
      return card;
    });

    if (!candidateCards.length) {
      panel.append(el("p", { class: "muted" }, "No deadline candidates were found. You can discard this review."));
    }
    panel.append(el("div", { class: "syllabus-candidate-list" }, candidateCards));
    panel.append(el("div", { class: "form-actions" },
      el("button", {
        type: "button", class: "button button-primary", disabled: syllabusBusy || !candidateCards.length,
        onclick: () => {
          const items = [...itemControls.values()].map(({ candidate, courseSelect, courseNameInput, dateInput }) => {
            const yearConfirm = candidate.yearNeedsReview
              ? panel.querySelector(`.syllabus-candidate[data-candidate="${candidate.id}"] .syllabus-confirm input`)
              : null;
            const timeConfirm = candidate.timeNeedsReview
              ? panel.querySelectorAll(`.syllabus-candidate[data-candidate="${candidate.id}"] .syllabus-confirm input`)[
                  candidate.yearNeedsReview ? 1 : 0
                ]
              : null;
            return reviewItemBody(candidate, courseSelect, courseNameInput, dateInput, yearConfirm, timeConfirm);
          });
          saveSyllabusReview(items);
        }
      }, syllabusBusy ? "Saving…" : "Save selected deadlines"),
      el("button", {
        type: "button",
        class: "button button-secondary",
        disabled: syllabusBusy,
        onclick: async () => {
          try {
            await api.delete(`/api/school/syllabus-uploads/${syllabusUpload.upload.id}`);
            syllabusUpload = null;
            duplicateWarnings = [];
            duplicateActions = {};
            syllabusDraftsLoaded = false;
            await loadSyllabusDrafts();
            renderPage(currentDeadlines);
          } catch (error) {
            syllabusPanelError = error.message;
            renderPage(currentDeadlines);
          }
        }
      }, "Discard review")
    ));

    panel.querySelectorAll(".syllabus-candidate").forEach((card, index) => {
      card.dataset.candidate = syllabusUpload.upload.candidates[index].id;
    });
    return panel;
  }

  function renderDeadlineGroup(title, deadlines) {
    return el("section", { class: "deadline-group" },
      el("h2", { class: "section-heading" }, title),
      el("ul", { class: "deadline-list" },
        deadlines.map((deadline) => {
          const item = el("li", {
            class: `card deadline-card ${courseClass(deadline.courseId)}${deadline.status === "done" ? " is-done" : ""}${deadline.urgent ? " is-urgent" : ""}`
          },
            el("div", { class: "deadline-main" },
              el("label", { class: "deadline-check" },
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
                })
              ),
              el("div", { class: "deadline-copy" },
                el("div", { class: "deadline-chips" },
                  el("span", { class: "chip course-badge" }, deadline.courseLabel),
                  el("span", { class: "chip type-chip" }, deadline.customType || deadline.type)
                ),
                el("strong", { class: "deadline-title" }, deadline.title)
              ),
              el("time", { class: "deadline-due", datetime: deadline.dueAt }, displayDateTime(deadline.dueLocal))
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
                      class: "button button-secondary",
                      onclick: () => {
                        editing = deadline;
                        deadlineDraft = null;
                        mode = "upcoming";
                        renderPage([deadline]);
                      }
                    }, "Edit"),
                    el("button", {
                      type: "button",
                      class: "button button-secondary danger-text",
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

  const currentToday = session.today.date;
  const calendarResult = new URLSearchParams(location.search).get("calendar");
  if (calendarResult === "connected") {
    successMessage = "Google Calendar connected.";
  } else if (calendarResult === "denied") {
    errorMessage = "Google Calendar access was not granted.";
  } else if (calendarResult === "configuration-error") {
    errorMessage = "Google Calendar setup is incomplete. Check the client credentials, redirect URI and token encryption key.";
  } else if (calendarResult === "error") {
    errorMessage = "Google Calendar connection failed. Check the server log and try again.";
  }
  if (calendarResult) history.replaceState(null, "", location.pathname);
  await redraw();
}
