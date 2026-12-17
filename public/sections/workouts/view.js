// Workouts view. Placeholder until its build step (see SPEC.md).
import { emptyState } from "../../js/ui.js";

export function render(root) {
  root.append(emptyState({
    iconName: "workouts",
    title: "Workouts",
    text: "Quick-log buttons, your history and Strava activities are coming."
  }));
}
