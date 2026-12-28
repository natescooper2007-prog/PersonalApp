// <option>s for every IANA time zone the browser knows, with `selected` picked.
export function timeZoneOptions(selected = "America/Toronto") {
  let zones = [];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {
    zones = [];
  }
  if (!zones.includes(selected)) zones = [selected, ...zones];
  return zones.map((zone) => {
    const option = document.createElement("option");
    option.value = zone;
    option.textContent = zone.replace(/_/g, " ");
    if (zone === selected) option.selected = true;
    return option;
  });
}
