// API routes for Workouts, mounted at /api/workouts behind login.
// Step 9 adds the quick log, history and Strava.
const express = require("express");

function createRouter(_deps) { // _deps: { database }
  const router = express.Router();
  return router;
}

module.exports = { createRouter };
