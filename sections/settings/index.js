// Settings section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "settings",
  title: "Settings",
  icon: "settings",
  placement: "more",
  createRouter
};
