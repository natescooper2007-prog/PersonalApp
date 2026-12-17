// API routes for Triathlon, mounted at /api/triathlon behind login.
// Step 12 adds the four checklists.
const express = require("express");

function createRouter(_deps) { // _deps: { database }
  const router = express.Router();
  return router;
}

module.exports = { createRouter };
