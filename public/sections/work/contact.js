// One contact: stage, follow-up, the interaction log and the details.
// /work/contacts/new shows the details form only, then opens the new contact.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import {
  API, BASE, KINDS, STAGES, contactRoleLabel, createToast, errorBox, followUpTag, kindLabel, loading, setChildren, shortDate, stageLabel
} from "./common.js";

const LIST = `${BASE}/contacts`;

function field(label, input, hint = null) {
  const id = `wk-f-${Math.random().toString(36).slice(2, 8)}`;
  input.id = id;
  return el("div", { class: "wk-field" }, el("label", { class: "wk-label", for: id }, label), input, hint ? el("p", { class: "muted wk-hint" }, hint) : null);
}

// Details form, used to add a contact and to edit one.
function detailsForm(contact, { suggestions, busy, onSubmit, onCancel, submitLabel }) {
  const listId = `wk-companies-${Math.random().toString(36).slice(2, 8)}`;
  const input = (name, value, attrs = {}) => el("input", { class: "form-control", name, value: value || "", autocomplete: "off", ...attrs });
  const area = (name, value, rows = 2) => {
    const node = el("textarea", { class: "form-control wk-textarea", name, rows: String(rows) });
    node.value = value || "";
    return node;
  };
  const name = input("name", contact.name, { maxlength: "200", required: true });
  const company = input("company", contact.company, { maxlength: "200", list: listId });
  const role = input("role", contact.role, { maxlength: "200" });
  const connected = area("connectedVia", contact.connectedVia);
  const linkedin = input("linkedin", contact.linkedin, { type: "url", inputmode: "url", maxlength: "500", placeholder: "linkedin.com/in/…" });
  const email = input("email", contact.email, { type: "email", inputmode: "email", maxlength: "320" });
  const tags = input("tags", (contact.tags || []).join(", "), { maxlength: "800", placeholder: "referral, alumni, recruiter" });
  const notes = area("notes", contact.notes, 3);
  const stage = contact.id ? null : el("select", { class: "form-control", name: "stage" },
    STAGES.map(([key, label]) => el("option", { value: key, selected: key === (contact.stage || "prospect") }, label)));
  const form = el("form", { class: "wk-form" },
    field("Name", name),
    el("div", { class: "wk-two" }, field("Company", company), field("Role", role)),
    el("datalist", { id: listId }, (suggestions || []).map((value) => el("option", { value }))),
    stage ? field("Stage", stage) : null,
    field("How you found or met them", connected),
    el("div", { class: "wk-two" }, field("LinkedIn", linkedin), field("Email", email)),
    field("Tags", tags, "Separate with commas."),
    field("Notes", notes),
    el("div", { class: "wk-row-buttons" },
      el("button", { type: "submit", class: "button button-primary", disabled: busy }, submitLabel),
      onCancel ? el("button", { type: "button", class: "button button-secondary", onclick: onCancel }, "Cancel") : null));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!name.value.trim()) { name.focus(); return; }
    onSubmit({
      name: name.value,
      company: company.value,
      role: role.value,
      connectedVia: connected.value,
      linkedin: linkedin.value,
      email: email.value,
      tags: tags.value,
      notes: notes.value,
      ...(stage ? { stage: stage.value } : {})
    });
  });
  return form;
}

// Their note from Work → Notes (one per person), linked by name or by hand.
function workNotesCard(contact, notes) {
  return el("section", { class: "card wk-log" },
    el("h3", { class: "wk-card-title" }, "Work notes"),
    notes.length
      ? notes.map((note) => el("div", { class: "wk-entry" },
        el("p", { class: "wk-entry-note" }, note.body.trim() || "Nothing written yet."),
        el("a", { class: "button button-secondary", href: `${BASE}/notes/${note.id}` }, icon("edit"), "Edit note")))
      : el("div", { class: "wk-entry" },
        el("p", { class: "muted wk-hint" }, `No note yet. A note named “${contact.name}” in Work → Notes shows up here.`)));
}

