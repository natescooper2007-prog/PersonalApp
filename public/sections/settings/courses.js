// Settings → School courses: active list, Archive and Trash sections,
// add/edit with "Merge into…", delete forever, and "Clean up courses".
import { icon } from "../../js/icons.js";
import { el, emptyState } from "../../js/ui.js";

const TYPE_LABELS = { merge: "Merge", trash: "Trash", archive: "Archive", rename: "Rename" };
const TYPE_ORDER = ["merge", "trash", "archive", "rename"];

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function iconButton(iconName, label, onclick, extraClass = "") {
  return el("button", {
    type: "button",
    class: `course-icon-button${extraClass ? ` ${extraClass}` : ""}`,
    "aria-label": label,
    title: label,
    onclick
  }, icon(iconName));
}

function textButton(label, onclick, extraClass = "button-secondary") {
  return el("button", { type: "button", class: `button ${extraClass}`, onclick }, label);
}

function courseCopy(course, { showReason = false } = {}) {
  const otherAliases = course.aliases.filter((alias) =>
    alias.toLowerCase() !== (course.nickname || "").toLowerCase());
  return el("div", { class: "course-setting-copy" },
    el("strong", {}, course.canonicalName),
    course.nickname ? el("span", { class: "muted" }, `Nickname: ${course.nickname}`) : null,
    otherAliases.length ? el("span", { class: "muted" }, `Also known as: ${otherAliases.join(", ")}`) : null,
    el("span", { class: "muted" }, plural(course.deadlineCount, "deadline")),
    showReason && course.statusReason ? el("span", { class: "course-reason" }, course.statusReason) : null
  );
}

function courseForm({ course, isNew, mergeTargets, onSave, onCancel, onMerge }) {
  const form = el("form", { class: "card course-form" },
    el("label", {}, "Course name", el("input", {
      class: "form-control", name: "canonicalName", type: "text", required: true, maxlength: "120",
      value: course?.canonicalName || "", placeholder: "e.g. MATH 262"
    })),
    el("label", {}, "Nickname", el("input", {
      class: "form-control", name: "nickname", type: "text", maxlength: "80",
      value: course?.nickname || "", placeholder: "e.g. calc"
    })),
    el("label", {}, "Other aliases", el("input", {
      class: "form-control", name: "aliases", type: "text", maxlength: "800",
      value: (course?.aliases || []).filter((alias) =>
        alias.toLowerCase() !== course?.nickname?.toLowerCase()
      ).join(", "),
      placeholder: "Separate with commas"
    })),
    el("div", { class: "form-actions" },
      el("button", { type: "submit", class: "button button-primary" }, isNew ? "Add course" : "Save course"),
      el("button", { type: "button", class: "button button-secondary", onclick: onCancel }, "Cancel")
    )
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(form);
    await onSave({
      canonicalName: formData.get("canonicalName"),
      nickname: formData.get("nickname"),
      aliases: String(formData.get("aliases") || "").split(",").map((alias) => alias.trim()).filter(Boolean)
    });
  });

  if (!isNew && mergeTargets.length) {
    const select = el("select", { class: "form-control", "aria-label": "Merge into" },
      el("option", { value: "" }, "Choose a course"),
      mergeTargets.map((target) => el("option", { value: target.id },
        target.status === "archived" ? `${target.canonicalName} (archived)` : target.canonicalName))
    );
    const confirmSlot = el("div", {});
    const mergeButton = textButton("Merge…", () => {
      const target = mergeTargets.find((item) => String(item.id) === select.value);
      if (!target) {
        confirmSlot.replaceChildren(el("p", { class: "form-error", role: "alert" }, "Choose the course to merge into."));
        return;
      }
      confirmSlot.replaceChildren(el("div", { class: "course-confirm", role: "alert" },
        el("p", {}, `Merge “${course.canonicalName}” into “${target.canonicalName}”? `,
          `Its ${plural(course.deadlineCount, "deadline")} and names move over. This can't be undone.`),
        el("div", { class: "form-actions" },
          textButton("Keep separate", () => confirmSlot.replaceChildren()),
          textButton("Merge", () => onMerge(target), "button-primary")
        )
      ));
    });
    select.addEventListener("change", () => confirmSlot.replaceChildren());
    form.append(el("div", { class: "course-merge" },
      el("span", { class: "course-merge-label" }, "Merge into another course"),
      el("div", { class: "course-merge-row" }, select, mergeButton),
      confirmSlot
    ));
  }
  return form;
}

