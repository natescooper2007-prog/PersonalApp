// Outline icons (24×24, stroke = currentColor). Sections refer to them by name.

const PATHS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h5v-6h4v6h5V9.5"/>',
  school: '<path d="M2 9 12 4l10 5-10 5Z"/><path d="M6 11v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5"/><path d="M22 9v6"/>',
  workouts: '<path d="M6.5 6.5v11M17.5 6.5v11"/><path d="M3.5 9v6M20.5 9v6"/><path d="M6.5 12h11"/>',
  cooking: '<path d="M4 11h16v2a7 7 0 0 1-7 7h-2a7 7 0 0 1-7-7Z"/><path d="M2 11h20"/><path d="M9 7c0-1.5 1-2 1-3.5M13 7c0-1.5 1-2 1-3.5"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  triathlon: '<circle cx="15" cy="4.5" r="1.8"/><path d="M7 21l3.5-6 3 2.5V22"/><path d="M6 11.5 9.5 8l4 1.5 2.5 3.5 3 .5"/><path d="M13.5 9.5 10.5 15"/>',
  dragon: '<path d="M4 20c2-6 6-9 11-9"/><path d="M15 11c1.5-3 4-4 6-4-1 2-1 4-3 5.5"/><path d="M15 11c-1-2.5-3-4-6-4.5 1 2 1.5 3.5 1 5"/><path d="M9 20c1-3 3-5 6-6"/>',
  idea: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2V16h5v-.1c0-.8.4-1.5 1-2A6 6 0 0 0 12 3Z"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/>',
  // Workouts: muscle groups, sports and actions.
  legs: '<path d="M9 3v7.5l-1.5 6 .5 4.5h3.5"/><path d="M14.5 3v6.5l1.5 6.5-.5 5H19"/>',
  chest: '<path d="M5 5c2 1 4.5 1.5 7 1.5S17 6 19 5l1 5.5c-.5 5-3.5 8.5-8 9.5-4.5-1-7.5-4.5-8-9.5Z"/><path d="M7 10c1.5 1.5 3.5 1.5 5 0 1.5 1.5 3.5 1.5 5 0"/>',
  back: '<path d="M12 3v18"/><path d="M9 6h6M8.5 10h7M8.5 14h7M9 18h6"/>',
  shoulders: '<circle cx="12" cy="5" r="2"/><path d="M4 13c0-3 2-5.5 5-5.5h6c3 0 5 2.5 5 5.5"/><path d="M4 13v6M20 13v6M8.5 11v8M15.5 11v8"/>',
  strength: '<path d="M6.5 6.5v11M17.5 6.5v11"/><path d="M3.5 9v6M20.5 9v6"/><path d="M6.5 12h11"/>',
  stretch: '<circle cx="9" cy="4.5" r="1.8"/><path d="M10 8l2 6-2 7"/><path d="M12 14l4 7"/><path d="M10 8 6.5 11"/><path d="M10.5 9.5 18 4"/>',
  yoga: '<circle cx="12" cy="5" r="1.8"/><path d="M12 8v6"/><path d="M5 11.5c2.5 0 4.5 1 7 2.5 2.5-1.5 4.5-2.5 7-2.5"/><path d="M4.5 19c2-1.5 5-2.5 7.5-2.5s5.5 1 7.5 2.5"/>',
  run: '<circle cx="14.5" cy="4.5" r="1.8"/><path d="M8 20.5l2.5-5 3 2 .5 3.5"/><path d="M6.5 11l3-3 4 .8 2.2 3 3 .7"/><path d="M13.5 8.8 10.5 15.5"/>',
  ride: '<circle cx="5.5" cy="16.5" r="3.5"/><circle cx="18.5" cy="16.5" r="3.5"/><path d="M5.5 16.5 9 9h6l3.5 7.5"/><path d="M9 9l3.5 7.5h-7"/><path d="M14 6h2l-1 3"/>',
  swim: '<circle cx="16.5" cy="6.5" r="1.8"/><path d="M4 12.5l4.5-3 3 2.5 3.5-2"/><path d="M2 17c1.7 0 1.7 1.2 3.3 1.2S7 17 8.7 17s1.7 1.2 3.3 1.2S13.7 17 15.3 17s1.7 1.2 3.4 1.2S20.3 17 22 17"/>',
  walk: '<circle cx="12.5" cy="4.5" r="1.8"/><path d="M9.5 21l2-6 2.5 2.5V21"/><path d="M8 12l2.5-4h3l2 3.5 2 1"/><path d="M11.5 15l1-7"/>',
  hike: '<path d="M2.5 20 9 9l4 6.5 2.5-3.5 6 8Z"/><path d="M9 9V4l4 1.5-4 1.5"/>',
  hiit: '<path d="M13 2.5 5 13.5h6l-1 8 8-11h-6Z"/>',
  row: '<path d="M3 15.5h18l-2.5 4h-13Z"/><path d="M6 6l11 9.5"/><circle cx="11" cy="8" r="1.6"/>',
  ski: '<circle cx="15" cy="4" r="1.7"/><path d="M3 18.5l17 3"/><path d="M7 13l3-4 4 1.5 1.5 4"/><path d="M10 9l-1.5 5.5 3.5 2"/>',
  multisport: '<circle cx="15" cy="4.5" r="1.8"/><path d="M7 21l3.5-6 3 2.5V22"/><path d="M6 11.5 9.5 8l4 1.5 2.5 3.5 3 .5"/><path d="M13.5 9.5 10.5 15"/>',
  other: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  "chevron-left": '<path d="m15 6-6 6 6 6"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16Z"/><path d="m13.5 6.5 4 4"/>',
  archive: '<path d="M3 4h18v4H3Z"/><path d="M5 8v12h14V8"/><path d="M10 12h4"/>',
  restore: '<path d="M4 12a8 8 0 1 0 2.3-5.6"/><path d="M4 4v5h5"/>',
  merge: '<path d="M6 3v6a6 6 0 0 0 6 6h6"/><path d="M6 21v-6"/><path d="M15 12l3 3-3 3"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
  note: '<path d="M5 4h14v12l-4 4H5Z"/><path d="M15 20v-4h4"/><path d="M8.5 9h7M8.5 12.5h5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  grip: '<circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/>',
  sync: '<path d="M20 12a8 8 0 0 1-14.3 4.9"/><path d="M4 12A8 8 0 0 1 18.3 7.1"/><path d="M18.5 3v4.5H14"/><path d="M5.5 21v-4.5H10"/>',
  // DragonVale
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><path d="M12 7.5h.01"/>',
  book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5Z"/><path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20v-5"/><path d="M9 8h7"/>',
  egg: '<path d="M12 3c3.6 0 6.5 5.4 6.5 10a6.5 6.5 0 0 1-13 0C5.5 8.4 8.4 3 12 3Z"/><path d="M8.5 13.5 10.5 12l2 1.5 2-1.5 1.5 1.2"/>',
  rift: '<path d="M12 2.5 14 9l6.5 3L14 15l-2 6.5L10 15l-6.5-3L10 9Z"/><circle cx="12" cy="12" r="1.5"/>',
  path: '<circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><circle cx="18" cy="19" r="2"/><path d="M6 17V9a4 4 0 0 1 4-4h6"/><path d="M8 19h8"/>',
  sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4"/><path d="m6.5 6.5 2 2M15.5 15.5l2 2M6.5 17.5l2-2M15.5 8.5l2-2"/>',
  wallet: '<path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v3"/><path d="M4 7.5V18a2 2 0 0 0 2 2h13a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H6.5A2.5 2.5 0 0 1 4 5.5"/><path d="M16 14h.01"/>',
  bag: '<path d="M5 8h14l-1.2 12.1a1 1 0 0 1-1 .9H7.2a1 1 0 0 1-1-.9Z"/><path d="M9 10V6.5a3 3 0 0 1 6 0V10"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  briefcase: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7"/><path d="M3 12.5h18"/><path d="M11 12.5v1.5h2v-1.5"/>',
  people: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c.6-3.6 3-5.5 6-5.5s5.4 1.9 6 5.5"/><path d="M16 5.2a3 3 0 0 1 0 5.6"/><path d="M17.5 14.8c1.9.6 3.1 2.3 3.5 5.2"/>',
  mail: '<rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="m4 7 8 6 8-6"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  arrow: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1"/><path d="M6.6 6.6A17.3 17.3 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  download: '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>',
  star: '<path d="m12 3.2 2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 17l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8Z"/>',
  minus: '<path d="M5 12h14"/>'
};

export function icon(name, className = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  svg.innerHTML = PATHS[name] || PATHS.more;
  return svg;
}
