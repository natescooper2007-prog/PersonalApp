// The bottom-bar picker (Admin → a person, and Settings → Sections when the owner allows
// it): Home is always first and More always last; in between, exactly 3 of the sections
// that are on (all of them when there are fewer). Tap a section to add or remove it;
// drag the grip (or use the arrow keys) to reorder.
import { icon } from "../../js/icons.js";
import { el } from "../../js/ui.js";
import { sortableList } from "../../js/drag-list.js";

const SIZE = 3;

// choices: [{ id, title, icon }] in registry order; value: [ids]. onChange(ids) after a change.
export function navPicker({ choices, value, onChange = () => {} }) {
  let options = choices;
  let picked = value.filter((id) => options.some((option) => option.id === id));
  const bar = el("ol", { class: "st-nav-bar", "aria-label": "Bottom bar, in order" });
  const pool = el("div", { class: "st-nav-pool", role: "group", "aria-label": "Sections to choose from" });
  const hint = el("p", { class: "muted st-hint st-nav-hint" });
  const node = el("div", { class: "st-nav-picker" },
    el("div", { class: "st-nav-row" },
      el("span", { class: "st-nav-fixed" }, icon("home"), el("span", {}, "Home")),
      bar,
      el("span", { class: "st-nav-fixed" }, icon("more"), el("span", {}, "More"))),
    hint,
    pool);

  const want = () => Math.min(SIZE, options.length);
  const changed = () => { draw(); onChange([...picked]); };

  const sorter = sortableList({
    onMove(id, index) {
      picked = picked.filter((item) => item !== id);
      picked.splice(index, 0, id);
      changed();
    }
  });

  function draw() {
    const byId = new Map(options.map((option) => [option.id, option]));
    bar.replaceChildren(...picked.map((id, index) => {
      const option = byId.get(id);
      const row = el("li", { class: "st-nav-item", "data-item-id": id });
      const handle = el("button", {
        type: "button",
        class: "st-nav-handle",
        "aria-label": `Move ${option.title}. Drag, or use the arrow keys.`
      }, icon("grip"));
      handle.addEventListener("pointerdown", (event) => sorter.start(event, row));
      handle.addEventListener("keydown", (event) => {
        const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const to = index + step;
        if (to < 0 || to >= picked.length) return;
        [picked[index], picked[to]] = [picked[to], picked[index]];
        changed();
        bar.querySelectorAll(".st-nav-handle")[to]?.focus();
      });
      row.append(handle, icon(option.icon), el("span", { class: "st-nav-name" }, option.title));
      return row;
    }));
    const full = picked.length >= want();
    pool.replaceChildren(...options.map((option) => {
      const on = picked.includes(option.id);
      return el("button", {
        type: "button",
        class: `st-nav-choice${on ? " is-on" : ""}`,
        "aria-pressed": on ? "true" : "false",
        disabled: !on && full,
        onclick: () => {
          picked = on ? picked.filter((id) => id !== option.id) : [...picked, option.id];
          changed();
        }
      }, icon(on ? "check" : "plus"), el("span", {}, option.title));
    }));
    const left = want() - picked.length;
    hint.textContent = options.length === 0
      ? "No sections are on yet, so the bar is just Home and More."
      : left > 0
        ? `Pick ${left} more (${want()} in all).`
        : want() < SIZE ? `All ${want()} sections are in the bar.` : "3 picked. Drag to reorder.";
    hint.classList.toggle("is-error", left > 0);
  }
  draw();

  return {
    node,
    value: () => [...picked],
    complete: () => picked.length === want(),
    // New choices (Admin ticked or unticked a section): keep the order, drop what's gone.
    setChoices(next, nextValue = picked) {
      options = next;
      picked = nextValue.filter((id) => options.some((option) => option.id === id));
      draw();
    },
    dispose: () => sorter.dispose()
  };
}

// The sections that can go in the bar, from the registry, limited to the ones in `on`.
export function barChoices(sections, on) {
  return sections.filter((section) => !section.system && on.has(section.id))
    .map((section) => ({ id: section.id, title: section.title, icon: section.icon }));
}
