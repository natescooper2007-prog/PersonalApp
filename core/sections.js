// The one list of sections. To add a section: create sections/<id>/ (index.js, routes.js),
// public/sections/<id>/view.js, a migration for its tables, and add it here.
// Order = order in the bottom nav (placement "tab") or on the More page (placement "more").

const SECTIONS = [
  require("../sections/home"),
  require("../sections/school"),
  require("../sections/workouts"),
  require("../sections/cooking"),
  require("../sections/triathlon"),
  require("../sections/dragonvale"),
  require("../sections/ideas"),
  require("../sections/work"),
  require("../sections/settings")
];

// Page path for a section: Home is "/", the rest are "/<id>".
function sectionPath(section) {
  return section.id === "home" ? "/" : `/${section.id}`;
}

// What the browser needs to draw the nav (served as /js/section-registry.js).
function publicSections(sections = SECTIONS) {
  return sections.map(({ id, title, icon, placement, subpages }) => ({
    id,
    title,
    icon,
    placement,
    path: sectionPath({ id }),
    ...(subpages && { subpages: true })
  }));
}

module.exports = { SECTIONS, sectionPath, publicSections };