export function coursesSection({ api, courses: initialCourses, calendarWarning }) {
  let courses = initialCourses;
  let editing = null;
  let errorMessage = "";
  let confirming = null; // { id, kind: "delete" }
  let cleanup = null; // { state: "loading" | "ready" | "applying", plan, ticked:Set, error }
  let statusMessage = "";
  const openSections = new Set(); // Archived / Trash stay open across redraws

  const container = el("div", { class: "settings-courses" });

  async function reload() {
    courses = (await api.get("/api/school/courses?all=true")).courses;
  }

  async function run(action, message) {
    try {
      errorMessage = "";
      const result = await action();
      await reload();
      statusMessage = typeof message === "function" ? message(result) : message || "";
    } catch (error) {
      errorMessage = error.message;
      statusMessage = "";
    }
    draw();
  }

  function byStatus(status) {
    return courses.filter((course) => course.status === status);
  }

  function activeRow(course) {
    return el("li", { class: "course-row" },
      courseCopy(course),
      el("div", { class: "course-row-actions" },
        iconButton("edit", `Edit ${course.canonicalName}`, () => {
          editing = course; confirming = null; errorMessage = ""; draw();
        }),
        iconButton("archive", `Archive ${course.canonicalName}`, () =>
          run(() => api.patch(`/api/school/courses/${course.id}`, { status: "archived" }),
            `Archived “${course.canonicalName}”.`)),
        iconButton("trash", `Move ${course.canonicalName} to Trash`, () =>
          run(() => api.patch(`/api/school/courses/${course.id}`, { status: "trashed" }),
            `Moved “${course.canonicalName}” to Trash.`), "is-danger")
      )
    );
  }

  function archivedRow(course) {
    return el("li", { class: "course-row" },
      courseCopy(course, { showReason: true }),
      el("div", { class: "course-row-actions" },
        iconButton("restore", `Restore ${course.canonicalName}`, () =>
          run(() => api.patch(`/api/school/courses/${course.id}`, { status: "active" }),
            `Restored “${course.canonicalName}”.`))
      )
    );
  }

  function deleteConfirm(course) {
    const targets = courses.filter((item) => item.id !== course.id && item.status !== "trashed");
    const hasDeadlines = course.deadlineCount > 0;
    let mode = targets.length ? "move" : "delete";
    const select = el("select", { class: "form-control", "aria-label": "Move deadlines to" },
      targets.map((target) => el("option", { value: target.id }, target.canonicalName)));
    const radio = (value, label) => el("label", { class: "course-choice" },
      el("input", {
        type: "radio", name: `delete-${course.id}`, value,
        checked: mode === value, disabled: value === "move" && !targets.length,
        onchange: () => { mode = value; select.disabled = value !== "move"; }
      }),
      el("span", {}, label));
    select.disabled = mode !== "move";
    return el("div", { class: "course-confirm", role: "alert" },
      el("p", {}, hasDeadlines
        ? `“${course.canonicalName}” has ${plural(course.deadlineCount, "deadline")}. What should happen to them?`
        : `Delete “${course.canonicalName}” forever? This can't be undone.`),
      hasDeadlines ? el("div", { class: "course-choices", role: "radiogroup" },
        radio("move", "Move them to another course"),
        targets.length ? select : null,
        radio("delete", "Delete them too")
      ) : null,
      el("div", { class: "form-actions" },
        textButton("Cancel", () => { confirming = null; draw(); }),
        textButton("Delete forever", () => {
          const body = !hasDeadlines ? {} : mode === "move"
            ? { deadlines: "move", targetId: select.value }
            : { deadlines: "delete" };
          confirming = null;
          run(
            () => api.post(`/api/school/courses/${course.id}/delete-forever`, body),
            (result) => result.movedTo
              ? `Deleted “${course.canonicalName}”; ${plural(result.deadlinesMoved, "deadline")} moved to “${result.movedTo}”.`
              : `Deleted “${course.canonicalName}” and ${plural(result.deadlinesDeleted, "deadline")}.`
          );
        }, "button-danger")
      )
    );
  }

  function trashedRow(course) {
    const row = el("li", { class: "course-row course-row-stack" },
      el("div", { class: "course-row-main" },
        courseCopy(course, { showReason: true }),
        el("div", { class: "course-row-actions" },
          iconButton("restore", `Restore ${course.canonicalName}`, () =>
            run(() => api.patch(`/api/school/courses/${course.id}`, { status: "active" }),
              `Restored “${course.canonicalName}”.`)),
          iconButton("trash", `Delete ${course.canonicalName} forever`, () => {
            confirming = { id: course.id }; draw();
          }, "is-danger")
        )
      ),
      confirming?.id === course.id ? deleteConfirm(course) : null
    );
    return row;
  }

  function collapsible(title, items, rowFn, emptyText) {
    const details = el("details", { class: "course-section", open: openSections.has(title) },
      el("summary", {}, el("span", {}, `${title} (${items.length})`), icon("chevron", "course-section-chevron")),
      items.length
        ? el("ul", { class: "course-list" }, items.map(rowFn))
        : el("p", { class: "muted course-section-empty" }, emptyText)
    );
    details.addEventListener("toggle", () => {
      if (details.open) openSections.add(title); else openSections.delete(title);
    });
    return details;
  }

  function actionText(action) {
    if (action.type === "merge") return `${action.courseName} → ${action.targetName}`;
    if (action.type === "rename") return `${action.courseName} → ${action.newName}`;
    return action.courseName;
  }

  function cleanupPanel() {
    if (!cleanup) return null;
    if (cleanup.state === "loading") {
      return el("div", { class: "card cleanup-panel", role: "status" },
        el("p", {}, "Reviewing your courses… This can take up to a minute."));
    }
    const { plan, ticked } = cleanup;
    const close = () => { cleanup = null; draw(); };
    if (cleanup.error && !plan) {
      return el("div", { class: "card cleanup-panel" },
        el("p", { class: "form-error", role: "alert" }, cleanup.error),
        el("div", { class: "form-actions" }, textButton("Close", close)));
    }
    const summary = TYPE_ORDER.map((type) => `${TYPE_LABELS[type]} ${plan.summary[type]}`).join(" · ");
    const groups = TYPE_ORDER.map((type) => {
      const items = plan.actions.filter((action) => action.type === type);
      if (!items.length) return null;
      return el("fieldset", { class: "cleanup-group" },
        el("legend", {}, `${TYPE_LABELS[type]} (${items.length})`),
        items.map((action) => el("label", { class: "cleanup-item" },
          el("input", {
            type: "checkbox", checked: ticked.has(action.id),
            onchange: (event) => {
              if (event.target.checked) ticked.add(action.id); else ticked.delete(action.id);
              applyButton.textContent = `Apply ${ticked.size}`;
              applyButton.disabled = ticked.size === 0 || cleanup.state === "applying";
            }
          }),
          el("span", { class: "cleanup-item-copy" },
            el("span", { class: "cleanup-item-title" }, actionText(action)),
            action.reason ? el("span", { class: "muted" }, action.reason) : null,
            action.by === "claude" ? el("span", { class: "chip cleanup-chip" }, "Claude") : null
          )
        ))
      );
    });
    const applyButton = el("button", {
      type: "button",
      class: "button button-primary",
      disabled: ticked.size === 0 || cleanup.state === "applying",
      onclick: async () => {
        cleanup.state = "applying";
        applyButton.disabled = true;
        applyButton.textContent = "Applying…";
        try {
          const done = await api.post(`/api/school/courses/cleanup/${plan.planId}/apply`, { actionIds: [...ticked] });
          await reload();
          statusMessage = `Merged ${done.merge}, trashed ${done.trash}, archived ${done.archive}, renamed ${done.rename}.` +
            (done.skipped ? ` ${done.skipped} no longer applied.` : "");
          cleanup = null;
        } catch (error) {
          cleanup.state = "ready";
          cleanup.error = error.message;
        }
        draw();
      }
    }, cleanup.state === "applying" ? "Applying…" : `Apply ${ticked.size}`);

    return el("div", { class: "card cleanup-panel" },
      el("h3", {}, "Clean up courses"),
      el("p", { class: "cleanup-summary" }, summary),
      plan.reviewWarning ? el("p", { class: "muted" }, plan.reviewWarning) : null,
      plan.actions.length
        ? el("p", { class: "muted" }, "Nothing changes until you apply. Untick anything you want to keep as it is.")
        : el("p", {}, "Nothing to clean up."),
      groups,
      cleanup.error ? el("p", { class: "form-error", role: "alert" }, cleanup.error) : null,
      el("div", { class: "form-actions" },
        plan.actions.length ? applyButton : null,
        textButton(plan.actions.length ? "Cancel" : "Close", close)
      )
    );
  }

  async function startCleanup() {
    cleanup = { state: "loading" };
    statusMessage = "";
    draw();
    try {
      const plan = await api.post("/api/school/courses/cleanup", {}, { timeoutMs: 90000 });
      cleanup = { state: "ready", plan, ticked: new Set(plan.actions.map((action) => action.id)) };
    } catch (error) {
      cleanup = { state: "ready", plan: null, error: error.message };
    }
    draw();
  }

  function formArea() {
    if (!editing) return null;
    const isNew = editing === "new";
    const course = isNew ? null : courses.find((item) => item.id === editing.id) || editing;
    return courseForm({
      course,
      isNew,
      mergeTargets: isNew ? [] : courses.filter((item) => item.id !== course.id && item.status !== "trashed"),
      onCancel: () => { editing = null; errorMessage = ""; draw(); },
      onSave: (body) => run(async () => {
        if (isNew) await api.post("/api/school/courses", body);
        else await api.patch(`/api/school/courses/${course.id}`, body);
        editing = null;
      }, isNew ? "Course added." : "Course saved."),
      onMerge: (target) => run(async () => {
        await api.post(`/api/school/courses/${course.id}/merge`, { targetId: target.id });
        editing = null;
      }, `Merged “${course.canonicalName}” into “${target.canonicalName}”.`)
    });
  }

  function draw() {
    const active = byStatus("active");
    const addButton = el("button", {
      type: "button",
      class: "button button-primary",
      "aria-expanded": String(editing === "new"),
      onclick: () => {
        editing = editing === "new" ? null : "new";
        errorMessage = "";
        draw();
      }
    }, icon("plus"), el("span", {}, editing === "new" ? "Close form" : "Add course"));
    const cleanupButton = el("button", {
      type: "button",
      class: "button button-secondary",
      disabled: Boolean(cleanup),
      onclick: startCleanup
    }, icon("sync"), el("span", {}, "Clean up courses"));

    container.replaceChildren(...[
      calendarWarning ? el("p", { class: "view-error", role: "alert" }, calendarWarning) : null,
      el("div", { class: "course-toolbar" }, addButton, cleanupButton),
      statusMessage ? el("p", { class: "course-status", role: "status" }, statusMessage) : null,
      errorMessage ? el("p", { class: "view-error", role: "alert" }, errorMessage) : null,
      cleanupPanel(),
      formArea(),
      active.length
        ? el("ul", { class: "course-list" }, active.map(activeRow))
        : emptyState({
            iconName: "school",
            title: "No active courses",
            text: "Add a course and optional nickname to use it for deadlines."
          }),
      collapsible("Archived", byStatus("archived"), archivedRow, "Archived courses stay in History but leave lists and filters."),
      collapsible("Trash", byStatus("trashed"), trashedRow, "Trash is empty.")
    ].filter(Boolean));
  }

  draw();
  return container;
}
