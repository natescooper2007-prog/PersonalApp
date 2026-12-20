// Drag to reorder rows (pointer events: mouse, touch and pen). Rows are
// <li data-item-id>, dragged by their handle. By default a row stays in its own
// list; targetLists(sourceList) can return other lists it may be dropped into
// (Triathlon groups, Work's stage columns). onMove(id, newIndex, targetList, sourceList) runs
// on drop. Lists may be stacked or side by side (a board): the nearest one to the pointer wins,
// and the dragged copy follows the pointer sideways when lists sit side by side. Escape or a
// cancelled pointer puts it back. Styles: .drag-ghost, .drag-placeholder (app.css).
// Used by Cooking (Sometimes need and Costco), Triathlon and Work.
import { el } from "./ui.js";

const DRAG_START_PX = 4;
const EDGE_PX = 70;

// onIdle() runs after every drag ends, so a view can do a redraw it held back
// while the drag was in progress (redrawing mid-drag would remove the rows).
export function sortableList({ isBusy = () => false, onMove, onIdle = () => {}, targetLists = (list) => [list] }) {
  let drag = null;

  function rows(list) {
    return [...list.children].filter((node) => node.dataset.itemId && !node.classList.contains("is-dragging"));
  }

  // The list under the pointer, or the nearest one (the gaps between groups
  // hold headings and add boxes). Hidden lists (width 0) are skipped.
  function listAt(x, y) {
    let best = drag.list;
    let bestDistance = Infinity;
    for (const list of drag.lists) {
      const rect = list.getBoundingClientRect();
      if (!rect.width && !rect.height) continue;
      const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
      const dx = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
      const distance = dx + dy;
      if (distance < bestDistance) { best = list; bestDistance = distance; }
    }
    return best;
  }

  function place(y, x = drag.x) {
    drag.target = drag.lists.length > 1 ? listAt(x, y) : drag.list;
    const before = rows(drag.target).find((node) => {
      const rect = node.getBoundingClientRect();
      return y < rect.top + rect.height / 2;
    });
    if (before) before.before(drag.placeholder);
    else drag.target.append(drag.placeholder);
  }

  function scroll() {
    if (!drag?.started) return;
    const y = drag.y;
    const step = y < EDGE_PX ? -Math.ceil((EDGE_PX - y) / 6)
      : y > window.innerHeight - EDGE_PX ? Math.ceil((y - (window.innerHeight - EDGE_PX)) / 6) : 0;
    if (step) {
      window.scrollBy(0, step);
      place(y);
    }
    drag.frame = requestAnimationFrame(scroll);
  }

  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.y = event.clientY;
    drag.x = event.clientX;
    if (!drag.started) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_START_PX) return;
      drag.started = true;
      const rect = drag.row.getBoundingClientRect();
      drag.ghost = drag.row.cloneNode(true);
      drag.ghost.classList.add("drag-ghost");
      drag.ghost.setAttribute("aria-hidden", "true");
      drag.ghost.style.width = `${rect.width}px`;
      document.body.append(drag.ghost);
      drag.placeholder = el("li", { class: "drag-placeholder", "aria-hidden": "true" });
      drag.placeholder.style.height = `${rect.height}px`;
      drag.row.after(drag.placeholder);
      drag.row.classList.add("is-dragging");
      document.body.classList.add("drag-active");
      drag.frame = requestAnimationFrame(scroll);
    }
    event.preventDefault();
    const left = drag.sideways ? event.clientX - drag.offsetX : drag.left;
    drag.ghost.style.transform = `translate(${left}px, ${event.clientY - drag.offsetY}px)`;
    place(event.clientY);
  }

  function end(event, cancelled = false) {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    const current = drag;
    drag = null;
    cancelAnimationFrame(current.frame);
    current.handle.releasePointerCapture?.(current.pointerId);
    document.body.classList.remove("drag-active");
    if (!current.started) return;
    current.ghost.remove();
    const target = current.target || current.list;
    const index = [...target.children]
      .filter((node) => node === current.placeholder || (node.dataset.itemId && !node.classList.contains("is-dragging")))
      .indexOf(current.placeholder);
    current.placeholder.remove();
    current.row.classList.remove("is-dragging");
    const moved = target !== current.list || index !== current.fromIndex;
    if (!cancelled && index >= 0 && moved) onMove(current.id, index, target, current.list);
    onIdle();
  }

  const onUp = (event) => end(event);
  const onCancel = (event) => end(event, true);
  const onKey = (event) => { if (event.key === "Escape" && drag) end(null, true); };
  document.addEventListener("pointermove", onPointerMove, { passive: false });
  document.addEventListener("pointerup", onUp);
  document.addEventListener("pointercancel", onCancel);
  document.addEventListener("keydown", onKey);

  return {
    isDragging: () => Boolean(drag?.started),
    // Call from the handle's pointerdown.
    start(event, row) {
      if (isBusy() || event.button > 0) return;
      const handle = event.currentTarget;
      handle.setPointerCapture?.(event.pointerId);
      const rect = row.getBoundingClientRect();
      const list = row.parentElement;
      const lists = targetLists(list);
      // Side by side when another visible list starts at a different left edge.
      const sideways = lists.some((other) => {
        const box = other.getBoundingClientRect();
        return (box.width || box.height) && Math.abs(box.left - list.getBoundingClientRect().left) > 8;
      });
      drag = {
        id: row.dataset.itemId,
        row,
        list,
        lists,
        sideways,
        target: list,
        handle,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        offsetY: event.clientY - rect.top,
        offsetX: event.clientX - rect.left,
        left: rect.left,
        y: event.clientY,
        x: event.clientX,
        fromIndex: rows(list).indexOf(row),
        started: false
      };
      event.preventDefault();
    },
    dispose() {
      if (drag) end(null, true);
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onCancel);
      document.removeEventListener("keydown", onKey);
    }
  };
}
