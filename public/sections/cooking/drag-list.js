// Drag to reorder one list (pointer events: mouse, touch and pen). The row is
// dragged by its handle; onMove(id, newIndex) is called on drop. Escape or a
// cancelled pointer puts it back. Styles: .ck-ghost, .ck-placeholder (cooking.css).
import { el } from "../../js/ui.js";

const DRAG_START_PX = 4;
const EDGE_PX = 70;

export function sortableList({ isBusy = () => false, onMove }) {
  let drag = null;

  function rows(list) {
    return [...list.children].filter((node) => node.dataset.itemId && !node.classList.contains("is-dragging"));
  }

  function place(y) {
    const before = rows(drag.list).find((node) => {
      const rect = node.getBoundingClientRect();
      return y < rect.top + rect.height / 2;
    });
    if (before) before.before(drag.placeholder);
    else drag.list.append(drag.placeholder);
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
    if (!drag.started) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_START_PX) return;
      drag.started = true;
      const rect = drag.row.getBoundingClientRect();
      drag.ghost = drag.row.cloneNode(true);
      drag.ghost.classList.add("ck-ghost", "ck-ghost-row");
      drag.ghost.setAttribute("aria-hidden", "true");
      drag.ghost.style.width = `${rect.width}px`;
      document.body.append(drag.ghost);
      drag.placeholder = el("li", { class: "ck-placeholder ck-row-placeholder", "aria-hidden": "true" });
      drag.placeholder.style.height = `${rect.height}px`;
      drag.row.after(drag.placeholder);
      drag.row.classList.add("is-dragging");
      document.body.classList.add("ck-dragging");
      drag.frame = requestAnimationFrame(scroll);
    }
    event.preventDefault();
    drag.ghost.style.transform = `translate(${drag.left}px, ${event.clientY - drag.offsetY}px)`;
    place(event.clientY);
  }

  function end(event, cancelled = false) {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    const current = drag;
    drag = null;
    cancelAnimationFrame(current.frame);
    current.handle.releasePointerCapture?.(current.pointerId);
    document.body.classList.remove("ck-dragging");
    if (!current.started) return;
    current.ghost.remove();
    const index = [...current.list.children]
      .filter((node) => node === current.placeholder || (node.dataset.itemId && !node.classList.contains("is-dragging")))
      .indexOf(current.placeholder);
    current.placeholder.remove();
    current.row.classList.remove("is-dragging");
    if (cancelled || index < 0 || index === current.fromIndex) return;
    onMove(current.id, index);
  }

  const onUp = (event) => end(event);
  const onCancel = (event) => end(event, true);
  const onKey = (event) => { if (event.key === "Escape" && drag) end(null, true); };
  document.addEventListener("pointermove", onPointerMove, { passive: false });
  document.addEventListener("pointerup", onUp);
  document.addEventListener("pointercancel", onCancel);
  document.addEventListener("keydown", onKey);

  return {
    // Call from the handle's pointerdown.
    start(event, row) {
      if (isBusy() || event.button > 0) return;
      const handle = event.currentTarget;
      handle.setPointerCapture?.(event.pointerId);
      const rect = row.getBoundingClientRect();
      const list = row.parentElement;
      drag = {
        id: row.dataset.itemId,
        row,
        list,
        handle,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        offsetY: event.clientY - rect.top,
        left: rect.left,
        y: event.clientY,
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
