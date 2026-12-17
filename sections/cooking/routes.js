// API routes for Cooking, mounted at /api/cooking behind login.
// Step 11 adds the grocery list and recipe board.
const express = require("express");

function createRouter(_deps) { // _deps: { database }
  const router = express.Router();
  return router;
}

module.exports = { createRouter };
