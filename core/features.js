// The one list of features in the app. Everything reads from here: the bottom bar, More,
// Home cards, Settings → Connections, the route gate (a feature that's off answers 404),
// background syncs and the Claude cap. Who has what is in core/feature-access.js.
//
// A section is a top-level feature with its own folder (sections/<id>/ with a router,
// public/sections/<id>/view.js). A part is a sub-feature of a section (parent): it owns
// some of the section's pages and API paths. "base" parts are always on with their
// section (shown ticked and locked in Admin). "system" features (Home, Settings, Admin)
// are never in the checklist: Home and Settings are always on, Admin is for owners.
//
// Fields:
//   id, title, icon, description (one line)
//   parent        section id for a part; absent for a section
//   module        sections/<module> for a section with a router (createRouter)
//   route         a section's page path ("/" for Home, "/<id>" otherwise)
//   subpages      the section has pages below its route (/work/contacts/3)
//   pages         a part's page paths under its section, as prefixes ("/log" = /workouts/log…)
//   otherPages    full page paths it owns in another section (School owns /settings/courses)
//   api           a part's first path segments under /api/<section> ("syllabus-uploads")
//   connections   connection kinds it needs (Settings → Connections shows their cards)
//   setup         { kind, text } for Home's Get started card while that connection is missing
//   claude        Claude cap counters it uses (core/claude-usage.js FEATURES)
//   defaultOn     on for new accounts from an invite
//   system        "always" (Home, Settings) or "owner" (Admin)
//
// To add one, see "Adding a feature" in CLAUDE.md (npm run feature:new <id> "<Title>").

