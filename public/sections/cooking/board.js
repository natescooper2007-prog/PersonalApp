// Recipe idea board: Want to make / Have the stuff to make / Want to add to my
// website. On a phone one column shows at a time (tabs with counts); from 720px
// all three sit side by side. Drag a card by its handle to reorder it, into
// another column, or onto a tab (it lands at the top of that column). The "…"
// menu does the same without dragging.
import { el } from "../../js/ui.js";
import { icon } from "../../js/icons.js";

const COLUMNS = [
  { id: "want", label: "Want to make", short: "Want to make" },
  { id: "have", label: "Have the stuff to make", short: "Have the stuff" },
  { id: "site", label: "Want to add to my website", short: "Add to website" }
];
const DRAG_START_PX = 4;
const EDGE_PX = 70;

function setChildren(node, ...children) {
  node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
}

function columnLabel(id) {
  return COLUMNS.find((column) => column.id === id)?.label || id;
}

export function renderBoard(root, { api }) {
  const state = {
    columns: null,
    loadError: null,
    active: "want",
    menuId: null,
    editingId: null,
    confirmDeleteId: null,
    adding: false,
    addMode: "own",
    pickerQuery: "",
    pickerResults: null,
    pickerError: null,
    busy: false,
    message: null
  };
  let disposed = false;
  let drag = null;
  let pickerTimer = null;
  let pickerRequest = 0;

  const body = el("div", { class: "ck-board-body" });
  root.replaceChildren(body);

  function say(text, type = "info") {
    state.message = text ? { text, type } : null;
  }

  function allCards() {
    return COLUMNS.flatMap((column) => state.columns[column.id]);
  }

  function findCard(id) {
    return allCards().find((card) => card.id === id) || null;
  }

  async function load() {
    try {
      state.columns = (await api.get("/api/cooking/cards")).columns;
      state.loadError = null;
    } catch (error) {
      state.loadError = error;
    }
  }

  async function run(action, { success } = {}) {
    if (state.busy) return;
    state.busy = true;
    say("");
    try {
      await action();
      if (success) say(typeof success === "function" ? success() : success);
    } catch (error) {
      say(error.message, "error");
      if (error.status === 409 || error.status === 404) await load();
    } finally {
      state.busy = false;
      if (!disposed) draw();
    }
  }

  // Saves the whole order. The board is updated first so the drop feels instant.
  function saveOrder(columns, message) {
    const previous = state.columns;
    state.columns = columns;
    draw();
    const payload = Object.fromEntries(COLUMNS.map((column) => [column.id, columns[column.id].map((card) => card.id)]));
    run(async () => {
      try {
        state.columns = (await api.put("/api/cooking/cards/order", { columns: payload })).columns;
      } catch (error) {
        state.columns = previous;
        throw error;
      }
    }, { success: message });
  }

  function moveCard(cardId, toColumn, toIndex) {
    const columns = Object.fromEntries(COLUMNS.map((column) => [column.id, [...state.columns[column.id]]]));
    let card = null;
    for (const column of COLUMNS) {
      const index = columns[column.id].findIndex((entry) => entry.id === cardId);
      if (index >= 0) [card] = columns[column.id].splice(index, 1);
    }
    if (!card) return;
    const from = card.column;
    card = { ...card, column: toColumn };
    const target = columns[toColumn];
    target.splice(Math.max(0, Math.min(toIndex, target.length)), 0, card);
    saveOrder(columns, from === toColumn ? "Order saved." : `Moved “${card.title}” to ${columnLabel(toColumn)}.`);
  }

  // ---- Drag and drop (pointer events: mouse, touch and pen) ----

  function startDrag(event, card, cardNode) {
    if (state.busy || event.button > 0) return;
    const handle = event.currentTarget;
    handle.setPointerCapture?.(event.pointerId);
    const rect = cardNode.getBoundingClientRect();
    drag = {
      card,
      cardNode,
      handle,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      started: false,
      ghost: null,
      placeholder: null,
      target: null,
      lastY: event.clientY,
      scrollFrame: null
    };
    event.preventDefault();
  }

  function beginDragVisuals() {
    drag.started = true;
    const ghost = drag.cardNode.cloneNode(true);
    ghost.classList.add("ck-ghost");
    ghost.removeAttribute("id");
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.width = `${drag.width}px`;
    document.body.append(ghost);
    drag.ghost = ghost;
    drag.placeholder = el("li", { class: "ck-placeholder", "aria-hidden": "true" });
    drag.placeholder.style.height = `${drag.cardNode.offsetHeight}px`;
    drag.cardNode.classList.add("is-dragging");
    drag.cardNode.after(drag.placeholder);
    document.body.classList.add("ck-dragging");
  }

  function dropTargetAt(x, y) {
    const node = document.elementFromPoint(x, y);
    const tab = node?.closest?.("[data-drop-tab]");
    if (tab) return { kind: "tab", column: tab.dataset.dropTab, node: tab };
    const list = node?.closest?.("[data-drop-column]");
    // A drop below a column's last card (on its empty space) still counts.
    let column = list || node?.closest?.(".ck-column")?.querySelector("[data-drop-column]");
    // Side by side, the empty space under a shorter column counts as that column.
    if (!column && node?.closest?.(".ck-columns")) {
      column = [...body.querySelectorAll("[data-drop-column]")].find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.width > 0 && x >= rect.left && x <= rect.right;
      });
    }
    return column ? { kind: "list", column: column.dataset.dropColumn, node: column } : null;
  }

  function placePlaceholder(list, y) {
    const cards = [...list.querySelectorAll(":scope > .ck-card:not(.is-dragging)")];
    const before = cards.find((node) => {
      const rect = node.getBoundingClientRect();
      return y < rect.top + rect.height / 2;
    });
    if (before) before.before(drag.placeholder);
    else list.append(drag.placeholder);
  }

  function setTabHighlight(node) {
    for (const tab of body.querySelectorAll("[data-drop-tab]")) tab.classList.toggle("is-drop-target", tab === node);
  }

  function autoScroll() {
    if (!drag?.started) return;
    const y = drag.lastY;
    const step = y < EDGE_PX ? -Math.ceil((EDGE_PX - y) / 6) : y > window.innerHeight - EDGE_PX ? Math.ceil((y - (window.innerHeight - EDGE_PX)) / 6) : 0;
    if (step) {
      window.scrollBy(0, step);
      updateTarget(drag.lastX, drag.lastY);
    }
    drag.scrollFrame = requestAnimationFrame(autoScroll);
  }

  function updateTarget(x, y) {
    const target = dropTargetAt(x, y);
    drag.target = target;
    setTabHighlight(target?.kind === "tab" ? target.node : null);
    drag.placeholder.hidden = target?.kind === "tab";
    if (target?.kind === "list") placePlaceholder(target.node, y);
  }

  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    if (!drag.started) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_START_PX) return;
      beginDragVisuals();
      drag.scrollFrame = requestAnimationFrame(autoScroll);
    }
    event.preventDefault();
    drag.ghost.style.transform = `translate(${event.clientX - drag.offsetX}px, ${event.clientY - drag.offsetY}px)`;
    updateTarget(event.clientX, event.clientY);
  }

  function endDrag(event, cancelled = false) {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    const current = drag;
    drag = null;
    cancelAnimationFrame(current.scrollFrame);
    current.handle.releasePointerCapture?.(current.pointerId);
    document.body.classList.remove("ck-dragging");
    if (!current.started) return;
    current.ghost.remove();
    setTabHighlight(null);
    const target = current.target;
    let toColumn = null;
    let toIndex = 0;
    if (!cancelled && target?.kind === "tab") {
      toColumn = target.column;
      toIndex = 0;
    } else if (!cancelled && target?.kind === "list" && !current.placeholder.hidden) {
      toColumn = target.column;
      toIndex = [...target.node.children]
        .filter((node) => node === current.placeholder || (node.classList.contains("ck-card") && !node.classList.contains("is-dragging")))
        .indexOf(current.placeholder);
    }
    current.placeholder.remove();
    current.cardNode.classList.remove("is-dragging");
    if (toColumn === null || toIndex < 0) return;
    const fromList = state.columns[current.card.column];
    const fromIndex = fromList.findIndex((card) => card.id === current.card.id);
    if (toColumn === current.card.column && toIndex === fromIndex) return;
    moveCard(current.card.id, toColumn, toIndex);
  }

  const onPointerUp = (event) => endDrag(event);
  const onPointerCancel = (event) => endDrag(event, true);
  const onKeyDown = (event) => { if (event.key === "Escape" && drag) endDrag(null, true); };
  document.addEventListener("pointermove", onPointerMove, { passive: false });
  document.addEventListener("pointerup", onPointerUp);
  document.addEventListener("pointercancel", onPointerCancel);
  document.addEventListener("keydown", onKeyDown);

  // ---- Cards ----

  function cardMenu(card, index, list) {
    const others = COLUMNS.filter((column) => column.id !== card.column);
    return el("div", { class: "ck-card-menu" },
      el("p", { class: "ck-menu-label" }, "Move to"),
      el("div", { class: "ck-menu-row" },
        others.map((column) => el("button", {
          type: "button",
          class: "button button-secondary",
          disabled: state.busy,
          onclick: () => { state.menuId = null; moveCard(card.id, column.id, 0); }
        }, column.short))
      ),
      el("div", { class: "ck-menu-row" },
        el("button", {
          type: "button",
          class: "button button-secondary",
          disabled: state.busy || index === 0,
          onclick: () => moveCard(card.id, card.column, index - 1)
        }, "Move up"),
        el("button", {
          type: "button",
          class: "button button-secondary",
          disabled: state.busy || index === list.length - 1,
          onclick: () => moveCard(card.id, card.column, index + 1)
        }, "Move down")
      ),
      el("div", { class: "ck-menu-row" },
        el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: () => { state.editingId = card.id; state.menuId = null; draw(); }
        }, icon("edit"), "Edit"),
        el("button", {
          type: "button",
          class: "button button-danger",
          onclick: () => { state.confirmDeleteId = card.id; state.menuId = null; draw(); }
        }, icon("trash"), "Delete")
      )
    );
  }

  function deleteConfirm(card) {
    return el("div", { class: "ck-card-menu ck-confirm", role: "group", "aria-label": "Delete card" },
      el("p", {}, `Delete “${card.title}”?`),
      el("div", { class: "ck-menu-row" },
        el("button", {
          type: "button",
          class: "button button-danger",
          disabled: state.busy,
          onclick: () => run(async () => {
            await api.delete(`/api/cooking/cards/${card.id}`);
            state.confirmDeleteId = null;
            state.columns[card.column] = state.columns[card.column].filter((entry) => entry.id !== card.id);
          }, { success: "Card deleted." })
        }, "Delete"),
        el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: () => { state.confirmDeleteId = null; draw(); }
        }, "Cancel")
      )
    );
  }

  function cardFields(values, { withLink = true } = {}) {
    const title = el("input", { class: "form-control", name: "title", maxlength: "200", value: values.title || "", autocomplete: "off" });
    const link = withLink
      ? el("input", { class: "form-control", name: "link", type: "url", inputmode: "url", maxlength: "500", value: values.link || "", placeholder: "https://", autocomplete: "off" })
      : null;
    const note = el("textarea", { class: "form-control ck-note-input", name: "note", maxlength: "1000", rows: "3" }, values.note || "");
    return {
      title,
      link,
      note,
      nodes: [
        el("label", { class: "ck-field" }, el("span", {}, "Title"), title),
        link ? el("label", { class: "ck-field" }, el("span", {}, "Link"), link) : null,
        el("label", { class: "ck-field" }, el("span", {}, "Note"), note)
      ]
    };
  }

  function editForm(card) {
    const fields = cardFields(card, { withLink: !card.recipeId });
    queueMicrotask(() => fields.title.focus());
    return el("form", {
      class: "ck-card-form",
      onsubmit: (event) => {
        event.preventDefault();
        const changes = { title: fields.title.value, note: fields.note.value };
        if (fields.link) changes.link = fields.link.value;
        run(async () => {
          const { card: saved } = await api.patch(`/api/cooking/cards/${card.id}`, changes);
          state.editingId = null;
          state.columns[saved.column] = state.columns[saved.column].map((entry) => entry.id === saved.id ? saved : entry);
        }, { success: "Card saved." });
      }
    },
    fields.nodes,
    el("div", { class: "form-actions" },
      el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Save"),
      el("button", { type: "button", class: "button button-secondary", onclick: () => { state.editingId = null; draw(); } }, "Cancel")
    ));
  }

  function cardNode(card, index, list) {
    if (state.editingId === card.id) {
      return el("li", { class: "ck-card card is-editing" }, editForm(card));
    }
    const href = card.recipeUrl || card.link;
    const menuOpen = state.menuId === card.id;
    const node = el("li", { class: "ck-card card", "data-card-id": card.id });
    const handle = el("button", {
      type: "button",
      class: "ck-handle",
      "aria-label": `Drag “${card.title}”. Use the … menu to move it without dragging.`
    }, icon("grip"));
    handle.addEventListener("pointerdown", (event) => startDrag(event, card, node));
    handle.addEventListener("click", (event) => event.preventDefault());

    setChildren(node,
      el("div", { class: "ck-card-line" },
        handle,
        el("div", { class: "ck-card-copy" },
          href
            ? el("a", { class: "ck-card-title", href, target: "_blank", rel: "noopener noreferrer" },
              el("span", {}, card.title), icon("external", "ck-external"))
            : el("p", { class: "ck-card-title" }, card.title),
          card.recipeId ? el("span", { class: "chip ck-site-chip" }, "On my website") : null,
          card.link && !card.recipeId ? el("span", { class: "ck-card-host muted" }, (() => {
            try { return new URL(card.link).hostname.replace(/^www\./, ""); } catch { return ""; }
          })()) : null,
          card.note ? el("p", { class: "ck-card-note" }, card.note) : null
        ),
        el("button", {
          type: "button",
          class: "ck-more-button",
          "aria-label": `More for “${card.title}”`,
          "aria-expanded": menuOpen ? "true" : "false",
          onclick: () => { state.menuId = menuOpen ? null : card.id; state.confirmDeleteId = null; draw(); }
        }, icon("more"))
      ),
      menuOpen ? cardMenu(card, index, list) : null,
      state.confirmDeleteId === card.id ? deleteConfirm(card) : null
    );
    return node;
  }

  // ---- Add a card ----

  function searchRecipes(query) {
    clearTimeout(pickerTimer);
    state.pickerQuery = query;
    pickerTimer = setTimeout(async () => {
      const request = ++pickerRequest;
      try {
        const { recipes } = await api.get(`/api/cooking/recipes?q=${encodeURIComponent(query.trim())}`);
        if (request !== pickerRequest || disposed) return;
        state.pickerResults = recipes;
        state.pickerError = null;
      } catch (error) {
        if (request !== pickerRequest || disposed) return;
        state.pickerError = error.message;
      }
      drawPickerResults();
    }, 250);
  }

  const pickerList = el("div", { class: "ck-picker-results" });

  function drawPickerResults() {
    if (state.pickerError) {
      setChildren(pickerList, el("p", { class: "ck-status is-error" }, state.pickerError));
      return;
    }
    if (!state.pickerResults) {
      setChildren(pickerList, el("p", { class: "muted" }, "Loading your recipes…"));
      return;
    }
    if (!state.pickerResults.length) {
      setChildren(pickerList, el("p", { class: "muted" }, "No recipes match."));
      return;
    }
    const onBoard = new Set(allCards().map((card) => card.recipeId).filter(Boolean));
    setChildren(pickerList, el("ul", { class: "ck-picker-list" },
      state.pickerResults.map((recipe) => el("li", {},
        el("button", {
          type: "button",
          class: "ck-picker-item",
          disabled: state.busy,
          onclick: () => addCard({ recipeId: recipe.id })
        },
        el("span", { class: "ck-picker-title" }, recipe.title),
        onBoard.has(recipe.id) ? el("span", { class: "chip" }, "On the board") : null,
        recipe.tags.length ? el("span", { class: "ck-picker-tags muted" }, recipe.tags.slice(0, 3).join(" · ")) : null
        )
      ))
    ));
  }

  function addCard(values) {
    const column = state.active;
    run(async () => {
      const { card } = await api.post("/api/cooking/cards", { ...values, column });
      state.columns[card.column] = [card, ...state.columns[card.column]];
      state.adding = false;
    }, { success: () => `Added to ${columnLabel(column)}.` });
  }

  function addPanel() {
    const modeTabs = el("div", { class: "segmented-control ck-mode-tabs", role: "tablist", "aria-label": "How to add a card" },
      [["own", "Title, link or note"], ["site", "From my website"]].map(([mode, label]) => el("button", {
        type: "button",
        role: "tab",
        class: `segmented-tab${state.addMode === mode ? " active" : ""}`,
        "aria-selected": state.addMode === mode ? "true" : "false",
        onclick: () => {
          state.addMode = mode;
          if (mode === "site" && !state.pickerResults) searchRecipes(state.pickerQuery);
          draw();
        }
      }, label))
    );
    let content;
    if (state.addMode === "site") {
      const search = el("input", {
        class: "form-control",
        type: "search",
        placeholder: "Search your recipes",
        "aria-label": "Search your recipes",
        value: state.pickerQuery,
        autocomplete: "off"
      });
      search.addEventListener("input", () => searchRecipes(search.value));
      queueMicrotask(() => search.focus());
      drawPickerResults();
      content = el("div", { class: "ck-picker" }, el("label", { class: "ck-search" }, icon("search"), search), pickerList);
    } else {
      const fields = cardFields({});
      queueMicrotask(() => fields.title.focus());
      content = el("form", {
        class: "ck-card-form",
        onsubmit: (event) => {
          event.preventDefault();
          addCard({ title: fields.title.value, link: fields.link.value, note: fields.note.value });
        }
      },
      fields.nodes,
      el("div", { class: "form-actions" },
        el("button", { type: "submit", class: "button button-primary", disabled: state.busy }, "Add card")
      ));
    }
    return el("section", { class: "card ck-add-panel", "aria-label": "Add a card" },
      el("div", { class: "ck-add-heading" },
        el("h2", {}, `Add to ${columnLabel(state.active)}`),
        el("button", {
          type: "button",
          class: "button button-secondary",
          onclick: () => { state.adding = false; draw(); }
        }, "Cancel")
      ),
      modeTabs,
      content
    );
  }

  // ---- Page ----

  function draw() {
    if (disposed) return;
    if (state.loadError) {
      setChildren(body, el("div", { class: "card ck-problem" },
        el("h2", {}, "Can't load the recipe board"),
        el("p", {}, state.loadError.message),
        el("button", { type: "button", class: "button button-secondary", onclick: async () => { await load(); draw(); } }, "Try again")
      ));
      return;
    }
    if (!state.columns) {
      setChildren(body, el("p", { class: "muted" }, "Loading your recipe board…"));
      return;
    }
    const tabs = el("div", { class: "segmented-control ck-board-tabs", role: "tablist", "aria-label": "Board columns" },
      COLUMNS.map((column) => el("button", {
        type: "button",
        role: "tab",
        class: `segmented-tab ck-board-tab${state.active === column.id ? " active" : ""}`,
        "aria-selected": state.active === column.id ? "true" : "false",
        "data-drop-tab": column.id,
        onclick: () => { state.active = column.id; state.menuId = null; state.confirmDeleteId = null; draw(); }
      },
      el("span", { class: "ck-tab-label" }, column.short),
      el("span", { class: "ck-tab-count", "aria-label": `${state.columns[column.id].length} cards` }, String(state.columns[column.id].length))
      ))
    );

    const columns = el("div", { class: "ck-columns" },
      COLUMNS.map((column) => {
        const list = state.columns[column.id];
        return el("section", {
          class: `ck-column${state.active === column.id ? " is-active" : " is-hidden-column"}`,
          "aria-labelledby": `ck-col-${column.id}`
        },
        el("div", { class: "ck-column-heading" },
          el("h2", { id: `ck-col-${column.id}` }, column.label, el("span", { class: "ck-column-count muted" }, ` ${list.length}`)),
          el("button", {
            type: "button",
            class: "button button-secondary ck-column-add",
            "aria-label": `Add a card to ${column.label}`,
            onclick: () => { state.active = column.id; state.adding = true; draw(); }
          }, icon("plus"), "Add")
        ),
        el("ul", { class: "ck-card-list", "data-drop-column": column.id },
          list.length
            ? list.map((card, index) => cardNode(card, index, list))
            : el("li", { class: "ck-column-empty muted" }, "No cards yet. Add one, or drag a card here.")
        )
        );
      })
    );

    // Below 720px only .is-active shows (cooking.css); wider, all three do.
    setChildren(body,
      state.message ? el("p", { class: `ck-status${state.message.type === "error" ? " is-error" : ""}`, role: "status" }, state.message.text) : el("p", { class: "ck-status", role: "status" }),
      tabs,
      state.adding ? addPanel() : null,
      columns
    );
  }

  draw();
  load().then(draw);

  return () => {
    disposed = true;
    clearTimeout(pickerTimer);
    if (drag) endDrag(null, true);
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerup", onPointerUp);
    document.removeEventListener("pointercancel", onPointerCancel);
    document.removeEventListener("keydown", onKeyDown);
  };
}
