// Workouts section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "workouts",
  title: "Workouts",
  icon: "workouts",
  placement: "tab",
  createRouter
};
