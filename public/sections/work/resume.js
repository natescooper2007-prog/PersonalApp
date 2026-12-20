// The resume editor: sections, items and bullets as picked, each turned on or off and
// reordered (drag by the handle, or arrow keys on it). Bullets can be edited; the
// portfolio text each came from is shown under any changed bullet, and numbers or
// tech terms that aren't in the portfolio item are flagged. Every change is saved
// and re-checked on the server, which also says whether it fits on one page and
// returns the printed preview. Make PDF stores the PDF with the resume.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import { sortableList } from "../../js/drag-list.js";
import { API, BASE, createToast, errorBox, loading, setChildren } from "./common.js";
import { downloadPdf, resumeStatus } from "./resumes.js";

const LIST = `${BASE}/resumes`;
const SECTION_TITLES = { education: "Education", experience: "Experience", projects: "Projects", skills: "Skills", awards: "Awards", certifications: "Certifications" };
const BY_LABEL = { claude: "Reworded by Claude", you: "Edited by you" };

export async function render(root, { api, setTitle, setBack }, [id]) {
  setBack(LIST, "Back to Make resume");
  setTitle("Resume");
  const toast = createToast();
  const page = el("div", { class: "wk-page wk-resume" }, loading());
  root.append(page, toast.node);
  const state = { data: null, content: null, editing: null, saving: false, pending: false, making: false, renaming: false, notes: [] };
  let disposed = false;
  let version = 0;

  try { state.notes = JSON.parse(sessionStorage.getItem(`work.resume.notes.${id}`) || "[]"); sessionStorage.removeItem(`work.resume.notes.${id}`); } catch { /* none */ }

  try {
    adopt(await api.get(`${API}/resumes/${id}`));
  } catch (error) {
    setChildren(page, errorBox(error));
    return () => toast.hide();
  }

  function adopt(data) {
    state.data = data;
    state.content = structuredClone(data.content);
  }

  // Saves the whole content; a newer local change wins over an older answer.
  async function save() {
    if (state.saving) { state.pending = true; return; }
    state.saving = true;
    const sent = version;
    drawStatus();
    try {
      const data = await api.patch(`${API}/resumes/${id}`, { content: state.content });
      if (sent === version && !state.editing) adopt(data);
      else { state.data = { ...data, content: state.data.content }; }
      if (!disposed) { if (sent === version && !state.editing) draw(); else { drawStatus(); drawPreview(); } }
    } catch (error) {
      toast.show(error.message, { error: true });
    } finally {
      state.saving = false;
      if (state.pending) { state.pending = false; save(); } else if (!disposed) drawStatus();
    }
  }
  function change(mutate) {
    mutate(state.content);
    version += 1;
    draw();
    save();
  }

  const sectionOf = (key) => state.content.sections.find((s) => s.key === key);
  const itemOf = (itemId) => state.content.sections.flatMap((s) => s.items || []).find((i) => i.id === itemId);
  const moveIn = (array, from, to) => { const [entry] = array.splice(from, 1); array.splice(Math.max(0, Math.min(to, array.length)), 0, entry); };

  let redrawAfterDrag = false;
  const sorter = sortableList({
    isBusy: () => state.making,
    onIdle: () => { if (redrawAfterDrag) { redrawAfterDrag = false; draw(); } },
    onMove: (rowId, index, list) => reorder(list.dataset.list, rowId, index)
  });
  function reorder(listKey, rowId, index) {
    change((content) => {
      if (listKey === "sections") moveIn(content.sections, content.sections.findIndex((s) => s.key === rowId), index);
      else if (listKey.startsWith("items:")) {
        const section = content.sections.find((s) => s.key === listKey.slice(6));
        moveIn(section.items, section.items.findIndex((i) => i.id === rowId), index);
      } else if (listKey.startsWith("bullets:")) {
        const item = content.sections.flatMap((s) => s.items || []).find((i) => i.id === listKey.slice(8));
        moveIn(item.bullets, item.bullets.findIndex((b) => b.sourceId === rowId), index);
      }
    });
  }
  function handle(label, row, listKey, rowId, index) {
    const node = el("button", { type: "button", class: "wk-handle", "aria-label": `Move ${label}. Drag, or use the up and down arrow keys.` }, icon("grip"));
    node.addEventListener("pointerdown", (event) => sorter.start(event, row));
    node.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const target = index + (event.key === "ArrowUp" ? -1 : 1);
      if (target >= 0) reorder(listKey, rowId, target);
    });
    return node;
  }
  const toggle = (checked, label, onChange) => {
    const input = el("input", { type: "checkbox", class: "wk-check", checked, "aria-label": label });
    input.addEventListener("change", () => onChange(input.checked));
    return el("label", { class: "wk-tick" }, input);
  };

  // ---- Header: title, status, fit, Make PDF ----

  const statusBox = el("div", { class: "wk-box" });
  function drawStatus() {
    if (disposed) return;
    const { resume, fit } = state.data;
    const fitLine = state.saving ? el("p", { class: "muted wk-hint", role: "status" }, "Saving and checking…")
      : fit.fits ? el("p", { class: "wk-fit is-ok", role: "status" }, icon("check"), `Fits on one page (${fit.bodySize} pt text)`)
        : el("p", { class: "wk-fit is-over", role: "status" }, `About ${fit.overflowLines} line${fit.overflowLines === 1 ? "" : "s"} over one page`);
    let titleNode;
    if (state.renaming) {
      const input = el("input", { class: "form-control", value: resume.title, maxlength: "200", "aria-label": "Resume title" });
      titleNode = el("form", { class: "wk-date-row" }, input,
        el("button", { type: "submit", class: "button button-primary" }, "Save"));
      titleNode.addEventListener("submit", async (event) => {
        event.preventDefault();
        try {
          const data = await api.patch(`${API}/resumes/${id}`, { title: input.value });
          state.data = { ...data, content: state.data.content };
          state.renaming = false;
          drawStatus();
        } catch (error) { toast.show(error.message, { error: true }); }
      });
      setTimeout(() => input.focus(), 0);
    } else {
      setTitle(resume.title);
      titleNode = el("div", { class: "wk-details-head" },
        el("h2", { class: "wk-head-name" }, resume.title),
        el("button", { type: "button", class: "wk-icon-button", "aria-label": "Rename", onclick: () => { state.renaming = true; drawStatus(); } }, icon("edit")));
    }
    setChildren(statusBox, el("section", { class: "card wk-head" },
      titleNode,
      el("p", { class: "muted wk-hint" }, [
        resume.application ? `For ${resume.application.role} at ${resume.application.company}` : null,
        resume.source === "sample" ? "sample portfolio" : null,
        resumeStatus(resume)
      ].filter(Boolean).join(" · ")),
      state.notes.map((note) => el("p", { class: "wk-hint wk-warn" }, note)),
      fitLine,
      !fit.fits && fit.trim.length ? el("div", { class: "wk-trim" },
        el("p", { class: "muted wk-hint" }, "Least relevant first. Turn some off:"),
        el("ul", { class: "wk-entries" }, fit.trim.map((entry) => el("li", { class: "wk-entry wk-entry-line wk-linked" },
          el("span", { class: "wk-entry-copy wk-hint" }, entry.text),
          el("button", {
            type: "button", class: "button button-secondary wk-small-button",
            onclick: () => change(() => { const b = itemOf(entry.itemId)?.bullets.find((x) => x.sourceId === entry.sourceId); if (b) b.include = false; })
          }, "Turn off"))))) : null,
      el("div", { class: "wk-row-buttons" },
        el("button", {
          type: "button", class: "button button-primary", disabled: state.making || state.saving || !fit.fits,
          onclick: makePdf
        }, icon("check"), state.making ? "Making the PDF…" : resume.pdfMadeAt ? "Make PDF again" : "Make PDF"),
        resume.pdfMadeAt ? el("button", { type: "button", class: "button button-secondary", onclick: () => downloadPdf(id) }, icon("download"), "Download") : null),
      resume.application ? el("a", { class: "wk-text-button", href: `${BASE}/applications/${resume.application.id}` }, "Open the application") : null));
  }

  async function makePdf() {
    if (state.making) return;
    state.making = true;
    drawStatus();
    try {
      const data = await api.post(`${API}/resumes/${id}/pdf`);
      state.data = { ...data, content: state.data.content };
      downloadPdf(id);
      toast.show("PDF made and saved with this resume.");
    } catch (error) {
      toast.show(error.message, { error: true, ms: 8000 });
    } finally {
      state.making = false;
      if (!disposed) drawStatus();
    }
  }

  // ---- Editor ----

  function bulletRow(item, bullet, index) {
    const row = el("li", { class: `wk-bullet${bullet.include ? "" : " is-off"}`, "data-item-id": bullet.sourceId });
    const editing = state.editing === bullet.sourceId;
    const flags = [
      ...bullet.flags.numbers.map((n) => el("span", { class: "wk-tag is-warning" }, `${n} isn't in your portfolio`)),
      ...bullet.flags.terms.map((term) => el("span", { class: "wk-tag is-warning" }, `Check: ${term}`))
    ];
    let body;
    if (editing) {
      const text = el("textarea", { class: "form-control wk-textarea", rows: "3", maxlength: "300", "aria-label": "Bullet text" });
      text.value = bullet.text;
      setTimeout(() => text.focus(), 0);
      const done = (value) => {
        state.editing = null;
        change(() => { const b = itemOf(item.id).bullets.find((x) => x.sourceId === bullet.sourceId); b.text = value; });
      };
      body = el("div", { class: "wk-bullet-body" }, text,
        el("p", { class: "muted wk-hint" }, `From your portfolio: ${bullet.original}`),
        el("div", { class: "wk-row-buttons" },
          el("button", { type: "button", class: "button button-primary", onclick: () => done(text.value.trim() || bullet.original) }, "Done"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => done(bullet.original) }, "Use portfolio wording"),
          el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editing = null; draw(); } }, "Cancel")));
    } else {
      body = el("div", { class: "wk-bullet-body" },
        el("span", { class: "wk-bullet-text" }, bullet.text),
        bullet.by !== "portfolio" ? el("span", { class: "muted wk-hint" }, `${BY_LABEL[bullet.by] || ""}. From your portfolio: ${bullet.original}`) : null,
        flags.length ? el("span", { class: "wk-tags" }, flags) : null);
    }
    setChildren(row,
      handle("bullet", row, `bullets:${item.id}`, bullet.sourceId, index),
      toggle(bullet.include, `Include: ${bullet.text}`, (on) => change(() => { itemOf(item.id).bullets.find((b) => b.sourceId === bullet.sourceId).include = on; })),
      body,
      editing ? null : el("button", {
        type: "button", class: "wk-icon-button", "aria-label": "Edit this bullet",
        onclick: () => { state.editing = bullet.sourceId; draw(); }
      }, icon("edit")));
    return row;
  }

  function itemRow(section, item, index) {
    const label = state.data.portfolio.items[item.id] || { title: item.id, sub: "" };
    const row = el("li", { class: `wk-resume-item${item.include ? "" : " is-off"}`, "data-item-id": item.id });
    const bulletList = el("ul", { class: "wk-bullets", "data-list": `bullets:${item.id}` }, item.bullets.map((b, i) => bulletRow(item, b, i)));
    setChildren(row,
      el("div", { class: "wk-resume-item-head" },
        handle(label.title, row, `items:${section.key}`, item.id, index),
        toggle(item.include, `Include ${label.title}`, (on) => change(() => { itemOf(item.id).include = on; })),
        el("div", { class: "wk-entry-copy" },
          el("strong", {}, label.title),
          label.sub ? el("span", { class: "muted wk-hint" }, label.sub) : null,
          item.reason ? el("span", { class: "wk-hint wk-reason" }, item.reason) : null)),
      item.include && item.courses?.length ? el("div", { class: "wk-chips", role: "group", "aria-label": "Relevant courses" },
        item.courses.map((course) => el("button", {
          type: "button", class: `wk-chip${course.include ? " is-on" : ""}`, "aria-pressed": String(course.include),
          onclick: () => change(() => { itemOf(item.id).courses.find((c) => c.name === course.name).include = !course.include; })
        }, course.name))) : null,
      item.include && item.bullets.length ? bulletList : null);
    return row;
  }

  function sectionCard(section, index) {
    const row = el("li", { class: `card wk-resume-section${section.include ? "" : " is-off"}`, "data-item-id": section.key });
    const title = SECTION_TITLES[section.key];
    let body = null;
    if (section.include && section.key === "skills") {
      body = el("div", { class: "wk-chips", role: "group", "aria-label": "Skills" }, section.skills.map((skill) => el("button", {
        type: "button", class: `wk-chip${skill.include ? " is-on" : ""}`, "aria-pressed": String(skill.include),
        onclick: () => change(() => { sectionOf("skills").skills.find((s) => s.name === skill.name).include = !skill.include; })
      }, skill.name)));
    } else if (section.include && section.items?.length) {
      body = el("ul", { class: "wk-resume-items", "data-list": `items:${section.key}` }, section.items.map((item, i) => itemRow(section, item, i)));
    }
    const empty = section.key === "skills" ? !section.skills.length : !section.items.length;
    setChildren(row,
      el("div", { class: "wk-resume-item-head" },
        handle(title, row, "sections", section.key, index),
        toggle(section.include, `Include ${title}`, (on) => change(() => { sectionOf(section.key).include = on; })),
        el("h3", { class: "wk-card-title wk-entry-copy" }, title)),
      empty ? el("p", { class: "muted wk-hint" }, "Nothing in your portfolio for this section.") : body);
    return row;
  }

  // ---- Preview (the same blocks the PDF prints) ----

  const previewBox = el("section", { class: "wk-preview", "aria-label": "Preview" });
  function drawPreview() {
    if (disposed) return;
    const lines = state.data.preview.map((block) => {
      if (block.type === "header") {
        return el("div", { class: "wk-paper-head" }, el("p", { class: "wk-paper-name" }, block.name),
          block.contact ? el("p", {}, block.contact) : null, block.links ? el("p", {}, block.links) : null);
      }
      if (block.type === "section") return el("p", { class: "wk-paper-section" }, block.title);
      if (block.type === "entry") {
        return el("div", { class: "wk-paper-entry" },
          el("p", { class: "wk-paper-row" }, el("strong", {}, block.title), el("span", {}, block.right)),
          block.sub || block.subRight ? el("p", { class: "wk-paper-row wk-paper-sub" }, el("span", {}, block.sub), el("span", {}, block.subRight)) : null);
      }
      if (block.type === "bullet") return el("p", { class: "wk-paper-bullet" }, block.text);
      return el("p", {}, el("strong", {}, block.label), block.text ? `${block.separator ? " — " : " "}${block.text}` : "");
    });
    setChildren(previewBox, el("h3", { class: "section-heading" }, "Preview"), el("div", { class: `wk-paper${state.data.fit.fits ? "" : " is-over"}` }, lines));
  }

  const editorList = el("ul", { class: "wk-resume-sections", "data-list": "sections" });
  function draw() {
    if (disposed) return;
    if (sorter.isDragging()) { redrawAfterDrag = true; return; }
    drawStatus();
    setChildren(editorList, state.content.sections.map(sectionCard));
    drawPreview();
    if (page.firstChild !== statusBox) {
      setChildren(page, statusBox, el("div", { class: "wk-resume-layout" },
        el("div", { class: "wk-resume-editor" },
          el("p", { class: "muted wk-hint" }, "Tick what goes on the page, drag the handles to reorder, and tap the pencil to edit a bullet. Only facts from your portfolio."),
          editorList),
        previewBox),
      el("details", { class: "card wk-description" },
        el("summary", { class: "wk-summary" }, "Job description"),
        el("div", { class: "wk-description-text" }, state.data.resume.jobDescription)));
    }
  }

  draw();
  return () => { disposed = true; sorter.dispose(); toast.hide(); };
}
