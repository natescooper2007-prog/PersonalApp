// Ideas section: server-side module. See SPEC.md and core/sections.js.
// Ideas live in the Home module's todos table (list = 'ideas') so an idea can be moved to
// the "get done" list; the API for them is served by sections/home/routes.js (step 2).
module.exports = {
  id: "ideas",
  title: "Ideas",
  icon: "idea",
  placement: "more"
};
