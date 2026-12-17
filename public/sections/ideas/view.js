import { el, emptyState } from "../../js/ui.js";

export async function render(root, { api }) {
  let data;
  try {
    data = await api.get("/api/home/todos?list=ideas");
  } catch (error) {
    root.append(el("p", { class: "view-error" }, error.message));
    return;
  }

  const card = el("div", { class: "card checklist-card" });

  async function renderIdeas() {
    card.replaceChildren();
    if (data.todos.length === 0) {
      card.append(emptyState({ iconName: "idea", title: "No ideas yet", text: "Save something to do someday." }));
    } else {
      card.append(el("ul", { class: "checklist" },
        data.todos.map((idea) =>
          el("li", { class: "checklist-row" },
            el("span", { class: "idea-title" }, idea.title),
            el("span", { class: "row-actions" },
              el("button", {
                type: "button",
                class: "small-button",
                onclick: async () => {
                  await api.patch(`/api/home/todos/${idea.id}`, { list: "get_done" });
                  data.todos = data.todos.filter((entry) => entry.id !== idea.id);
                  renderIdeas();
                }
              }, "Move to get done"),
              el("button", {
                type: "button",
                class: "icon-button danger",
                "aria-label": `Delete ${idea.title}`,
                onclick: async () => {
                  await api.delete(`/api/home/todos/${idea.id}`);
                  data.todos = data.todos.filter((entry) => entry.id !== idea.id);
                  renderIdeas();
                }
              }, "×")
            )
          )
        )
      ));
    }
  }

  renderIdeas();
  const input = el("input", { type: "text", maxlength: "120", placeholder: "Add an idea", "aria-label": "Add an idea" });
  const form = el("form", { class: "add-form" }, input,
    el("button", { type: "submit", class: "button-primary" }, "Add")
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = input.value.trim();
    if (!title) return;
    input.disabled = true;
    try {
      const idea = await api.post("/api/home/todos", { list: "ideas", title });
      data.todos.push(idea);
      input.value = "";
      renderIdeas();
    } finally {
      input.disabled = false;
      input.focus();
    }
  });

  root.append(card, form);
}
