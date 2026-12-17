// Triathlon section: server-side module. See SPEC.md and core/sections.js.
const { createRouter } = require("./routes");

module.exports = {
  id: "triathlon",
  title: "Triathlon",
  icon: "triathlon",
  placement: "more",
  createRouter
};
