// Home reminders: date maths on plain "YYYY-MM-DD" local dates (the user's time
// zone is applied by req.today()). Repeats are counted from the anchor (the date
// the reminder was set for), so a monthly reminder on the 31st falls on the last
// day of shorter months and returns to the 31st afterwards.

const REPEATS = ["none", "daily", "weekly", "monthly", "yearly"];

function parts(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`Invalid date: ${date}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function format(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function isValidDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = parts(date);
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function addDays(date, days) {
  const [year, month, day] = parts(date);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return format(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

// Same day-of-month `months` later, or the last day of that month if shorter.
function addMonths(date, months) {
  const [year, month, day] = parts(date);
  const index = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(index / 12);
  const targetMonth = (index % 12) + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return format(targetYear, targetMonth, Math.min(day, lastDay));
}

function daysBetween(from, to) {
  const [a, b] = [from, to].map((date) => {
    const [year, month, day] = parts(date);
    return Date.UTC(year, month - 1, day);
  });
  return Math.round((b - a) / 86400000);
}

// The first occurrence of a repeating reminder strictly after `after`.
function nextOccurrence(anchor, repeat, after) {
  if (repeat === "daily") return addDays(after > anchor ? after : anchor, after >= anchor ? 1 : 0);
  if (repeat === "weekly") {
    if (after < anchor) return anchor;
    const weeks = Math.floor(daysBetween(anchor, after) / 7) + 1;
    return addDays(anchor, weeks * 7);
  }
  if (repeat === "monthly" || repeat === "yearly") {
    const step = repeat === "monthly" ? 1 : 12;
    if (after < anchor) return anchor;
    const [ay, am] = parts(anchor);
    const [fy, fm] = parts(after);
    // Start near the right month, then step until past `after`.
    let count = Math.max(0, Math.floor(((fy * 12 + fm) - (ay * 12 + am)) / step) - 1);
    let date = addMonths(anchor, count * step);
    while (date <= after) {
      count += 1;
      date = addMonths(anchor, count * step);
    }
    return date;
  }
  return null;
}

module.exports = { REPEATS, addDays, addMonths, daysBetween, isValidDate, nextOccurrence };
