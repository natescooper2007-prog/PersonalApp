// Cooking view. Placeholder until its build step (see SPEC.md).
import { emptyState } from "../../js/ui.js";

export function render(root) {
  root.append(emptyState({
    iconName: "cooking",
    title: "Cooking",
    text: "Your sorted grocery list and recipe idea board are coming."
  }));
}