const FEATURES = [
  { id: "home", title: "Home", icon: "home", module: "home", route: "/", system: "always",
    description: "Today's checklist, to-dos and reminders." },

  { id: "school", title: "School", icon: "school", module: "school", route: "/school", defaultOn: true,
    description: "Courses and deadlines in one list." },
  { id: "school.deadlines", parent: "school", title: "Manual deadlines", icon: "calendar", base: true,
    otherPages: ["/settings/courses"], api: ["deadlines", "courses", "home-upcoming", "calendar"],
    description: "Add deadlines and courses by hand." },
  { id: "school.brightspace", parent: "school", title: "Brightspace feed", icon: "sync", defaultOn: true,
    connections: ["brightspace"], claude: ["course_review"],
    setup: { kind: "brightspace", text: "Connect your myCourses calendar" },
    description: "Brings in Brightspace due dates every hour." },
  { id: "school.calendar", parent: "school", title: "Google Calendar", icon: "calendar", defaultOn: true,
    api: ["schedule"], connections: ["google_calendar"], claude: ["course_review"],
    setup: { kind: "google_calendar", text: "Connect Google Calendar for your class schedule" },
    description: "Shows your classes and fills in course names." },
  { id: "school.syllabus", parent: "school", title: "Syllabus upload", icon: "book", defaultOn: false,
    api: ["syllabus-uploads"], claude: ["syllabus"],
    description: "Upload a syllabus PDF; Claude finds the deadlines for you to review." },
  { id: "school.email", parent: "school", title: "Email intake", icon: "mail", defaultOn: false,
    api: ["pending", "email-messages"], connections: ["email_intake"], claude: ["email"],
    setup: { kind: "email_intake", text: "Set up Gmail deadline emails" },
    description: "School emails from Gmail become deadlines to approve." },

  { id: "workouts", title: "Workouts", icon: "workouts", module: "workouts", route: "/workouts", subpages: true, defaultOn: true,
    description: "Log workouts and see your week." },
  { id: "workouts.quick", parent: "workouts", title: "Quick log", icon: "check", base: true,
    api: ["logs", "calendar"],
    description: "One tap for legs, chest, back, shoulders or stretch." },
  { id: "workouts.manual", parent: "workouts", title: "Manual workouts", icon: "edit", defaultOn: true,
    pages: ["/log"], api: ["manual"],
    description: "Log a run, ride or swim with distance and time." },
  { id: "workouts.garmin", parent: "workouts", title: "Garmin", icon: "sync", defaultOn: false,
    api: ["garmin"], connections: ["garmin"],
    setup: { kind: "garmin", text: "Connect Garmin to bring in your activities" },
    description: "Brings in your Garmin Connect activities every hour." },

  { id: "cooking", title: "Cooking", icon: "cooking", module: "cooking", route: "/cooking", defaultOn: false,
    description: "Grocery list and recipe board." },
  { id: "cooking.mealplan", parent: "cooking", title: "Meal plan", icon: "calendar", defaultOn: false,
    api: ["meals", "meal-settings"], connections: ["recipe_site", "google_calendar"],
    setup: { kind: "google_calendar", text: "Connect Google to put your meal plan in a Meals calendar" },
    description: "A weekly planner above the grocery list, synced with a Meals calendar in Google." },
  { id: "cooking.grocery", parent: "cooking", title: "Grocery list", icon: "cooking", defaultOn: false,
    api: ["grocery"], connections: ["recipe_site"], claude: ["grocery"],
    setup: { kind: "recipe_site", text: "Connect your recipe site for the grocery list" },
    description: "The grocery list from Nate's Kitchen, sorted by aisle." },
  { id: "cooking.sometimes", parent: "cooking", title: "Sometimes and Costco lists", icon: "note", defaultOn: false,
    api: ["sometimes", "costco"],
    description: "Things you buy now and then, one tap to the grocery list." },
  { id: "cooking.board", parent: "cooking", title: "Recipe board", icon: "book", defaultOn: false,
    api: ["cards", "recipes"], connections: ["recipe_site"],
    setup: { kind: "recipe_site", text: "Connect your recipe site for the recipe board" },
    description: "Plan meals from your recipe site's recipes." },

  { id: "triathlon", title: "Triathlon", icon: "triathlon", module: "triathlon", route: "/triathlon", defaultOn: false,
    description: "Packing checklists for swim, bike, run and race day." },

  { id: "dragonvale", title: "DragonVale", icon: "dragon", module: "dragonvale", route: "/dragonvale", subpages: true, defaultOn: false,
    description: "Track your dragons and plan breeding." },
  { id: "dragonvale.owned", parent: "dragonvale", title: "Owned dragons and events", icon: "egg", base: true,
    api: ["home", "dragons", "owned", "favorites", "event", "settings", "refresh", "outcomes"],
    description: "Mark the dragons you own and the current event." },
  { id: "dragonvale.dragonarium", parent: "dragonvale", title: "Dragonarium", icon: "dragon", defaultOn: false,
    pages: ["/dragonarium"], api: ["sections"],
    description: "Every Dragonarium section and what you're missing." },
  { id: "dragonvale.breeding", parent: "dragonvale", title: "Breeding", icon: "egg", defaultOn: false,
    pages: ["/breeding"], api: ["breeding", "children"],
    description: "Your breeding list with the best pairs and odds." },
  { id: "dragonvale.rift", parent: "dragonvale", title: "Rift breeding", icon: "rift", defaultOn: false,
    pages: ["/rift"], api: ["rift"],
    description: "Rift dragons by trait, and what you can breed now." },
  { id: "dragonvale.pathways", parent: "dragonvale", title: "Pathways", icon: "path", defaultOn: false,
    pages: ["/pathways"], api: ["pathway"],
    description: "Step-by-step routes to a dragon you want." },
  { id: "dragonvale.available", parent: "dragonvale", title: "Available now", icon: "sparkle", defaultOn: false,
    pages: ["/available"], api: ["available"],
    description: "Dragons you don't own that you can breed now." },
  { id: "dragonvale.checklist", parent: "dragonvale", title: "Checklist sheet", icon: "check", defaultOn: false,
    api: ["checklist"], connections: ["dragonvale_sheet"],
    setup: { kind: "dragonvale_sheet", text: "Connect your DragonVale checklist sheet" },
    description: "Ticks your owned dragons in your Google Sheet." },

  { id: "ideas", title: "Ideas", icon: "idea", route: "/ideas", defaultOn: true,
    description: "Ideas to keep, and move to your to-dos when it's time." },

  { id: "work", title: "Work", icon: "briefcase", module: "work", route: "/work", subpages: true, defaultOn: false,
    description: "Networking, job applications and resumes." },
  { id: "work.contacts", parent: "work", title: "Networking contacts", icon: "people", defaultOn: false,
    pages: ["/contacts", "/notes", "/setup"], api: ["contacts", "interactions", "follow-ups", "setup", "sync", "notes"],
    connections: ["work_sheet"],
    setup: { kind: "work_sheet", text: "Connect your Work Google Sheet" },
    description: "Contacts by stage, follow-ups and notes, synced with your sheet." },
  { id: "work.applications", parent: "work", title: "Job applications", icon: "briefcase", defaultOn: false,
    pages: ["/applications", "/accounts"],
    api: ["applications", "application-dates", "application-activity", "applications-settings", "accounts"],
    connections: ["work_sheet"], claude: ["job_extract"],
    setup: { kind: "work_sheet", text: "Connect your Work Google Sheet" },
    description: "Applications, dates and job-site logins; Claude quick add from a posting." },
  { id: "work.resumes", parent: "work", title: "Resume builder", icon: "note", defaultOn: false,
    pages: ["/resumes"], api: ["resumes", "resume-setup"], connections: ["portfolio"], claude: ["resume"],
    setup: { kind: "portfolio", text: "Connect your portfolio site for resumes" },
    description: "One-page resumes tailored to a job from your portfolio." },

  // Plan Workouts: the Workouts calendar without quick logs, with Oura instead of Garmin.
  // Manual workouts are the same rows (manual_workouts) in both sections.
  { id: "plan-workouts", title: "Plan Workouts", icon: "calendar", module: "plan-workouts", route: "/plan-workouts", subpages: true, defaultOn: false,
    description: "Plan workouts ahead, log them, and see days since and your Oura workouts." },
  { id: "plan-workouts.log", parent: "plan-workouts", title: "Calendar and manual workouts", icon: "edit", base: true,
    pages: ["/log"], api: ["calendar", "manual"],
    description: "Month calendar, days since and workouts you log by hand." },
  { id: "plan-workouts.plan", parent: "plan-workouts", title: "Planned workouts", icon: "calendar", base: true,
    pages: ["/plan"], api: ["planned"], connections: ["google_calendar"],
    setup: { kind: "google_calendar", text: "Connect Google to put planned workouts in a Workouts calendar" },
    description: "Plan workouts ahead, repeat them weekly and sync them with a Workouts calendar in Google." },
  { id: "plan-workouts.oura", parent: "plan-workouts", title: "Oura", icon: "sync", defaultOn: false,
    api: ["oura"], connections: ["oura"],
    setup: { kind: "oura", text: "Connect Oura to bring in your workouts" },
    description: "Brings in your Oura workouts every hour. Never sent to Claude." },

  { id: "shopping", title: "Shopping", icon: "bag", module: "shopping", route: "/shopping", subpages: true, defaultOn: false,
    claude: ["shopping"],
    description: "Brands you like, by category, from your own notes." },

  { id: "budget", title: "Budget", icon: "wallet", module: "budget", route: "/budget", subpages: true, defaultOn: false,
    connections: ["budget_sheet"], claude: ["budget"],
    description: "Your bank CSV sorted into your own categories, Necessary vs Unnecessary, by month, with your Google Sheet." },

  // feature:new adds new sections above this line (so Settings and Admin stay last).

  { id: "settings", title: "Settings", icon: "settings", module: "settings", route: "/settings", subpages: true, system: "always",
    description: "Your account, connections and sections." },
  { id: "admin", title: "Admin", icon: "people", module: "admin", route: "/admin", subpages: true, system: "owner",
    description: "Invites, accounts and features." }
];

