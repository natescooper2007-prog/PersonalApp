// The "More" tab: every section that is on for you but not in your bottom bar.
import { icon } from "./icons.js";
import { el } from "./ui.js";

export function render(root, { moreSections }) {
  root.append(
    el("ul", { class: "link-list" },
      moreSections.map((section) =>
        el("li", {},
          el("a", { href: section.path },
            icon(section.icon),
            el("span", {}, section.title),
            icon("chevron", "chevron")
          )
        )
      )
    )
  );
}
