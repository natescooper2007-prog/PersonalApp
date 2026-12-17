// Home section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "home",
  title: "Home",
  icon: "home",
  placement: "tab",
  createRouter
};
