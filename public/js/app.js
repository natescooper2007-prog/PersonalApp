// App shell: bottom nav + client-side routing between section views.
//
// View contract (public/sections/<id>/view.js):
//   export async function render(root, ctx) { ... }   // may return a cleanup function
//   ctx = { api, session, navigate }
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
  const section = routes.get(pathname);
  if (!section) {
    history.replaceState(null, "", "/");
    return show("/");
  }
  const token = ++renderToken;
  if (typeof cleanup === "function") cleanup();
  cleanup = null;

  document.title = section.id === "home" ? "Hub" : `${section.title} · Hub`;
  titleEl.textContent = section.id === "home" ? "Home" : section.title;
  backButton.hidden = section.placement !== "more";
  markActiveTab(section);

  try {
    const module = await loadView(section);
    if (token !== renderToken) return;
    view.replaceChildren();
    const ctx = { api, session, navigate, moreSections: sections.filter((s) => s.placement === "more") };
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
  if (url.pathname === location.pathname && !replace) return;
  if (replace) history.replaceState(null, "", url.pathname);
  else history.pushState(null, "", url.pathname);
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
  if (url.origin !== location.origin || !routes.has(url.pathname)) return;
  event.preventDefault();
  navigate(url.pathname);
});

window.addEventListener("popstate", () => show(location.pathname));
backButton.addEventListener("click", () => navigate("/more"));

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