const BY_ID = new Map(FEATURES.map((feature) => [feature.id, feature]));
const SECTIONS = FEATURES.filter((feature) => !feature.parent);
const PARTS = FEATURES.filter((feature) => feature.parent);
// What Admin ticks: every non-system section and part, in registry order.
const CHOOSABLE = FEATURES.filter((feature) => !feature.system && !feature.base);
// Sections that can be pinned to the bottom bar (Home and More are fixed around them).
const PINNABLE = SECTIONS.filter((feature) => !feature.system);
const NAV_SIZE = 3;

function getFeature(id) {
  return BY_ID.get(id) || null;
}

function partsOf(sectionId) {
  return PARTS.filter((part) => part.parent === sectionId);
}

// The part that owns /api/<section>/<segment>…, or null (the section itself).
function apiFeature(sectionId, segment) {
  return PARTS.find((part) => part.parent === sectionId && part.api?.includes(segment)) || null;
}

// The feature that owns a page path: { section, part } or null if no section matches.
function pageFeature(pathname) {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const section = SECTIONS.find((feature) => feature.route === clean) ||
    SECTIONS.find((feature) => feature.subpages && feature.route !== "/" && clean.startsWith(`${feature.route}/`));
  if (!section) return null;
  const under = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`);
  // A page owned from another section (Settings → Courses needs School).
  const owner = PARTS.find((part) => part.otherPages?.some((page) => under(clean, page)));
  if (owner) return { section: getFeature(owner.parent), part: owner };
  const rest = clean.slice(section.route.length);
  const part = partsOf(section.id).find((candidate) => candidate.pages?.some((page) => under(rest, page)));
  return { section, part: part || null };
}

// Connection kind -> the features that need it (a card shows if any of them is on).
function featuresNeeding(kind) {
  return FEATURES.filter((feature) => feature.connections?.includes(kind)).map((feature) => feature.id);
}
// Connections that are an OAuth sign-in (oauth_connections) rather than a saved key.
const OAUTH_KINDS = ["google_calendar", "oura"];
const CONNECTION_KINDS = [...new Set(FEATURES.flatMap((feature) => feature.connections || []))];

// Claude counter -> the features that use it (a call is allowed if any of them is on).
function featuresUsingClaude(counter) {
  return FEATURES.filter((feature) => feature.claude?.includes(counter)).map((feature) => feature.id);
}

// The routers to mount at /api/<id>: one per section with a module (loaded here, not at
// the top, so core modules can require this file without a cycle).
function sectionRouters() {
  return SECTIONS.filter((feature) => feature.module).map((feature) => ({
    id: feature.id,
    createRouter: require(`../sections/${feature.module}`).createRouter
  }));
}

// What the browser needs (served as /js/section-registry.js).
function publicRegistry() {
  return FEATURES.map((feature) => {
    const out = { id: feature.id, title: feature.title, icon: feature.icon, description: feature.description };
    if (feature.parent) out.parent = feature.parent;
    if (!feature.parent) out.path = feature.route;
    for (const key of ["subpages", "base", "system", "pages", "otherPages", "connections", "claude", "setup"]) {
      if (feature[key] !== undefined) out[key] = feature[key];
    }
    return out;
  });
}

module.exports = {
  CHOOSABLE,
  CONNECTION_KINDS,
  OAUTH_KINDS,
  FEATURES,
  NAV_SIZE,
  PARTS,
  PINNABLE,
  SECTIONS,
  apiFeature,
  featuresNeeding,
  featuresUsingClaude,
  getFeature,
  pageFeature,
  partsOf,
  publicRegistry,
  sectionRouters
};
