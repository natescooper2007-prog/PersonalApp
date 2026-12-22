// One person's note: their name, the note (saves as you type) and the contact it
// belongs to. Linked by name on its own; otherwise pick, link by hand, or unlink.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createAutosave, createToast, errorBox, loading, setChildren } from "./common.js";

const LIST = `${BASE}/notes`;

export async function render(root, { api, setTitle, setBack, navigate }, [id]) {
  setBack(LIST, "Back to notes");
  const toast = createToast();
  const page = el("div", { class: "wk-page wk-notes" }, loading());
  root.append(page, toast.node);
  const state = { data: null, renaming: false, picking: false, confirmDelete: false, busy: false };
  let autosave = null;
  let disposed = false;

  const body = el("textarea", { class: "form-control wk-textarea wk-note-body", rows: "14", maxlength: "50000", "aria-label": "Note" });
  const bodyCard = el("section", { class: "card wk-note-card" });

  async function load() {
    try {
      state.data = await api.get(`${API}/notes/${id}`);
      body.value = state.data.note.body;
      autosave = createAutosave(body, async (value) => { await api.patch(`${API}/notes/${id}`, { body: value }); });
      draw();
    } catch (error) {
      setChildren(page, errorBox(error));
    }
  }

  async function patch(changes, message) {
    if (state.busy) return;
    state.busy = true;
    draw();
    try {
      await autosave.flush();
      const next = await api.patch(`${API}/notes/${id}`, changes);
      state.data = next;
      state.renaming = false;
      state.picking = false;
      if (message) toast.show(message(next));
    } catch (error) {
      toast.show(error.message, { error: true, ms: 7000 });
    } finally {
      state.busy = false;
      draw();
    }
  }

  async function remove() {
    state.busy = true;
    draw();
    try {
      autosave.dispose();
      autosave = null;
      await api.delete(`${API}/notes/${id}`);
      navigate(LIST);
    } catch (error) {
      state.busy = false;
      toast.show(error.message, { error: true });
      draw();
    }
  }

  const contactLabel = (contact) => (contact.company ? `${contact.name} (${contact.company})` : contact.name);

  function linkCard() {
    const { note, candidates, takenBy, contacts } = state.data;
    const items = [el("h3", { class: "wk-card-title" }, "Contact")];
    if (note.contact) {
      items.push(
        el("a", { class: "wk-linked-name", href: `${BASE}/contacts/${note.contact.id}` },
          el("strong", {}, contactLabel(note.contact)),
          el("span", { class: "muted wk-hint" }, note.linkedBy === "user" ? "Linked by you. This note shows on their page." : "Linked by name. This note shows on their page.")),
        el("button", { type: "button", class: "button button-secondary", disabled: state.busy,
          onclick: () => patch({ contactId: null }, () => "Unlinked. It won't link again by itself.") }, "Unlink"));
      return el("section", { class: "card wk-note-card" }, items);
    }
    if (candidates.length) {
      items.push(el("p", { class: "wk-hint" }, candidates.length > 1 ? `More than one contact fits “${note.title}”. Which one?` : `Link to ${contactLabel(candidates[0])}?`));
      items.push(el("div", { class: "wk-note-choices" }, candidates.map((contact) => el("button", {
        type: "button", class: "button button-secondary", disabled: state.busy,
        onclick: () => patch({ contactId: contact.id }, (next) => `Linked to ${next.note.contact.name}.`)
      }, contactLabel(contact)))));
    } else if (takenBy) {
      items.push(el("p", { class: "wk-hint" }, `${takenBy.contact.name} already has a note: `, el("a", { href: `${LIST}/${takenBy.note.id}` }, takenBy.note.title), "."));
    } else {
      items.push(el("p", { class: "muted wk-hint" }, note.linkedBy === "none"
        ? "Not linked (you unlinked it)."
        : "No contact with this name. It links by itself if you add one."));
    }
    if (state.picking) {
      const select = el("select", { class: "form-control", "aria-label": "Contact" },
        el("option", { value: "" }, "Choose a contact…"),
        contacts.map((contact) => el("option", { value: contact.id }, contactLabel(contact))));
      const form = el("form", { class: "wk-note-new" }, select,
        el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Link"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.picking = false; draw(); } }, "Cancel"));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (select.value) patch({ contactId: select.value }, (next) => `Linked to ${next.note.contact.name}.`);
      });
      items.push(form);
    } else if (contacts.length) {
      items.push(el("button", { type: "button", class: "button button-secondary", onclick: () => { state.picking = true; draw(); } }, icon("link"), "Link to a contact…"));
    }
    return el("section", { class: "card wk-note-card" }, items);
  }

  function header() {
    const { note } = state.data;
    if (state.renaming) {
      const input = el("input", { class: "form-control", value: note.title, maxlength: "200", "aria-label": "Person's name", autocomplete: "off" });
      const form = el("form", { class: "wk-note-new" }, input,
        el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Save"),
        el("button", { type: "button", class: "button button-secondary", onclick: () => { state.renaming = false; draw(); } }, "Cancel"));
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        patch({ title: input.value }, () => "Renamed.");
      });
      queueMicrotask(() => input.focus());
      return el("section", { class: "card wk-note-card" }, form);
    }
    return null;
  }

  function draw() {
    if (disposed || !state.data) return;
    const { note } = state.data;
    setTitle(note.title);
    setChildren(bodyCard,
      el("div", { class: "wk-note-title-row" }, el("h2", { class: "wk-card-title" }, "Note"), autosave.status),
      body);
    setChildren(page,
      header(),
      bodyCard,
      linkCard(),
      el("div", { class: "wk-note-actions" },
        state.renaming ? null : el("button", { type: "button", class: "button button-secondary", disabled: state.busy, onclick: () => { state.renaming = true; draw(); } }, icon("edit"), "Rename"),
        state.confirmDelete
          ? el("span", { class: "wk-note-confirm" },
            el("button", { type: "button", class: "button button-secondary wk-danger-text", disabled: state.busy, onclick: remove }, icon("trash"), "Delete this note"),
            el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirmDelete = false; draw(); } }, "Keep it"))
          : el("button", { type: "button", class: "button button-secondary wk-danger-text", onclick: () => { state.confirmDelete = true; draw(); } }, icon("trash"), "Delete")));
  }

  await load();
  return () => {
    disposed = true;
    autosave?.dispose();
    toast.hide();
  };
}
