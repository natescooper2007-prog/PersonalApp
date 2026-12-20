// The application details form: used to review a quick-add draft and to edit.
// filledBy marks fields that came from the page or from Claude, so they get checked.
import { el } from "../../js/ui.js";
import { STATUSES, WORK_MODES, field } from "./common.js";

const SOURCE = { page: "From the posting", claude: "Filled in by Claude: check it" };

export function applicationForm(app, { companies = [], filledBy = {}, busy, isNew, submitLabel, onSubmit, onCancel, today }) {
  const listId = `wk-app-companies-${Math.random().toString(36).slice(2, 8)}`;
  const input = (name, value, attrs = {}) => el("input", { class: "form-control", name, value: value || "", autocomplete: "off", ...attrs });
  const area = (name, value, rows, attrs = {}) => {
    const node = el("textarea", { class: "form-control wk-textarea", name, rows: String(rows), ...attrs });
    node.value = value || "";
    return node;
  };
  const marked = (key, label, node, hint = null) => {
    const source = SOURCE[filledBy[key]];
    const wrap = field(label, node, source || hint);
    if (filledBy[key] === "claude") wrap.classList.add("is-claude");
    return wrap;
  };
  const company = input("company", app.company, { maxlength: "200", required: true, list: listId });
  const role = input("role", app.role, { maxlength: "200", required: true });
  const postingUrl = input("postingUrl", app.postingUrl, { type: "url", inputmode: "url", maxlength: "2000", placeholder: "https://…" });
  const location = input("location", app.location, { maxlength: "200", placeholder: "Toronto, ON" });
  const workMode = el("select", { class: "form-control", name: "workMode" },
    el("option", { value: "" }, "Not stated"),
    WORK_MODES.map(([key, label]) => el("option", { value: key, selected: key === app.workMode }, label)));
  const salary = input("salary", app.salary, { maxlength: "200", placeholder: "Only if the posting lists it" });
  const status = isNew ? el("select", { class: "form-control", name: "status" },
    STATUSES.map(([key, label]) => el("option", { value: key, selected: key === (app.status || "saved") }, label))) : null;
  const appliedOn = input("appliedOn", app.appliedOn, { type: "date", max: today });
  const closesOn = isNew ? input("closesOn", app.closesOn, { type: "date" }) : null;
  const description = area("description", app.description, 6, { maxlength: "50000", placeholder: "The job description, for later (and for a tailored resume)" });
  const notes = area("notes", app.notes, 3, { maxlength: "10000" });

  const appliedField = field("Date applied", appliedOn, isNew ? "Left empty, it's today once the status is past Saved." : null);
  const syncApplied = () => { appliedField.hidden = Boolean(status) && status.value === "saved"; };
  status?.addEventListener("change", syncApplied);
  syncApplied();

  const form = el("form", { class: "wk-form" },
    el("div", { class: "wk-two" }, marked("company", "Company", company), marked("role", "Role", role)),
    el("datalist", { id: listId }, companies.map((value) => el("option", { value }))),
    field("Posting link", postingUrl),
    el("div", { class: "wk-two" }, marked("location", "Location", location), marked("workMode", "Work mode", workMode)),
    el("div", { class: "wk-two" }, status ? field("Status", status) : null, appliedField),
    el("div", { class: "wk-two" }, marked("salary", "Salary", salary), closesOn ? marked("closesOn", "Applications close", closesOn, "Shows on Home in the last 2 weeks.") : null),
    marked("description", "Job description", description),
    field("Notes", notes),
    el("div", { class: "wk-row-buttons" },
      el("button", { type: "submit", class: "button button-primary", disabled: busy }, submitLabel),
      onCancel ? el("button", { type: "button", class: "button button-secondary", onclick: onCancel }, "Cancel") : null));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!company.value.trim()) { company.focus(); return; }
    if (!role.value.trim()) { role.focus(); return; }
    onSubmit({
      company: company.value,
      role: role.value,
      postingUrl: postingUrl.value.trim() || null,
      location: location.value,
      workMode: workMode.value || null,
      salary: salary.value,
      description: description.value,
      notes: notes.value,
      ...(status ? { status: status.value } : {}),
      ...(!appliedField.hidden ? { appliedOn: appliedOn.value || (isNew ? undefined : null) } : {}),
      ...(closesOn && closesOn.value ? { closesOn: closesOn.value } : {})
    });
  });
  return form;
}
