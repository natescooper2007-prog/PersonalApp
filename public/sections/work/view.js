// Work: a home menu, networking contacts (part 1) and job applications (part 2).
//   /work                   tiles
//   /work/contacts          stages, search and filters
//   /work/contacts/new      add a contact
//   /work/contacts/<id>     a contact and its interaction log
//   /work/applications      status pipeline, or by recent activity
//   /work/applications/new  quick add from a posting link or text
//   /work/applications/<id> one application
//   /work/accounts          logins for job sites (passwords encrypted)
//   /work/accounts/<id|new> one login
//   /work/resumes           make a tailored resume; saved resumes
//   /work/resumes/<id>      edit, check and make the PDF
//   /work/notes             the main note and one note per person (app only)
//   /work/notes/<id>        one person's note, linked to their contact
//   /work/settings          No response days, the Applications tab
//   /work/setup             connect the Google Sheet
import { loadStylesheet } from "./common.js";

const PAGES = [
  [/^$/, () => import("./home.js")],
  [/^\/contacts$/, () => import("./contacts.js")],
  [/^\/contacts\/(new|\d+)$/, () => import("./contact.js")],
  [/^\/applications$/, () => import("./applications.js")],
  [/^\/applications\/(new|\d+)$/, () => import("./application.js")],
  [/^\/accounts$/, () => import("./accounts.js")],
  [/^\/accounts\/(new|\d+)$/, () => import("./account.js")],
  [/^\/resumes$/, () => import("./resumes.js")],
  [/^\/resumes\/(\d+)$/, () => import("./resume.js")],
  [/^\/notes$/, () => import("./notes.js")],
  [/^\/notes\/(\d+)$/, () => import("./note.js")],
  [/^\/settings$/, () => import("./settings.js")],
  [/^\/setup$/, () => import("./setup.js")]
];

export async function render(root, ctx) {
  await loadStylesheet();
  const subpath = (ctx.subpath || "").replace(/\/+$/, "");
  for (const [pattern, load] of PAGES) {
    const match = pattern.exec(subpath);
    if (match) return (await load()).render(root, ctx, match.slice(1));
  }
  ctx.navigate("/work", { replace: true });
  return undefined;
}
