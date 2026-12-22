// DragonVale: pieces shared by its pages. The badges are the app's own design
// (initials and element colours), not the game's or the wiki's art.
import { el, formatLocalDate } from "../../js/ui.js";
import { icon } from "../../js/icons.js";

export const BASE = "/dragonvale";
export const API = "/api/dragonvale";

const BASIC_ELEMENTS = new Set(["Plant", "Fire", "Earth", "Cold", "Lightning", "Water", "Air", "Metal", "Light", "Dark", "Rift"]);
export const elementClass = (element) => `dv-el-${BASIC_ELEMENTS.has(element) ? element.toLowerCase() : "epic"}`;

let stylesheet = null;
export function loadStylesheet() {
  stylesheet ||= new Promise((resolve) => {
    const link = el("link", { rel: "stylesheet", href: "/sections/dragonvale/dragonvale.css" });
    link.addEventListener("load", resolve);
    link.addEventListener("error", resolve);
    document.head.append(link);
  });
  return stylesheet;
}

export function setChildren(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}

export function initials(name) {
  const words = name.replace(/[^\p{L}\p{N} -]/gu, " ").split(/[\s-]+/).filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return /^\d+$/.test(words[0]) ? words[0].slice(0, 2) : words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + (/^\d+$/.test(words[1]) ? words[1] : words[1][0])).slice(0, 3).toUpperCase();
}

// Round badge: initials in a ring coloured by the first element, a dot per element.
export function badge(dragon, size = "") {
  const elements = dragon.elements || [];
  return el("span", { class: `dv-badge ${size} ${elementClass(elements[0] || "")}`, "aria-hidden": "true" },
    el("span", { class: "dv-badge-text" }, initials(dragon.name)),
    elements.length
      ? el("span", { class: "dv-badge-dots" }, elements.slice(0, 4).map((element) => el("span", { class: `dv-dot ${elementClass(element)}` })))
      : null
  );
}

export const shortDate = (date) => formatLocalDate(date, { month: "short", day: "numeric" });

// Tag for anything that isn't simply permanent and available.
export function availabilityTag(availability, { short = false } = {}) {
  if (!availability) return null;
  const { state, kind, until } = availability;
  if (state === "unsure") return el("span", { class: "dv-tag dv-tag-unsure" }, "Availability unsure");
  if (state === "unavailable") return short ? null : el("span", { class: "dv-tag dv-tag-off" }, "Not available now");
  if (kind === "event") return el("span", { class: "dv-tag dv-tag-event" }, short ? "Event" : `Event${until ? ` · until ${shortDate(until)}` : ""}`);
  if (kind === "limited") return el("span", { class: "dv-tag dv-tag-limited" }, short ? "Limited" : `Limited${until ? ` · until ${shortDate(until)}` : ""}`);
  return null;
}

export function elementChips(elements) {
  return el("span", { class: "dv-elements" },
    (elements || []).map((element) => el("span", { class: `dv-element ${elementClass(element)}` }, element)));
}

// One message above the bottom nav, with an optional action (Undo).
export function createToast() {
  const text = el("span", { class: "dv-toast-text" });
  const action = el("button", { type: "button", class: "dv-toast-action", hidden: true });
  const node = el("div", { class: "dv-toast", role: "status", hidden: true }, text, action);
  let timer = null;
  let handler = null;
  action.addEventListener("click", () => {
    const run = handler;
    hide();
    run?.();
  });
  function hide() {
    clearTimeout(timer);
    node.hidden = true;
    handler = null;
  }
  return {
    node,
    hide,
    show(message, { actionLabel = null, onAction = null, error = false, ms = 5000 } = {}) {
      clearTimeout(timer);
      text.textContent = message;
      node.classList.toggle("is-error", error);
      handler = onAction;
      action.hidden = !actionLabel;
      action.textContent = actionLabel || "";
      node.hidden = false;
      timer = setTimeout(hide, ms);
    }
  };
}

// Filters kept for the session: All / Owned / Missing and a category.
export const prefs = {
  get(key, fallback) {
    try { return sessionStorage.getItem(`dv.${key}`) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { sessionStorage.setItem(`dv.${key}`, value); } catch { /* private mode */ }
  }
};

export function segmented({ options, value, label, onChange, className = "" }) {
  const node = el("div", { class: `segmented-control dv-segmented dv-cols-${options.length} ${className}`, role: "group", "aria-label": label });
  for (const [id, text] of options) {
    node.append(el("button", {
      type: "button",
      class: `segmented-tab${id === value ? " active" : ""}`,
      "aria-pressed": String(id === value),
      onclick: () => { if (id !== value) onChange(id); }
    }, text));
  }
  return node;
}

export function searchBox({ placeholder, value = "", label, onInput, delay = 250 }) {
  const input = el("input", { type: "search", class: "form-control dv-search-input", placeholder, value, "aria-label": label, autocomplete: "off", enterkeyhint: "search" });
  let timer = null;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => onInput(input.value.trim()), delay);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { clearTimeout(timer); onInput(input.value.trim()); }
  });
  return el("label", { class: "dv-search" }, icon("search"), input);
}

