import { icon } from "../../js/icons.js";
import { el, emptyState } from "../../js/ui.js";

function courseForm({ course, isNew, onSave, onCancel }) {
  const form = el("form", { class: "card course-form" },
    el("label", {}, "Course name", el("input", {
      name: "canonicalName", type: "text", required: true, maxlength: "120",
      value: course?.canonicalName || "", placeholder: "e.g. MATH 262"
    })),
    el("label", {}, "Nickname", el("input", {
      name: "nickname", type: "text", maxlength: "80",
      value: course?.nickname || "", placeholder: "e.g. calc"
    })),
    el("label", {}, "Other aliases", el("input", {
      name: "aliases", type: "text", maxlength: "800",
      value: (course?.aliases || []).filter((alias) =>
        alias.toLowerCase() !== course?.nickname?.toLowerCase()
      ).join(", "),
      placeholder: "Comma-separated names or abbreviations"
    })),
    el("div", { class: "form-actions" },
      el("button", { type: "submit", class: "button-primary" }, isNew ? "Add course" : "Save course"),
      el("button", { type: "button", class: "button-secondary", onclick: onCancel }, "Cancel")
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
  return form;
}

export async function render(root, { session, api }) {
  let courses;
  try {
    courses = (await api.get("/api/school/courses?all=true")).courses;
  } catch (error) {
    root.append(el("p", { class: "view-error", role: "alert" }, error.message));
    addCourseButton.textContent = editing === "new" ? "Close form" : "Add course";
    return;
  }

  let editing = null;
  let draft = null;
  let errorMessage = "";
  const courseList = el("div", { class: "settings-course-list" });
  const formArea = el("div", {});
  const addCourseButton = el("button", {
    type: "button",
    class: "button-primary",
    onclick: () => {
      editing = editing === "new" ? null : "new";
      draft = null;
      errorMessage = "";
      renderForm();
    }
  });

  function renderCourses() {
    courseList.replaceChildren();
    if (courses.length === 0) {
      courseList.append(emptyState({
        iconName: "school",
        title: "No courses yet",
        text: "Add a course and optional nickname to use it for deadlines."
      }));
      return;
    }
    courseList.append(el("ul", { class: "link-list" },
      courses.map((course) =>
        el("li", { class: "course-setting-row" },
          el("div", { class: "course-setting-copy" },
            el("strong", {}, course.canonicalName),
            course.nickname ? el("span", { class: "muted" }, `Nickname: ${course.nickname}`) : null,
            course.aliases.length
              ? el("span", { class: "muted" }, `Also known as: ${course.aliases.join(", ")}`)
              : null,
            !course.active ? el("span", { class: "muted" }, "Inactive") : null
          ),
          el("div", { class: "row-actions" },
            el("button", {
              type: "button",
              class: "small-button",
              onclick: () => { editing = course; renderForm(); }
            }, "Edit"),
            el("button", {
              type: "button",
              class: "small-button",
              onclick: async () => {
                try {
                  await api.patch(`/api/school/courses/${course.id}`, { active: !course.active });
                  course.active = !course.active;
                  renderCourses();
                } catch (error) {
                  errorMessage = error.message;
                  renderForm();
                }
              }
            }, course.active ? "Archive" : "Reactivate")
          )
        )
      )
    ));
  }

  function renderForm() {
    formArea.replaceChildren(
      errorMessage ? el("p", { class: "view-error", role: "alert" }, errorMessage) : null,
      editing === "new" || editing
        ? courseForm({
            course: editing === "new"
              ? draft
              : { ...editing, ...draft },
              isNew: editing === "new",
            onCancel: () => { editing = null; draft = null; errorMessage = ""; renderForm(); },
            onSave: async (body) => {
              draft = body;
              try {
                if (editing === "new") {
                  const created = await api.post("/api/school/courses", body);
                  courses.push(created);
                } else {
                  const updated = await api.patch(`/api/school/courses/${editing.id}`, body);
                  courses = courses.map((course) => course.id === updated.id ? updated : course);
                }
                editing = null;
                draft = null;
                errorMessage = "";
                renderCourses();
                renderForm();
              } catch (error) {
                errorMessage = error.message;
                renderForm();
              }
            }
          })
        : null
    );
  }

  renderCourses();
  renderForm();
  root.append(
    el("h2", { class: "section-heading" }, "Account"),
    el("div", { class: "card detail-card" },
      el("div", { class: "detail-row" }, el("span", {}, "Username"), el("span", {}, session.user.username)),
      el("div", { class: "detail-row" }, el("span", {}, "Time zone"), el("span", {}, session.user.timeZone))
    ),
    el("h2", { class: "section-heading" }, "School courses"),
    el("p", { class: "muted" }, "Course names and aliases are private to your account. Nicknames are used in deadline lists."),
    addCourseButton,
    formArea,
    courseList,
    el("h2", { class: "section-heading" }, "Session"),
    el("ul", { class: "link-list" },
      el("li", {},
        el("button", { type: "button", class: "danger", onclick: async () => {
          await api.post("/api/auth/logout").catch(() => null);
          location.replace("/login");
        } }, icon("logout"), el("span", {}, "Log out"))
      )
    )
  );
}
