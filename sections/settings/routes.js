// API routes for Settings, mounted at /api/settings behind login.
// Later steps add course nicknames and connected accounts here.
const express = require("express");

function createRouter(_deps) { // _deps: { database }
  const router = express.Router();
  return router;
}

module.exports = { createRouter };
