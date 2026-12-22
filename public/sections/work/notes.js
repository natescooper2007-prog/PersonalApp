// Work notes: the main note (question ideas, ways to talk to people) and one note
// per person. A person note named after a contact links to them by itself.
// App only: nothing here goes to the Google Sheet.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createAutosave, createToast, errorBox, loading, setChildren, shortDate } from "./common.js";

const day = (iso) => shortDate(new Date(iso).toISOString().slice(0, 10));

export async function render(root, { api, navigate, setTitle, setBack }) {
  setTitle?.("Notes");
  setBack?.(BASE, "Back to Work");
  const toast = createToast();
  const page = el("div", { class: "wk-page wk-notes" }, loading());
  root.append(page, toast.node);
  let autosave = null;

  let data;
  try {
    data = await api.get(`${API}/notes`);
  } catch (error) {
    setChildren(page, errorBox(error));
    return () => toast.hide();
  }

  const main = el("textarea", {
    class: "form-control wk-textarea wk-note-body wk-main-note", rows: "10", maxlength: "50000",
    "aria-label": "Main note", placeholder: "Questions to ask, ways to start a conversation, things to remember…"
  });
  main.value = data.main.body;
  autosave = createAutosave(main, (body) => api.put(`${API}/notes/main`, { body }));

  const listId = "wk-note-contacts";
  const name = el("input", {
    class: "form-control", name: "title", maxlength: "200", autocomplete: "off", list: listId,
    placeholder: "Who did you talk to?", "aria-label": "Person's name"
  });
  const add = el("form", { class: "wk-note-new" },
    name,
    el("datalist", { id: listId }, data.contactNames.map((value) => el("option", { value }))),
    el("button", { type: "submit", class: "button button-primary" }, icon("plus"), "Add"));
  add.addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = name.value.trim();
    if (!title) { name.focus(); return; }
    try {
      const result = await api.post(`${API}/notes`, { title });
      navigate(`${BASE}/notes/${result.note.id}`);
    } catch (error) {
      if (error.status === 409 && error.data?.noteId) {
        toast.show(error.message, { actionLabel: "Open it", onAction: () => navigate(`${BASE}/notes/${error.data.noteId}`) });
      } else {
        toast.show(error.message, { error: true });
      }
    }
  });

  const person = (note) => el("li", { class: "wk-entry" },
    el("a", { class: "wk-linked-name wk-note-link", href: `${BASE}/notes/${note.id}` },
      el("span", { class: "wk-note-head" },
        el("strong", {}, note.title),
        note.contact ? el("span", { class: "wk-tag" }, icon("people"), "Contact") : null),
      note.preview ? el("span", { class: "wk-note-preview" }, note.preview) : null,
      el("span", { class: "muted wk-hint" }, `Edited ${day(note.updatedAt)}`)));

  setChildren(page,
    el("section", { class: "card wk-note-card", "aria-labelledby": "wk-main-note-title" },
      el("div", { class: "wk-note-title-row" },
        el("h2", { id: "wk-main-note-title", class: "wk-card-title" }, "Main note"),
        autosave.status),
      el("p", { class: "muted wk-hint" }, "Question ideas and ways to talk to people. Saves as you type."),
      main),
    el("section", { class: "card wk-note-card", "aria-labelledby": "wk-people-title" },
      el("h2", { id: "wk-people-title", class: "wk-card-title" }, "People"),
      el("p", { class: "muted wk-hint" }, "One note per person. Name it after them: if they're in your contacts, it shows on their page too."),
      add,
      data.people.length
        ? el("ul", { class: "wk-entries" }, data.people.map(person))
        : el("p", { class: "muted" }, "No notes about people yet.")));

  return () => {
    autosave?.dispose();
    toast.hide();
  };
}
