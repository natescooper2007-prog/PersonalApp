// A dragon: facts, availability, breeding combo (looked up only here and when
// adding to the breeding list), owned toggle, favorite star, Rift needs (traits,
// and which of your rift dragons fit), wiki link, Prev / Next in its section.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";
import {
  API, BASE, availabilityTag, badge, createToast, dragonNameInput, elementChips, errorBox, loading, ownedChip, setChildren, starButton, traitWords
} from "./common.js";
import { gotItControl, gotItToast, riftOdds, riftRequirement, riftStatus, statusPill } from "./rift-card.js";
import { oddsBlock } from "./odds.js";

export async function render(root, { api, setTitle, setBack, navigate }, [dragonId]) {
  const sectionId = new URLSearchParams(location.search).get("section");
  setBack(sectionId ? `${BASE}/dragonarium/${sectionId}` : `${BASE}/dragonarium`, sectionId ? "Back to section" : "Back to Dragonarium");
  const toast = createToast();
  const page = el("div", { class: "dv-page dv-detail" }, loading());
  root.append(page, toast.node);
  let data;
  let busy = false;

  async function load() {
    try {
      data = await api.get(`${API}/dragons/${dragonId}${sectionId ? `?section=${sectionId}` : ""}`);
      setTitle(data.dragon.name);
      if (data.nav) setBack(`${BASE}/dragonarium/${data.nav.sectionId}`, `Back to ${data.nav.sectionName}`);
      draw();
    } catch (error) {
      setChildren(page, errorBox(error));
    }
  }

  async function setOwned(owned, { undo = false } = {}) {
    if (busy) return;
    busy = true;
    const before = data.dragon.owned;
    data.dragon.owned = owned;
    draw();
    try {
      await api.put(`${API}/owned/${data.dragon.id}`, { owned });
      toast.show(undo ? `Undone.` : owned ? `${data.dragon.name} marked owned.` : `${data.dragon.name} marked not owned.`,
        undo ? { ms: 2000 } : { actionLabel: "Undo", onAction: () => setOwned(before, { undo: true }) });
    } catch (error) {
      data.dragon.owned = before;
      toast.show(error.message, { error: true });
    } finally {
      busy = false;
      draw();
    }
  }

  async function addToList(parents = {}) {
    if (busy) return;
    busy = true;
    draw();
    try {
      const result = await api.post(`${API}/breeding`, { dragonId: data.dragon.id, ...parents });
      toast.show(`Added ${data.dragon.name} to your breeding list${result.kind === "event" ? ` under ${result.eventName}` : ""}.`);
      const entry = [...result.eventCombos, ...result.permanentCombos, ...result.otherEventCombos].find((item) => item.dragon.id === data.dragon.id);
      data.dragon.onList = entry?.id || true;
    } catch (error) {
      toast.show(error.message, { error: true });
    } finally {
      busy = false;
      draw();
    }
  }

  function parentForm() {
    const a = dragonNameInput(api, { label: "First parent", placeholder: "First parent", name: "parentA" });
    const b = dragonNameInput(api, { label: "Second parent", placeholder: "Second parent", name: "parentB" });
    const form = el("form", { class: "dv-parent-form" },
      el("div", { class: "dv-parent-inputs" }, a.node, el("span", { class: "dv-plus", "aria-hidden": "true" }, "+"), b.node),
      el("button", { type: "submit", class: "button button-secondary", disabled: busy }, "Add with these parents"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!a.input.value.trim() && !b.input.value.trim()) { a.input.focus(); return; }
      addToList({ parentA: a.input.value, parentB: b.input.value });
    });
    return el("details", { class: "dv-own-parents" }, el("summary", {}, "Type both parents yourself"), form);
  }

  // The Rift: which traits it can have, how many you keep there, and (for a
  // rift-only dragon or one whose parents need traits) what it needs.
  function riftCard() {
    const { dragon, rift } = data;
    if (!rift) return null;
    const { traits, inRift, card } = rift;
    if (!card && !inRift.length) return null;
    const add = `${BASE}/rift/mine?dragon=${encodeURIComponent(dragon.name)}`;
    return el("section", { class: "card dv-rift-detail", "aria-labelledby": "dv-rift-title" },
      el("div", { class: "dv-rift-head" },
        el("h3", { id: "dv-rift-title", class: "dv-card-title" }, "Rift"),
        card ? statusPill(card.status) : null),
      el("p", { class: "dv-rift-line" }, `Can have ${traitWords(traits)}.`),
      card ? [riftRequirement(card), riftStatus(card), riftOdds(api, card)] : null,
      el("p", { class: "dv-rift-line" }, el("strong", {}, "In your Rift: "),
        inRift.length ? inRift.map((entry) => `${entry.trait || "no trait"} ×${entry.count}`).join(", ") : "none"),
      el("div", { class: "dv-row-buttons" },
        card ? gotItControl({
          api, card, toast,
          busy: () => busy,
          setBusy: (value) => { busy = value; },
          onDone: (result) => { gotItToast({ api, toast, result, reload: load }); load(); }
        }) : null,
        el("a", { class: "button button-secondary", href: inRift.length ? `${BASE}/rift/mine` : add }, icon("rift"), inRift.length ? "My rift dragons" : "Add to my Rift")));
  }

  function draw() {
    const { dragon, combo, nav } = data;
    const suggestion = combo.suggestion?.parents;
    setChildren(page,
      nav ? el("nav", { class: "dv-pager", "aria-label": `${nav.sectionName} section` },
        nav.prev
          ? el("a", { class: "button button-secondary dv-pager-button", href: `${BASE}/dragon/${nav.prev.id}?section=${nav.sectionId}`, "aria-label": `Previous: ${nav.prev.name}` }, icon("chevron-left"), "Prev")
          : el("span", { class: "dv-pager-spacer" }),
        el("span", { class: "dv-pager-position" }, `${nav.index + 1} of ${nav.total}`, el("br"), el("span", { class: "muted" }, nav.sectionName)),
        nav.next
          ? el("a", { class: "button button-secondary dv-pager-button", href: `${BASE}/dragon/${nav.next.id}?section=${nav.sectionId}`, "aria-label": `Next: ${nav.next.name}` }, "Next", icon("chevron"))
          : el("span", { class: "dv-pager-spacer" }))
        : null,

      el("section", { class: `card dv-detail-head is-${dragon.availability.state}` },
        badge(dragon, "dv-badge-lg"),
        el("div", { class: "dv-detail-copy" },
          el("div", { class: "dv-detail-title" },
            el("h2", { class: "dv-detail-name" }, dragon.name),
            starButton(api, dragon, { toast })),
          elementChips(dragon.elements),
          el("p", { class: "dv-detail-meta" },
            [dragon.rarity, dragon.limited ? "Limited" : "Permanent", dragon.buyable ? "Buy for DragonCash" : null].filter(Boolean).join(" · ")),
          el("div", { class: "dv-detail-tags" },
            dragon.owned ? ownedChip() : null,
            availabilityTag(dragon.availability),
            dragon.inWiki ? null : el("span", { class: "dv-tag dv-tag-off" }, "No longer on the wiki")))),

      el("div", { class: "dv-actions" },
        el("button", { type: "button", class: `button ${dragon.owned ? "button-secondary" : "button-primary"}`, "aria-pressed": String(dragon.owned), disabled: busy, onclick: () => setOwned(!dragon.owned) },
          icon("check"), dragon.owned ? "Owned (tap to undo)" : "Mark owned"),
        dragon.onList
          ? el("a", { class: "button button-secondary", href: `${BASE}/breeding` }, icon("egg"), "On your breeding list")
          : el("button", { type: "button", class: "button button-primary", disabled: busy || !combo.breedable && !suggestion, onclick: () => addToList() }, icon("plus"), "Add to breeding list")),

      el("section", { class: "card dv-combo", "aria-labelledby": "dv-combo-title" },
        el("h3", { id: "dv-combo-title", class: "dv-card-title" }, "Breeding"),
        el("ul", { class: "dv-lines" }, combo.lines.map((line) => el("li", {}, line))),
        combo.odds?.best
          ? el("div", { class: "dv-suggestion" },
            el("p", { class: "dv-suggestion-label" }, "Best pairs by chance"),
            oddsBlock(api, combo.odds, { targetId: dragon.id }))
          : suggestion
          ? el("div", { class: "dv-suggestion" },
            el("p", { class: "dv-suggestion-label" }, "Suggested pair"),
            el("p", { class: "dv-pair" },
              suggestion.flatMap((parent, index) => [
                index ? el("span", { class: "dv-plus", "aria-hidden": "true" }, "+") : null,
                el("a", { class: "dv-parent", href: `${BASE}/dragon/${parent.id}` }, parent.name,
                  el("span", { class: "dv-parent-note" }, parent.owned ? "owned" : parent.buyable ? "buy" : "breed"))
              ])))
          : null,
        !dragon.onList && combo.breedable ? parentForm() : null,
        combo.breedable && !dragon.owned
          ? el("a", { class: "button button-secondary dv-wide", href: `${BASE}/pathways/${dragon.id}` }, icon("path"), "Pathway: what to breed first")
          : null),

      riftCard(),

      dragon.sections.length
        ? el("section", { class: "card dv-in-sections" },
          el("h3", { class: "dv-card-title" }, "In the Dragonarium"),
          el("p", { class: "dv-section-links" }, dragon.sections.map((section) =>
            el("a", { class: "chip dv-chip-link", href: `${BASE}/dragonarium/${section.id}` }, section.name))))
        : null,

      el("a", { class: "button button-secondary dv-wide", href: dragon.wikiUrl, target: "_blank", rel: "noopener noreferrer" },
        icon("external"), dragon.wikiPageChecked ? "Wiki page (pictures and details)" : "Search the wiki for this dragon")
    );
  }

  await load();
  return () => toast.hide();
}
