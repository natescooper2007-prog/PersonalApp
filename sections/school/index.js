// School section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "school",
  title: "School",
  icon: "school",
  placement: "tab",
  createRouter
};
