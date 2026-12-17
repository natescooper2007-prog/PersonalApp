// The "More" tab: links to every section with placement "more".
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
