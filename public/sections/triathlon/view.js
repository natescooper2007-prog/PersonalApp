// Triathlon view. Placeholder until its build step (see SPEC.md).
import { emptyState } from "../../js/ui.js";

export function render(root) {
  root.append(emptyState({
    iconName: "triathlon",
    title: "Triathlon",
    text: "Swim, bike, run and race-day checklists are coming."
  }));
}
