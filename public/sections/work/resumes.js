// Make resume: paste a job description (or start from an application) and Claude
// picks what fits from the portfolio; below, every saved resume, to open or download.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { API, BASE, createToast, errorBox, field, loading, setChildren, shortDate } from "./common.js";

const LIST = `${BASE}/resumes`;
export const pdfUrl = (id) => `${API}/resumes/${id}/pdf`;

export function downloadPdf(id) {
  const link = el("a", { href: pdfUrl(id), download: "" });
  document.body.append(link);
  link.click();
  link.remove();
}

export function resumeStatus(resume) {
  if (!resume.pdfMadeAt) return "Draft, no PDF yet";
  return `PDF made ${shortDate(resume.pdfMadeAt.slice(0, 10))}${resume.changedSincePdf ? " · changed since" : ""}`;
}

export async function render(root, { api, setTitle, setBack, navigate }) {
  const params = new URL(window.location.href).searchParams;
  const fromApp = params.get("application");
  setTitle("Make resume");
  setBack(fromApp ? `${BASE}/applications/${fromApp}` : BASE, fromApp ? "Back to the application" : "Back to Work");
  const toast = createToast();
  const page = el("div", { class: "wk-page wk-resumes" }, loading());
  root.append(page, toast.node);
  const state = { setup: null, apps: [], resumes: [], busy: false, confirm: null, description: "", appId: fromApp || "" };
  let disposed = false;

  try {
    const [setupInfo, apps, resumes] = await Promise.all([
      api.get(`${API}/resume-setup`),
      api.get(`${API}/applications`),
      api.get(`${API}/resumes`)
    ]);
    state.setup = setupInfo;
    state.apps = apps.applications;
    state.resumes = resumes.resumes;
  } catch (error) {
    setChildren(page, errorBox(error));
    return () => toast.hide();
  }

  async function descriptionOf(appId) {
    if (!appId) return "";
    try { return (await api.get(`${API}/applications/${appId}`)).application.description || ""; } catch { return ""; }
  }
  if (state.appId) state.description = await descriptionOf(state.appId);

  async function make() {
    if (state.busy) return;
    if (!state.description.trim() && !state.appId) { toast.show("Paste the job description first.", { error: true }); return; }
    state.busy = true;
    draw();
    try {
      const result = await api.post(`${API}/resumes`, { jobDescription: state.description, applicationId: state.appId || null });
      try { sessionStorage.setItem(`work.resume.notes.${result.resume.id}`, JSON.stringify(result.notes)); } catch { /* private mode */ }
      navigate(`${LIST}/${result.resume.id}`);
    } catch (error) {
      state.busy = false;
      toast.show([error.message, ...(error.data?.problems || [])].join(" "), { error: true, ms: 10000 });
      draw();
    }
  }

  function setupNotice() {
    const { portfolio, claude } = state.setup;
    if (!portfolio.ok) {
      return el("section", { class: "card wk-form" },
        el("p", { class: "wk-hint wk-danger-text", role: "alert" }, portfolio.error),
        portfolio.problems?.length ? el("ul", { class: "wk-list wk-hint" }, portfolio.problems.map((p) => el("li", {}, p))) : null);
    }
    return el("p", { class: `card wk-hint${portfolio.source === "sample" ? " wk-warn" : " muted"}` },
      portfolio.source === "sample"
        ? "Using the sample portfolio in data/portfolio-sample.json until PORTFOLIO_API_URL is set. Its content is made up."
        : `Using your portfolio (${portfolio.counts.experience} experience, ${portfolio.counts.projects} projects, ${portfolio.counts.skills} skills).`,
      claude ? null : " Claude isn't set up on the server, so everything is included for you to trim.");
  }

  function makeForm() {
    const app = el("select", { class: "form-control" },
      el("option", { value: "" }, "None"),
      state.apps.map((a) => el("option", { value: a.id, selected: a.id === state.appId }, `${a.role} at ${a.company}`)));
    const text = el("textarea", { class: "form-control wk-textarea", rows: "8", maxlength: "50000", placeholder: "Paste the job description" });
    text.value = state.description;
    text.addEventListener("input", () => { state.description = text.value; });
    app.addEventListener("change", async () => {
      state.appId = app.value;
      const description = await descriptionOf(app.value);
      if (description && !state.description.trim()) { state.description = description; text.value = description; }
    });
    const form = el("form", { class: "wk-form" },
      field("For application (optional)", app, "Its job description fills in when the box is empty, and the resume is saved with it."),
      field("Job description", text),
      el("button", { type: "submit", class: "button button-primary", disabled: state.busy || !state.setup.portfolio.ok },
        icon("sparkle"), state.busy ? "Picking what fits… (up to a minute)" : "Pick what fits"),
      el("p", { class: "muted wk-hint" }, "Only facts from your portfolio are used. You check and edit everything before the PDF is made."));
    form.addEventListener("submit", (event) => { event.preventDefault(); make(); });
    return el("section", { class: "card" }, form);
  }

  function savedList() {
    if (!state.resumes.length) return null;
    return el("section", { class: "card wk-log" },
      el("h2", { class: "wk-card-title" }, "Saved resumes"),
      el("ul", { class: "wk-entries" }, state.resumes.map((resume) => el("li", { class: "wk-entry" },
        state.confirm === resume.id
          ? el("div", { class: "wk-form" },
            el("p", {}, `Delete “${resume.title}” and its PDF?`),
            el("div", { class: "wk-row-buttons" },
              el("button", {
                type: "button", class: "button button-danger", onclick: async () => {
                  try {
                    await api.delete(`${API}/resumes/${resume.id}`);
                    state.resumes = state.resumes.filter((r) => r.id !== resume.id);
                    toast.show("Resume deleted.");
                  } catch (error) { toast.show(error.message, { error: true }); }
                  state.confirm = null;
                  draw();
                }
              }, "Delete"),
              el("button", { type: "button", class: "button button-secondary", onclick: () => { state.confirm = null; draw(); } }, "Cancel")))
          : el("div", { class: "wk-entry-line wk-linked" },
            el("a", { class: "wk-entry-copy wk-linked-name", href: `${LIST}/${resume.id}` },
              el("strong", {}, resume.title),
              el("span", { class: "muted wk-hint" }, [resume.application ? `${resume.application.role} at ${resume.application.company}` : null, resumeStatus(resume)].filter(Boolean).join(" · "))),
            resume.pdfMadeAt ? el("button", { type: "button", class: "wk-icon-button", "aria-label": `Download ${resume.title}`, onclick: () => downloadPdf(resume.id) }, icon("download")) : null,
            el("button", { type: "button", class: "wk-icon-button", "aria-label": `Delete ${resume.title}`, onclick: () => { state.confirm = resume.id; draw(); } }, icon("trash")))))));
  }

  function draw() {
    if (disposed) return;
    setChildren(page, setupNotice(), makeForm(), savedList());
  }

  draw();
  return () => { disposed = true; toast.hide(); };
}
