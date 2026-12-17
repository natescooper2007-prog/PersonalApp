// DragonVale view. Placeholder until its build step (see SPEC.md).
import { emptyState } from "../../js/ui.js";

export function render(root) {
  root.append(emptyState({
    iconName: "dragon",
    title: "DragonVale",
    text: "Your Dragonarium, breeding list and pathways are coming."
  }));
}
