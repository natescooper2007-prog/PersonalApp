// App shell: bottom nav + client-side routing between section views.
//
// View contract (public/sections/<id>/view.js):
//   export async function render(root, ctx) { ... }   // may return a cleanup function
//   ctx = { api, session, navigate, subpath, setTitle, setBack, moreSections, has }
//   session.features lists every feature id that's on for this person (core/features.js:
//   sections and parts like "school.syllabus"); ctx.has(id) checks one. session.nav is
//   the 3 sections in the bottom bar between Home and More; the other sections that are
//   on are listed in More. A page of a feature that's off says so (the server sends 404).
//   subpath: for sections with sub-pages (subpages: true), the rest of the path after the
//   section's own path, e.g. "/log/12" on /workouts/log/12; "" on the section page itself.
//   session.today.date is "today" in your time zone, computed by the server. Use it (and
//   server-side dates) for anything date-based; never the browser's clock.
import "./register-sw.js";
import { features, sections } from "./section-registry.js";
import { api } from "./api.js";
import { icon } from "./icons.js";
import { el } from "./ui.js";

const MORE = { id: "more", title: "More", icon: "more", path: "/more" };
const HOME = sections.find((s) => s.id === "home");
const parts = features.filter((f) => f.parent);
// Until the session arrives: Home only.
let on = new Set(["home"]);
let mine = [HOME];
let navIds = [];
let tabs = [HOME, MORE];
let routes = new Map([[HOME.path, HOME], [MORE.path, MORE]]);

function useSession(fresh) {
  on = new Set(fresh.features || []);
  mine = sections.filter((s) => on.has(s.id));
  navIds = (fresh.nav || []).filter((id) => on.has(id));
  tabs = [HOME, ...navIds.map((id) => sections.find((s) => s.id === id)).filter(Boolean), MORE];
  routes = new Map([...mine, MORE].map((s) => [s.path, s]));
}

// Is this section a bottom-bar tab (else it lives in More)?
const isTab = (section) => section.id === "home" || section.id === "more" || navIds.includes(section.id);
const under = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`);

// The section for a path, and the sub-path inside it ("" for the section page itself).
// null when no section matches or the part that owns the page is off.
function matchRoute(pathname) {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const owner = parts.find((p) => p.otherPages?.some((page) => under(clean, page)));
  if (owner && !on.has(owner.parent)) return null;
  const exact = routes.get(clean);
  if (exact) return { section: exact, subpath: "" };
  const parent = mine.find((s) => s.subpages && s.path !== "/" && clean.startsWith(`${s.path}/`));
  if (!parent) return null;
  const subpath = clean.slice(parent.path.length);
  const part = parts.find((p) => p.parent === parent.id && p.pages?.some((page) => under(subpath, page)));
  if (part && !on.has(part.id)) return null;
  return { section: parent, subpath };
}

const view = document.getElementById("view");
const nav = document.querySelector("[data-nav]");
const titleEl = document.querySelector("[data-title]");
const backButton = document.querySelector("[data-back]");

let session = null;
let cleanup = null;
let renderToken = 0;

function renderNav() {
  nav.replaceChildren(...tabs.map((tab) =>
    el("a", { href: tab.path, "data-tab": tab.id },
      el("span", { class: "nav-icon" }, icon(tab.icon)),
      el("span", {}, tab.title)
    )
  ));
}

function markActiveTab(section) {
  const activeTab = isTab(section) ? section.id : "more";
  for (const link of nav.querySelectorAll("a")) {
    if (link.dataset.tab === activeTab) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

function loadView(section) {
  return section.id === "more"
    ? import("./more-view.js")
    : import(`/sections/${section.id}/view.js`);
}

async function show(pathname) {
  const match = matchRoute(pathname);
  if (!match) return showNotFound();
  const { section, subpath } = match;
  const token = ++renderToken;
  if (typeof cleanup === "function") cleanup();
  cleanup = null;

  document.title = section.id === "home" ? "Hub" : `${section.title} · Hub`;
  titleEl.textContent = section.id === "home" ? "Home" : section.title;
  // Sub-pages go back to their section; More sections go back to More.
  backButton.hidden = isTab(section) && !subpath;
  backButton.dataset.target = subpath ? section.path : "/more";
  backButton.setAttribute("aria-label", subpath ? `Back to ${section.title}` : "Back to More");
  markActiveTab(section);

  try {
    const module = await loadView(section);
    if (token !== renderToken) return;
    view.replaceChildren();
    const ctx = {
      api,
      session,
      navigate,
      subpath,
      setTitle: (text) => { titleEl.textContent = text; },
      // Deeper sub-pages can point the back arrow somewhere other than the section.
      setBack: (path, label) => {
        if (token !== renderToken) return;
        backButton.hidden = false;
        backButton.dataset.target = path;
        backButton.setAttribute("aria-label", label || "Back");
      },
      moreSections: mine.filter((s) => !isTab(s)),
      has: (id) => on.has(id),
      // Settings → Sections changed what's on: redraw the nav without a reload.
      refreshSession: async () => {
        session = await api.get("/api/session");
        ctx.session = session;
        useSession(session);
        renderNav();
        markActiveTab(section);
      }
    };
    const result = await module.render(view, ctx);
    if (token === renderToken) cleanup = result;
  } catch (error) {
    if (token !== renderToken) return;
    console.error(error);
    view.replaceChildren(el("p", { class: "view-error" },
      navigator.onLine ? "This page failed to load. Try again." : "You're offline."));
  }
}

// A page that isn't there, or belongs to a feature that's off for this account.
function showNotFound() {
  ++renderToken;
  if (typeof cleanup === "function") cleanup();
  cleanup = null;
  document.title = "Not available · Hub";
  titleEl.textContent = "Not available";
  backButton.hidden = true;
  for (const link of nav.querySelectorAll("a")) link.removeAttribute("aria-current");
  view.replaceChildren(el("div", { class: "card not-found" },
    el("p", {}, "This page isn't available on your account."),
    el("a", { class: "button button-secondary", href: "/" }, "Go to Home")));
}

export function navigate(path, { replace = false } = {}) {
  const url = new URL(path, location.origin);
  const target = url.pathname + url.search + url.hash;
  if (target === location.pathname + location.search + location.hash && !replace) return;
  if (replace) history.replaceState(null, "", target);
  else history.pushState(null, "", target);
  window.scrollTo(0, 0);
  show(url.pathname);
  view.focus({ preventScroll: true });
}

// Intercept clicks on in-app links so switching sections doesn't reload the page.
document.addEventListener("click", (event) => {
  if (event.defaultPrevented || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest("a[href]");
  if (!link || link.target || link.hasAttribute("download")) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || !matchRoute(url.pathname)) return;
  event.preventDefault();
  navigate(url.pathname + url.search + url.hash);
});

window.addEventListener("popstate", () => show(location.pathname));
backButton.addEventListener("click", () => navigate(backButton.dataset.target || "/more"));

// The installed app can stay open overnight: when it comes back to the front, ask the
// server what day it is in your time zone and redraw if the date rolled over.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !session) return;
  try {
    const fresh = await api.get("/api/session");
    const rolledOver = fresh.today.date !== session.today.date;
    session = fresh;
    if (rolledOver) show(location.pathname);
  } catch {
    // Offline: keep showing what we have.
  }
});

async function start() {
  session = await api.get("/api/session");
  useSession(session);
  renderNav();
  await show(location.pathname);
}

start().catch((error) => {
  console.error(error);
  view.replaceChildren(el("p", { class: "view-error" },
    navigator.onLine ? "Couldn't load your account. Reopen the app to try again." : "You're offline."));
});
