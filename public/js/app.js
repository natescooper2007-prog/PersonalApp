// App shell: bottom nav + client-side routing between section views.
//
// View contract (public/sections/<id>/view.js):
//   export async function render(root, ctx) { ... }   // may return a cleanup function
//   ctx = { api, session, navigate, subpath, setTitle, setBack }
//   subpath: for sections with sub-pages (subpages: true), the rest of the path after the
//   section's own path, e.g. "/log/12" on /workouts/log/12; "" on the section page itself.
//   session.today.date is "today" in your time zone, computed by the server. Use it (and
//   server-side dates) for anything date-based; never the browser's clock.
import "./register-sw.js";
import { sections } from "./section-registry.js";
import { api } from "./api.js";
import { icon } from "./icons.js";
import { el } from "./ui.js";

const MORE = { id: "more", title: "More", icon: "more", path: "/more", placement: "tab" };
const tabs = [...sections.filter((s) => s.placement === "tab"), MORE];
const routes = new Map([...sections, MORE].map((s) => [s.path, s]));

// The section for a path, and the sub-path inside it ("" for the section page itself).
function matchRoute(pathname) {
  const exact = routes.get(pathname);
  if (exact) return { section: exact, subpath: "" };
  const parent = sections.find((s) => s.subpages && s.path !== "/" && pathname.startsWith(`${s.path}/`));
  return parent ? { section: parent, subpath: pathname.slice(parent.path.length) } : null;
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
  const activeTab = section.placement === "more" ? "more" : section.id;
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
  if (!match) {
    history.replaceState(null, "", "/");
    return show("/");
  }
  const { section, subpath } = match;
  const token = ++renderToken;
  if (typeof cleanup === "function") cleanup();
  cleanup = null;

  document.title = section.id === "home" ? "Hub" : `${section.title} · Hub`;
  titleEl.textContent = section.id === "home" ? "Home" : section.title;
  // Sub-pages go back to their section; More sections go back to More.
  backButton.hidden = section.placement !== "more" && !subpath;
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
      moreSections: sections.filter((s) => s.placement === "more")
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

export function navigate(path, { replace = false } = {}) {
  const url = new URL(path, location.origin);
  const target = url.pathname + url.search;
  if (target === location.pathname + location.search && !replace) return;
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
  navigate(url.pathname + url.search);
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
  renderNav();
  session = await api.get("/api/session");
  await show(location.pathname);
}

start().catch((error) => {
  console.error(error);
  view.replaceChildren(el("p", { class: "view-error" },
    navigator.onLine ? "Couldn't load your account. Reopen the app to try again." : "You're offline."));
});