export const loading = (text = "Loading…") => el("p", { class: "muted dv-loading", role: "status" }, text);
export const errorBox = (error) => el("p", { class: "form-error dv-error", role: "alert" }, error.message || String(error));

// A row that opens a dragon's detail page.
export function dragonLink(dragon, { query = "", meta = null, trailing = null } = {}) {
  return el("a", { class: "dv-row-link", href: `${BASE}/dragon/${dragon.id}${query}` },
    badge(dragon, "dv-badge-sm"),
    el("span", { class: "dv-row-copy" },
      el("span", { class: "dv-row-name" }, dragon.name),
      meta ? el("span", { class: "dv-row-meta" }, meta) : null),
    trailing,
    icon("chevron", "dv-row-chevron"));
}

export const ownedChip = () => el("span", { class: "dv-tag dv-tag-owned" }, icon("check"), "Owned");

// Datalist-backed input that suggests dragon names as you type (uses search).
export function dragonNameInput(api, { label, placeholder, name }) {
  const id = `dv-names-${Math.random().toString(36).slice(2, 8)}`;
  const list = el("datalist", { id });
  const input = el("input", { type: "text", class: "form-control", name, placeholder, list: id, autocomplete: "off", maxlength: "120", "aria-label": label });
  let timer = null;
  let lastQuery = "";
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2 || q === lastQuery) return;
    timer = setTimeout(async () => {
      lastQuery = q;
      try {
        const { dragons } = await api.get(`${API}/dragons?q=${encodeURIComponent(q)}`);
        setChildren(list, dragons.slice(0, 12).map((dragon) => el("option", { value: dragon.name })));
      } catch { /* suggestions are optional */ }
    }, 200);
  });
  return { input, node: el("span", { class: "dv-name-input" }, input, list) };
}

// Star that marks a dragon a favorite (pinned to the top of every list).
// `dragon` needs { id, name, favorite }; it's updated in place.
export function starButton(api, dragon, { toast = null, onChange = () => {}, className = "" } = {}) {
  const button = el("button", { type: "button", class: `dv-star ${className}` }, icon("star"));
  const paint = () => {
    button.setAttribute("aria-pressed", String(Boolean(dragon.favorite)));
    button.setAttribute("aria-label", dragon.favorite ? `${dragon.name}: favorite (tap to remove)` : `Make ${dragon.name} a favorite`);
  };
  paint();
  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const before = Boolean(dragon.favorite);
    dragon.favorite = !before;
    paint();
    try {
      await api.put(`${API}/favorites/${dragon.id}`, { favorite: dragon.favorite });
      toast?.show(dragon.favorite ? `${dragon.name} is a favorite.` : `${dragon.name} is no longer a favorite.`, { ms: 2500 });
      onChange(dragon.favorite);
    } catch (error) {
      dragon.favorite = before;
      paint();
      toast?.show(error.message, { error: true });
    }
  });
  return button;
}

// Remembered across visits (filters you set on the Rift page).
export const keep = {
  get(key, fallback) {
    try { return localStorage.getItem(`dv.${key}`) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`dv.${key}`, value); } catch { /* private mode */ }
  }
};

// Back restores where you were: the scroll position is saved on this history
// entry when you follow a link out of `node`, and read again on a Back.
export function rememberScroll(node) {
  node.addEventListener("click", (event) => {
    if (event.target.closest("a[href]")) history.replaceState({ ...(history.state || {}), dvScroll: window.scrollY }, "");
  });
  return () => {
    const y = history.state?.dvScroll;
    if (y) requestAnimationFrame(() => window.scrollTo(0, y));
  };
}

const TRAIT_SET = ["Plant", "Fire", "Earth", "Cold", "Lightning", "Water", "Air", "Metal", "Light", "Dark"]; // same order as core/dragonvale-rift.js
export const allTraits = () => [...TRAIT_SET];
export const traitWords = (traits) => (!traits.length ? "no traits" : traits.length === TRAIT_SET.length ? "any trait" : traits.join(", "));

// Trait chips (one choice; `none` adds "No trait"). -> { node, value() }
export function traitPicker(traits, { value = null, none = true, label = "Trait", onPick = () => {} } = {}) {
  let current = value;
  const node = el("div", { class: "dv-trait-picker", role: "group", "aria-label": label });
  const options = [...(none ? [[null, "No trait"]] : []), ...traits.map((trait) => [trait, trait])];
  const draw = () => setChildren(node, options.map(([id, text]) => el("button", {
    type: "button",
    class: `dv-trait-chip${id ? ` ${elementClass(id)}` : ""}${id === current ? " is-on" : ""}`,
    "aria-pressed": String(id === current),
    onclick: () => { current = id; draw(); onPick(id); }
  }, text)));
  draw();
  return { node, value: () => current };
}
