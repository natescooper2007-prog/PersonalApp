// Workouts section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "workouts",
  title: "Workouts",
  icon: "workouts",
  placement: "tab",
  // Has its own sub-pages: /workouts/log (new workout) and /workouts/log/<id> (edit).
  subpages: true,
  createRouter
};
