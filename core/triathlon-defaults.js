// Default triathlon checklists from SPEC.md. Copied into a user's lists the
// first time Triathlon is opened, and used by "Restore default items" (which
// only adds back missing items; it never removes anything).
// An entry's group is null for items outside any group.

const KINDS = ["swim", "run", "bike", "race"];

const DEFAULTS = {
  swim: {
    title: "Swim",
    groups: [{ name: null, items: [
      "Swimsuit or jammer",
      "Goggles (plus a spare pair)",
      "Swim cap",
      "Towel",
      "Flip-flops",
      "Lock for the locker",
      "Water bottle",
      "Pull buoy, kickboard, paddles, fins (if the workout needs them)",
      "Change of clothes/ underwear"
    ] }]
  },
  run: {
    title: "Run",
    groups: [{ name: null, items: [
      "Running shoes",
      "Socks",
      "Shorts or tights, shirt, weather layer",
      "Watch (charged)",
      "Phone and headphones",
      "Water or hydration",
      "Gel for runs over an hour",
      "Hat or sunglasses, sunscreen",
      "Lights or reflective gear if it’s dark"
    ] }]
  },
  bike: {
    title: "Bike",
    groups: [{ name: null, items: [
      "Helmet",
      "Bike shoes",
      "Kit (jersey, bib or shorts)",
      "Two full water bottles",
      "Snacks or gels",
      "Spare tube, tire levers, CO2 or pump, multitool",
      "Bike computer and watch (charged)",
      "Sunglasses, sunscreen",
      "Phone, ID, card",
      "Tires pumped and chain lubed"
    ] }]
  },
  race: {
    title: "Race day",
    groups: [
      { name: "Before the race", items: [
        "Race registration confirmation and photo ID",
        "Race packet: bib, timing chip, bike and helmet stickers, swim cap",
        "Race belt",
        "Pre-race breakfast and water",
        "Directions, parking, wave start time",
        "Transition bag",
        "Small transition towel",
        "Bucket or something to sit on (if allowed)"
      ] },
      { name: "Swim", items: [
        "Wetsuit (and lube or anti-chafe)",
        "Goggles plus a spare pair, tinted and clear",
        "Race swim cap plus my own cap underneath",
        "Tri suit",
        "Earplugs (if used)"
      ] },
      { name: "Bike", items: [
        "Bike, tuned, tires pumped to race pressure",
        "Helmet",
        "Bike shoes (rubber bands to clip them in, if needed)",
        "Sunglasses",
        "Two water bottles plus nutrition",
        "Spare tube, tire levers, CO2, multitool",
        "Bike computer or watch (charged)",
        "Floor pump"
      ] },
      { name: "Run", items: [
        "Running shoes with elastic laces",
        "Socks (if worn)",
        "Hat or visor",
        "Gels"
      ] },
      { name: "After", items: [
        "Dry clothes and warm layer",
        "Sandals",
        "Recovery snack and drink",
        "Plastic bag for wet gear"
      ] },
      { name: "Always", items: [
        "Sunscreen and anti-chafe",
        "Phone, keys, wallet",
        "Any medication I need",
        "Watch and charger the night before"
      ] }
    ]
  }
};

module.exports = { DEFAULTS, KINDS };