export async function render(root, { api, setTitle, setBack, navigate, session }, [id]) {
  setBack(LIST, "Back to Networking");
  const toast = createToast();
  const page = el("div", { class: "wk-page wk-contact" }, loading());
  root.append(page, toast.node);
  const today = session.today.date;

  if (id === "new") {
    setTitle("Add contact");
    let suggestions = [];
    try { suggestions = (await api.get(`${API}/contacts`)).companySuggestions; } catch { /* optional */ }
    let busy = false;
    const draw = () => setChildren(page, el("section", { class: "card" }, detailsForm({}, {
      suggestions,
      busy,
      submitLabel: "Add contact",
      onCancel: () => navigate(LIST),
      onSubmit: async (body) => {
        if (busy) return;
        busy = true;
        try {
          const result = await api.post(`${API}/contacts`, body);
          navigate(`${LIST}/${result.contact.id}`, { replace: true });
        } catch (error) {
          busy = false;
          toast.show(error.message, { error: true });
        }
      }
    })));
    draw();
    return () => toast.hide();
  }

  const state = { data: null, busy: false, editing: false, editEntry: null, confirmEntry: null };
  let disposed = false;

  async function load() {
    try {
      state.data = await api.get(`${API}/contacts/${id}`);
    } catch (error) {
      setChildren(page, errorBox(error));
      return;
    }
    if (!disposed) draw();
  }

  async function run(action, success) {
    if (state.busy) return;
    state.busy = true;
    draw();
    try {
      const result = await action();
      if (result?.contact) state.data = result;
      if (success) toast.show(success);
    } catch (error) {
      toast.show(error.message, { error: true });
      if (error.status === 404) await load();
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  const patch = (body, success) => run(() => api.patch(`${API}/contacts/${id}`, body), success);

  function header(contact) {
    const subtitle = [contact.role, contact.company].filter(Boolean).join(" · ");
    return el("section", { class: "card wk-head" },
      el("h2", { class: "wk-head-name" }, contact.name),
      subtitle ? el("p", { class: "wk-head-sub" }, subtitle) : null,
      contact.connectedVia ? el("p", { class: "muted wk-head-via" }, contact.connectedVia) : null,
      el("div", { class: "wk-card-meta" },
        followUpTag(contact),
        contact.lastContacted ? el("span", { class: "wk-card-last" }, `Last contacted ${shortDate(contact.lastContacted)}`)
          : contact.lastContactedText ? el("span", { class: "wk-card-last" }, `Last contacted: ${contact.lastContactedText}`) : null,
        contact.tags.length ? el("span", { class: "wk-tags" }, contact.tags.map((tag) => el("span", { class: "chip" }, tag))) : null,
        !contact.inSheet && !contact.waitingForSheet ? el("span", { class: "wk-tag is-warning" }, "Not in the sheet anymore") : null),
      el("div", { class: "segmented-control wk-stage-switch wk-stage-pick", role: "group", "aria-label": "Stage" },
        STAGES.map(([key, label]) => el("button", {
          type: "button", class: `segmented-tab${key === contact.stage ? " active" : ""}`, "aria-pressed": String(key === contact.stage),
          disabled: state.busy, onclick: () => { if (key !== contact.stage) patch({ stage: key }, `Moved to ${label}.`); }
        }, label))),
      el("div", { class: "wk-row-buttons wk-links" },
        contact.linkedin ? el("a", { class: "button button-secondary", href: contact.linkedin, target: "_blank", rel: "noopener" }, icon("link"), "LinkedIn") : null,
        contact.email ? el("a", { class: "button button-secondary", href: `mailto:${contact.email}` }, icon("mail"), "Email") : null,
        state.data.sheetRowUrl ? el("a", { class: "button button-secondary", href: state.data.sheetRowUrl, target: "_blank", rel: "noopener" }, icon("external"), "Open in sheet") : null),
      contact.contactOther ? el("p", { class: "muted wk-hint" }, `Also in the sheet: ${contact.contactOther}`) : null);
  }

  function followUpCard(contact) {
    const date = el("input", { type: "date", class: "form-control", value: contact.nextFollowUp || "", "aria-label": "Next follow-up date" });
    date.addEventListener("change", () => patch({ nextFollowUp: date.value || null }, date.value ? `Follow up on ${shortDate(date.value)}.` : "Follow-up cleared."));
    const plusDays = (days) => {
      const [y, m, d] = today.split("-").map(Number);
      const next = new Date(Date.UTC(y, m - 1, d + days));
      return next.toISOString().slice(0, 10);
    };
    const quick = (label, days) => el("button", {
      type: "button", class: "button button-secondary", disabled: state.busy,
      onclick: () => patch({ nextFollowUp: plusDays(days) }, `Follow up on ${shortDate(plusDays(days))}.`)
    }, label);
    const step = el("textarea", { class: "form-control wk-textarea", rows: "2", maxlength: "2000", "aria-label": "Next step", placeholder: "e.g. Send a thank-you, ask about a referral" });
    step.value = contact.nextStep || "";
    const done = el("input", { type: "checkbox", class: "wk-check", checked: contact.nextStepDone, "aria-label": "Next step done" });
    done.addEventListener("change", () => patch({ nextStepDone: done.checked }, done.checked ? "Next step done." : "Next step reopened."));
    const saveStep = el("button", { type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => patch({ nextStep: step.value }, "Next step saved.") }, "Save next step");
    return el("section", { class: "card wk-follow-card" },
      el("h3", { class: "wk-card-title" }, "Next follow-up"),
      el("div", { class: "wk-date-row" }, date,
        contact.nextFollowUp ? el("button", { type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => patch({ nextFollowUp: null }, "Follow-up cleared.") }, "Clear") : null),
      el("div", { class: "wk-quick" }, quick("In 3 days", 3), quick("In 1 week", 7), quick("In 2 weeks", 14)),
      el("p", { class: "muted wk-hint" }, "It shows on Home when it's due, in red once it's overdue."),
      el("h3", { class: "wk-card-title" }, "Next step"),
      step,
      el("div", { class: "wk-step-row" },
        el("label", { class: "wk-check-label" }, done, el("span", {}, "Done")),
        saveStep));
  }

  function kindPicker(selected, name) {
    return el("div", { class: "wk-kinds", role: "radiogroup", "aria-label": "Kind" },
      KINDS.map(([key, label]) => el("label", { class: "wk-kind" },
        el("input", { type: "radio", name, value: key, checked: key === selected }),
        el("span", {}, label))));
  }

  function logForm() {
    const date = el("input", { type: "date", class: "form-control", value: today, max: today, required: true, "aria-label": "Date" });
    const note = el("textarea", { class: "form-control wk-textarea", rows: "2", maxlength: "4000", placeholder: "What did you talk about?", "aria-label": "Note" });
    const name = `wk-kind-${Math.random().toString(36).slice(2, 8)}`;
    const form = el("form", { class: "wk-log-form" },
      kindPicker("message", name),
      note,
      el("div", { class: "wk-date-row" }, date,
        el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, icon("plus"), "Add to log")));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const kind = form.querySelector(`input[name="${name}"]:checked`)?.value;
      run(() => api.post(`${API}/contacts/${id}/interactions`, { date: date.value, kind, note: note.value }), "Added to the log. Last contacted is updated.");
    });
    return form;
  }

  function entryRow(entry) {
    if (state.confirmEntry === entry.id) {
      return el("li", { class: "wk-entry" },
        el("p", {}, "Delete this entry from the log?"),
        el("div", { class: "wk-row-buttons" },
          el("button", {
            type: "button", class: "button button-danger", disabled: state.busy,
            onclick: () => { state.confirmEntry = null; run(() => api.delete(`${API}/interactions/${entry.id}`), "Entry deleted."); }
          }, "Delete"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirmEntry = null; draw(); } }, "Cancel")));
    }
    if (state.editEntry === entry.id) {
      const date = el("input", { type: "date", class: "form-control", value: entry.date, max: today, "aria-label": "Date" });
      const note = el("textarea", { class: "form-control wk-textarea", rows: "3", maxlength: "4000", "aria-label": "Note" });
      note.value = entry.note;
      const name = `wk-edit-${entry.id}`;
      const form = el("form", { class: "wk-log-form" },
        entry.kind === "sheet" ? null : kindPicker(entry.kind, name),
        note,
        el("div", { class: "wk-date-row" }, date),
        el("div", { class: "wk-row-buttons" },
          el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Save"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editEntry = null; draw(); } }, "Cancel"),
          el("button", { type: "button", class: "button button-secondary wk-danger-text", onclick: () => { state.editEntry = null; state.confirmEntry = entry.id; draw(); } }, icon("trash"), "Delete")));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const kind = form.querySelector(`input[name="${name}"]:checked`)?.value;
        state.editEntry = null;
        run(() => api.patch(`${API}/interactions/${entry.id}`, { date: date.value, note: note.value, ...(kind ? { kind } : {}) }), "Saved.");
      });
      return el("li", { class: "wk-entry" }, form);
    }
    return el("li", { class: "wk-entry" },
      el("div", { class: "wk-entry-line" },
        el("div", { class: "wk-entry-copy" },
          el("span", { class: "wk-entry-meta" }, `${shortDate(entry.date)} · ${kindLabel(entry.kind)}`),
          entry.note ? el("span", { class: "wk-entry-note" }, entry.note) : null),
        el("button", {
          type: "button", class: "wk-icon-button", "aria-label": `Edit the ${shortDate(entry.date)} entry`,
          onclick: () => { state.editEntry = entry.id; state.confirmEntry = null; draw(); }
        }, icon("edit"))));
  }

  function draw() {
    if (disposed || !state.data) return;
    const { contact, interactions } = state.data;
    setTitle(contact.name);
    setChildren(page,
      header(contact),
      followUpCard(contact),
      el("section", { class: "card wk-log" },
        el("h3", { class: "wk-card-title" }, "Interaction log"),
        logForm(),
        interactions.length
          ? el("ul", { class: "wk-entries" }, interactions.map(entryRow))
          : el("p", { class: "muted" }, "Nothing logged yet. Add a note each time you talk.")),
      workNotesCard(contact, state.data.workNotes || []),
      state.data.applications.length ? el("section", { class: "card wk-log" },
        el("h3", { class: "wk-card-title" }, "Applications"),
        el("ul", { class: "wk-entries" }, state.data.applications.map((app) => el("li", { class: "wk-entry" },
          el("a", { class: "wk-entry-copy wk-linked-name", href: `${BASE}/applications/${app.id}` },
            el("strong", {}, `${app.role} at ${app.company}`),
            el("span", { class: "muted wk-hint" }, [app.statusLabel, contactRoleLabel(app.involvement)].filter(Boolean).join(" · "))))))) : null,
      el("section", { class: "card wk-details" },
        el("div", { class: "wk-details-head" },
          el("h3", { class: "wk-card-title" }, "Details"),
          state.editing ? null : el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editing = true; draw(); } }, icon("edit"), "Edit")),
        state.editing
          ? detailsForm(contact, {
            suggestions: state.data.companySuggestions,
            busy: state.busy,
            submitLabel: "Save",
            onCancel: () => { state.editing = false; draw(); },
            onSubmit: (body) => { state.editing = false; patch(body, "Saved."); }
          })
          : el("dl", { class: "wk-dl" },
            [["Stage", stageLabel(contact.stage)], ["Company", contact.company], ["Role", contact.role],
              ["How you met", contact.connectedVia], ["Email", contact.email], ["Notes", contact.notes]]
              .filter(([, value]) => value)
              .flatMap(([label, value]) => [el("dt", {}, label), el("dd", {}, value)]))));
  }

  await load();
  return () => { disposed = true; toast.hide(); };
}
