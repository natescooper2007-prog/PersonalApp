// One application: status, dates (closing date, interviews), linked contacts,
// notes and a timeline of every change, the job description and the details.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import {
  API, BASE, CONTACT_ROLES, DATE_KINDS, STATUSES, createToast, dateKindLabel, errorBox, field, loading,
  setChildren, shortDate, statusChip, statusLabel, workModeLabel
} from "./common.js";
import { applicationForm } from "./application-form.js";
import { downloadPdf, resumeStatus } from "./resumes.js";

const LIST = `${BASE}/applications`;

export async function render(root, { api, setTitle, setBack, navigate, session }, [id]) {
  if (id === "new") return (await import("./application-new.js")).render(root, { api, setTitle, setBack, navigate, session });
  setBack(LIST, "Back to Applications");
  const toast = createToast();
  const page = el("div", { class: "wk-page wk-app" }, loading());
  root.append(page, toast.node);
  const today = session.today.date;
  const state = { data: null, busy: false, editing: false, confirmDelete: false, linking: false, contacts: null, addingDate: false, accounts: [], resumes: [] };
  let disposed = false;

  async function load() {
    try {
      const [data, accounts, resumes] = await Promise.all([
        api.get(`${API}/applications/${id}`),
        api.get(`${API}/accounts`).catch(() => ({ accounts: [] })),
        api.get(`${API}/resumes?applicationId=${encodeURIComponent(id)}`).catch(() => ({ resumes: [] }))
      ]);
      state.data = data;
      state.resumes = resumes.resumes;
      state.accounts = accounts.accounts.filter((account) => account.application?.id === id);
    } catch (error) {
      setChildren(page, errorBox(error));
      return;
    }
    if (!disposed) draw();
  }

  async function run(action, success) {
    if (state.busy) return null;
    state.busy = true;
    draw();
    try {
      const result = await action();
      if (result?.application) state.data = result;
      if (success) toast.show(success);
      return result;
    } catch (error) {
      toast.show(error.message, { error: true });
      if (error.status === 404) await load();
      return null;
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }
  const patch = (body, success) => run(() => api.patch(`${API}/applications/${id}`, body), success);

  function header(app) {
    const place = [app.location, workModeLabel(app.workMode)].filter(Boolean).join(" · ");
    return el("section", { class: "card wk-head" },
      el("h2", { class: "wk-head-name" }, app.role),
      el("p", { class: "wk-head-sub" }, app.company),
      place ? el("p", { class: "muted wk-head-via" }, place) : null,
      el("div", { class: "wk-card-meta" },
        statusChip(app.status),
        app.appliedOn ? el("span", { class: "wk-card-last" }, `Applied ${shortDate(app.appliedOn)}`) : null,
        app.salary ? el("span", { class: "wk-card-last" }, app.salary) : null),
      el("div", { class: "wk-status-pick", role: "group", "aria-label": "Status" },
        STATUSES.map(([key, label]) => el("button", {
          type: "button", class: `button button-secondary${key === app.status ? " active" : ""}`, "aria-pressed": String(key === app.status),
          disabled: state.busy, onclick: () => { if (key !== app.status) patch({ status: key }, `Status: ${label}.`); }
        }, label))),
      app.inSheet === false ? el("div", { class: "wk-notice" },
        el("p", { class: "wk-hint wk-warn" }, "Its row was deleted from the Applications tab, so it's only in the app now."),
        el("button", { type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => run(() => api.post(`${API}/applications/${id}/put-back`), "Put back in the sheet.") }, icon("sync"), "Put back in the sheet")) : null,
      ["applied", "assessment"].includes(app.status) && state.data.settings.noResponseDays
        ? el("p", { class: "muted wk-hint" }, `Becomes “No response” after ${state.data.settings.noResponseDays} days without an update, unless a date is still ahead.`)
        : null,
      app.postingUrl ? el("div", { class: "wk-row-buttons wk-links" },
        el("a", { class: "button button-secondary", href: app.postingUrl, target: "_blank", rel: "noopener" }, icon("external"), "Open the posting")) : null);
  }

  function datesCard() {
    const { dates } = state.data;
    const rows = dates.map((entry) => {
      const done = el("input", { type: "checkbox", class: "wk-check", checked: entry.done, "aria-label": `${dateKindLabel(entry.kind)} ${shortDate(entry.date)} done` });
      done.addEventListener("change", () => run(() => api.patch(`${API}/application-dates/${entry.id}`, { done: done.checked })));
      const past = entry.date < today && !entry.done;
      return el("li", { class: `wk-entry wk-date-entry${entry.done ? " is-done" : ""}${past ? " is-past" : ""}` },
        el("div", { class: "wk-entry-line" },
          el("label", { class: "wk-tick" }, done),
          el("div", { class: "wk-entry-copy" },
            el("span", { class: "wk-entry-meta" }, dateKindLabel(entry.kind)),
            el("span", {}, `${shortDate(entry.date)}${entry.time ? `, ${entry.time}` : ""}`),
            entry.note ? el("span", { class: "muted wk-hint" }, entry.note) : null),
          el("button", {
            type: "button", class: "wk-icon-button", "aria-label": `Delete ${dateKindLabel(entry.kind)} ${shortDate(entry.date)}`, disabled: state.busy,
            onclick: () => run(() => api.delete(`${API}/application-dates/${entry.id}`), "Date removed.")
          }, icon("trash"))));
    });
    let form = null;
    if (state.addingDate) {
      const kind = el("select", { class: "form-control" }, DATE_KINDS.map(([key, label]) => el("option", { value: key }, label)));
      const date = el("input", { type: "date", class: "form-control", required: true, value: today });
      const time = el("input", { type: "time", class: "form-control" });
      const note = el("input", { class: "form-control", maxlength: "500", placeholder: "e.g. Video call with the team lead", autocomplete: "off" });
      form = el("form", { class: "wk-form wk-date-form" },
        el("div", { class: "wk-two" }, field("What", kind), field("Date", date)),
        el("div", { class: "wk-two" }, field("Time (optional)", time), field("Note", note)),
        el("div", { class: "wk-row-buttons" },
          el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Add date"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.addingDate = false; draw(); } }, "Cancel")));
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const ok = await run(() => api.post(`${API}/applications/${id}/dates`, { kind: kind.value, date: date.value, time: time.value || null, note: note.value }), "Date added. It shows on Home in the last 2 weeks.");
        if (ok) { state.addingDate = false; draw(); }
      });
    }
    return el("section", { class: "card wk-log" },
      el("div", { class: "wk-details-head" },
        el("h3", { class: "wk-card-title" }, "Dates"),
        state.addingDate ? null : el("button", { type: "button", class: "button button-secondary", onclick: () => { state.addingDate = true; draw(); } }, icon("plus"), "Add")),
      form,
      rows.length ? el("ul", { class: "wk-entries" }, rows)
        : state.addingDate ? null : el("p", { class: "muted" }, "No dates yet. Add the closing date or an interview."));
  }

  async function openLinker() {
    state.linking = true;
    draw();
    if (!state.contacts) {
      try {
        state.contacts = (await api.get(`${API}/contacts`)).contacts;
      } catch (error) {
        toast.show(error.message, { error: true });
        state.linking = false;
      }
      if (!disposed) draw();
    }
  }

  function contactsCard() {
    const { contacts, application } = state.data;
    const rows = contacts.map((contact) => {
      const role = el("select", { class: "form-control wk-role-select", "aria-label": `How ${contact.name} is involved` },
        CONTACT_ROLES.map(([key, label]) => el("option", { value: key, selected: key === contact.role }, label)));
      role.addEventListener("change", () => run(() => api.put(`${API}/applications/${id}/contacts/${contact.id}`, { role: role.value }), "Saved."));
      return el("li", { class: "wk-entry" },
        el("div", { class: "wk-entry-line wk-linked" },
          el("a", { class: "wk-entry-copy wk-linked-name", href: `${BASE}/contacts/${contact.id}` },
            el("strong", {}, contact.name),
            [contact.job, contact.company].some(Boolean) ? el("span", { class: "muted wk-hint" }, [contact.job, contact.company].filter(Boolean).join(" · ")) : null),
          role,
          el("button", {
            type: "button", class: "wk-icon-button", "aria-label": `Unlink ${contact.name}`, disabled: state.busy,
            onclick: () => run(() => api.delete(`${API}/applications/${id}/contacts/${contact.id}`), `${contact.name} unlinked.`)
          }, icon("trash"))));
    });
    let picker = null;
    if (state.linking) {
      if (!state.contacts) picker = loading("Loading contacts…");
      else {
        const linked = new Set(contacts.map((c) => c.id));
        const available = state.contacts.filter((c) => !linked.has(c.id))
          .sort((a, b) => Number(b.company === application.company) - Number(a.company === application.company) || a.name.localeCompare(b.name));
        const who = el("select", { class: "form-control", required: true },
          el("option", { value: "" }, available.length ? "Pick a contact" : "No other contacts"),
          available.map((c) => el("option", { value: c.id }, c.company ? `${c.name} (${c.company})` : c.name)));
        const role = el("select", { class: "form-control" }, CONTACT_ROLES.map(([key, label]) => el("option", { value: key }, label)));
        picker = el("form", { class: "wk-form" },
          el("div", { class: "wk-two" }, field("Contact", who, "People at this company are listed first."), field("Their part", role)),
          el("div", { class: "wk-row-buttons" },
            el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Link contact"),
            el("button", { type: "button", class: "button button-secondary", onclick: () => { state.linking = false; draw(); } }, "Cancel")));
        picker.addEventListener("submit", async (event) => {
          event.preventDefault();
          if (!who.value) { who.focus(); return; }
          const ok = await run(() => api.put(`${API}/applications/${id}/contacts/${who.value}`, { role: role.value }), "Contact linked.");
          if (ok) { state.linking = false; draw(); }
        });
      }
    }
    return el("section", { class: "card wk-log" },
      el("div", { class: "wk-details-head" },
        el("h3", { class: "wk-card-title" }, "People"),
        state.linking ? null : el("button", { type: "button", class: "button button-secondary", onclick: openLinker }, icon("people"), "Link")),
      picker,
      rows.length ? el("ul", { class: "wk-entries" }, rows)
        : state.linking ? null : el("p", { class: "muted" }, "Link who referred you, the recruiter or your interviewers from Networking."));
  }

  // Tailored resumes made for this application.
  function resumesCard() {
    return el("section", { class: "card wk-log" },
      el("div", { class: "wk-details-head" },
        el("h3", { class: "wk-card-title" }, "Resume"),
        el("a", { class: "button button-secondary", href: `${BASE}/resumes?application=${encodeURIComponent(id)}` }, icon("sparkle"), "Tailor resume")),
      state.resumes.length
        ? el("ul", { class: "wk-entries" }, state.resumes.map((resume) => el("li", { class: "wk-entry" },
          el("div", { class: "wk-entry-line wk-linked" },
            el("a", { class: "wk-entry-copy wk-linked-name", href: `${BASE}/resumes/${resume.id}` },
              el("strong", {}, resume.title),
              el("span", { class: "muted wk-hint" }, resumeStatus(resume))),
            resume.pdfMadeAt ? el("button", { type: "button", class: "wk-icon-button", "aria-label": `Download ${resume.title}`, onclick: () => downloadPdf(resume.id) }, icon("download")) : null))))
        : el("p", { class: "muted" }, state.data.application.description ? "Make a one-page resume tailored to this job description." : "Add the job description (Edit, below) to tailor a resume to it."));
  }

  // Logins made for this application; passwords are on the Accounts pages.
  function accountsCard() {
    return el("section", { class: "card wk-log" },
      el("div", { class: "wk-details-head" },
        el("h3", { class: "wk-card-title" }, "Login"),
        el("a", { class: "button button-secondary", href: `${BASE}/accounts/new?application=${encodeURIComponent(id)}` }, icon("plus"), "Save login")),
      state.accounts.length
        ? el("ul", { class: "wk-entries" }, state.accounts.map((account) => el("li", { class: "wk-entry" },
          el("a", { class: "wk-entry-copy wk-linked-name", href: `${BASE}/accounts/${account.id}` },
            el("strong", {}, account.site),
            el("span", { class: "muted wk-hint" }, [account.username, account.hasPassword ? "password saved" : "no password"].filter(Boolean).join(" · "))))))
        : el("p", { class: "muted" }, "Had to make an account to apply? Save the login here."));
  }

  function activityText(entry) {
    if (entry.kind === "created") return `Added as ${statusLabel(entry.to)}${entry.note ? ` (${entry.note.toLowerCase()})` : ""}`;
    if (entry.kind === "status") return `${statusLabel(entry.from)} → ${statusLabel(entry.to)}${entry.note ? ` (${entry.note.toLowerCase()})` : ""}`;
    if (entry.kind === "auto_no_response") return `${statusLabel(entry.from)} → No response (${entry.note || "no update"})`;
    return null;
  }

  function timelineCard() {
    const note = el("textarea", { class: "form-control wk-textarea", rows: "2", maxlength: "4000", placeholder: "e.g. Recruiter said 2 rounds, hear back in a week", "aria-label": "Note" });
    const form = el("form", { class: "wk-log-form" }, note,
      el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, icon("plus"), "Add note"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!note.value.trim()) { note.focus(); return; }
      run(() => api.post(`${API}/applications/${id}/notes`, { note: note.value }), "Note added.");
    });
    return el("section", { class: "card wk-log" },
      el("h3", { class: "wk-card-title" }, "Notes and history"),
      form,
      el("ul", { class: "wk-entries" }, state.data.activity.map((entry) => el("li", { class: "wk-entry" },
        el("div", { class: "wk-entry-line" },
          el("div", { class: "wk-entry-copy" },
            el("span", { class: "wk-entry-meta" }, shortDate(entry.date)),
            el("span", { class: entry.kind === "note" ? "wk-entry-note" : "muted" }, entry.kind === "note" ? entry.note : activityText(entry))),
          entry.kind === "note" ? el("button", {
            type: "button", class: "wk-icon-button", "aria-label": `Delete the ${shortDate(entry.date)} note`, disabled: state.busy,
            onclick: () => run(() => api.delete(`${API}/application-activity/${entry.id}`), "Note deleted.")
          }, icon("trash")) : null)))));
  }

  function descriptionCard(app) {
    if (!app.description) return null;
    return el("details", { class: "card wk-description" },
      el("summary", { class: "wk-summary" }, "Job description"),
      el("div", { class: "wk-description-text" }, app.description));
  }

  function detailsCard(app) {
    if (state.confirmDelete) {
      return el("section", { class: "card wk-details" },
        el("p", {}, `Delete ${app.role} at ${app.company}? Its dates, notes and links go too. Its row in the sheet stays, marked “Deleted in app”.`),
        el("div", { class: "wk-row-buttons" },
          el("button", {
            type: "button", class: "button button-danger", disabled: state.busy,
            onclick: async () => {
              try {
                await api.delete(`${API}/applications/${id}`);
                navigate(LIST, { replace: true });
              } catch (error) {
                toast.show(error.message, { error: true });
              }
            }
          }, icon("trash"), "Delete"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirmDelete = false; draw(); } }, "Cancel")));
    }
    return el("section", { class: "card wk-details" },
      el("div", { class: "wk-details-head" },
        el("h3", { class: "wk-card-title" }, "Details"),
        state.editing ? null : el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editing = true; draw(); } }, icon("edit"), "Edit")),
      state.editing
        ? applicationForm(app, {
          busy: state.busy,
          isNew: false,
          today,
          submitLabel: "Save",
          onCancel: () => { state.editing = false; draw(); },
          onSubmit: (body) => { state.editing = false; patch(body, "Saved."); }
        })
        : el("dl", { class: "wk-dl" },
          [["Status", statusLabel(app.status)], ["Company", app.company], ["Role", app.role], ["Location", app.location],
            ["Work mode", workModeLabel(app.workMode)], ["Applied", app.appliedOn ? shortDate(app.appliedOn) : ""], ["Salary", app.salary], ["Notes", app.notes]]
            .filter(([, value]) => value)
            .flatMap(([label, value]) => [el("dt", {}, label), el("dd", {}, value)])),
      state.editing ? null : el("button", {
        type: "button", class: "button button-secondary wk-danger-text", onclick: () => { state.confirmDelete = true; draw(); }
      }, icon("trash"), "Delete application"));
  }

  function draw() {
    if (disposed || !state.data) return;
    const { application } = state.data;
    setTitle(application.company);
    setChildren(page,
      header(application),
      datesCard(),
      contactsCard(),
      resumesCard(),
      accountsCard(),
      timelineCard(),
      descriptionCard(application),
      detailsCard(application));
  }

  await load();
  return () => { disposed = true; toast.hide(); };
}

