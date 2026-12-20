// Quick add: paste a posting link or the description, Claude (and the page's
// own job data) fill in a draft, and nothing is saved until you review it.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createToast, field, setChildren } from "./common.js";
import { applicationForm } from "./application-form.js";

const LIST = `${BASE}/applications`;

export async function render(root, { api, setTitle, setBack, navigate, session }) {
  setTitle("Add application");
  setBack(LIST, "Back to Applications");
  const toast = createToast();
  const page = el("div", { class: "wk-page wk-app-new" });
  root.append(page, toast.node);
  const state = { step: "paste", draft: {}, filledBy: {}, notes: [], busy: false, companies: [], claude: true, url: "", text: "" };
  let disposed = false;

  api.get(`${API}/applications`).then((data) => {
    state.companies = data.companies;
    state.claude = data.quickAdd.claude;
    if (!disposed && state.step === "paste") draw();
  }).catch(() => { /* optional */ });

  async function extract() {
    if (state.busy) return;
    if (!state.url.trim() && !state.text.trim()) { toast.show("Paste a link or the job description first.", { error: true }); return; }
    state.busy = true;
    draw();
    try {
      const result = await api.post(`${API}/applications/extract`, { url: state.url.trim() || undefined, text: state.text.trim() || undefined });
      state.draft = result.draft;
      state.filledBy = result.filledBy;
      state.notes = result.notes;
      state.step = "review";
    } catch (error) {
      toast.show(error.message, { error: true, ms: 8000 });
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  async function save(body) {
    if (state.busy) return;
    state.busy = true;
    try {
      const result = await api.post(`${API}/applications`, body);
      navigate(`${LIST}/${result.application.id}`, { replace: true });
    } catch (error) {
      state.busy = false;
      toast.show(error.message, { error: true });
    }
  }

  function pasteStep() {
    const url = el("input", {
      type: "url", class: "form-control", inputmode: "url", value: state.url, placeholder: "https://…", maxlength: "2000", autocomplete: "off"
    });
    url.addEventListener("input", () => { state.url = url.value; });
    const text = el("textarea", { class: "form-control wk-textarea", rows: "6", maxlength: "50000", placeholder: "…or paste the whole job description" });
    text.value = state.text;
    text.addEventListener("input", () => { state.text = text.value; });
    const form = el("form", { class: "wk-form" },
      field("Posting link", url),
      field("Job description", text, "Some sites (LinkedIn, Workday) need you to sign in, so their pages can't be read. Paste the description instead."),
      el("div", { class: "wk-row-buttons" },
        el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, icon("sparkle"), state.busy ? "Reading the posting…" : "Fill in the details"),
        el("button", {
          type: "button", class: "button button-secondary", disabled: state.busy,
          onclick: () => { state.draft = { postingUrl: state.url.trim(), description: state.text.trim() }; state.filledBy = {}; state.notes = []; state.step = "review"; draw(); }
        }, "Fill in by hand")),
      state.claude ? null : el("p", { class: "muted wk-hint" }, "Claude isn't set up on the server, so only what the page itself lists gets filled in."));
    form.addEventListener("submit", (event) => { event.preventDefault(); extract(); });
    return el("section", { class: "card wk-quick-add" },
      el("h2", { class: "wk-card-title" }, "Paste a job posting"),
      el("p", { class: "muted wk-hint" }, "The company, role, location and more get filled in. You check everything before it's saved."),
      form);
  }

  function reviewStep() {
    const filled = Object.keys(state.filledBy).length;
    return el("section", { class: "card wk-quick-add" },
      el("div", { class: "wk-details-head" },
        el("h2", { class: "wk-card-title" }, filled ? "Check the details" : "Details"),
        el("button", { type: "button", class: "wk-text-button", onclick: () => { state.step = "paste"; draw(); } }, "Start over")),
      state.notes.map((note) => el("p", { class: "wk-hint wk-warn", role: "status" }, note)),
      filled ? el("p", { class: "muted wk-hint" }, "Fields marked by Claude are its reading of the posting. Fix anything that's wrong.") : null,
      applicationForm(state.draft, {
        companies: state.companies,
        filledBy: state.filledBy,
        busy: state.busy,
        isNew: true,
        today: session.today.date,
        submitLabel: "Save application",
        onCancel: () => navigate(LIST),
        onSubmit: save
      }));
  }

  function draw() {
    if (disposed) return;
    setChildren(page, state.step === "paste" ? pasteStep() : reviewStep());
  }

  draw();
  return () => { disposed = true; toast.hide(); };
}
