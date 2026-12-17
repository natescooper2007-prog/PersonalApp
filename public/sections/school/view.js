// School view. Placeholder until its build step (see SPEC.md).
import { emptyState } from "../../js/ui.js";

export function render(root) {
  root.append(emptyState({
    iconName: "school",
    title: "School",
    text: "Deadlines from Brightspace, your calendar, emails and syllabi will show up here."
  }));
}
