// DragonVale: a home menu of six areas, each its own sub-page.
//   /dragonvale                      home tiles
//   /dragonvale/dragonarium[/<id>]   sections, search, one section's dragons
//   /dragonvale/dragon/<id>          a dragon (?section=<id> adds Prev / Next)
//   /dragonvale/breeding | /rift | /rift/mine | /pathways[/<id>] | /available | /settings
import { loadStylesheet } from "./common.js";

const PAGES = [
  [/^$/, () => import("./home.js")],
  [/^\/dragonarium$/, () => import("./dragonarium.js")],
  [/^\/dragonarium\/(\d+)$/, () => import("./section.js")],
  [/^\/dragon\/(\d+)$/, () => import("./detail.js")],
  [/^\/breeding$/, () => import("./breeding.js")],
  [/^\/rift$/, () => import("./rift.js")],
  [/^\/rift\/mine$/, () => import("./rift-mine.js")],
  [/^\/pathways$/, () => import("./pathways.js")],
  [/^\/pathways\/(\d+)$/, () => import("./pathways.js")],
  [/^\/available$/, () => import("./available.js")],
  [/^\/settings$/, () => import("./settings.js")]
];

export async function render(root, ctx) {
  await loadStylesheet();
  const subpath = (ctx.subpath || "").replace(/\/+$/, "");
  for (const [pattern, load] of PAGES) {
    const match = pattern.exec(subpath);
    if (match) return (await load()).render(root, ctx, match.slice(1));
  }
  ctx.navigate("/dragonvale", { replace: true });
  return undefined;
}
