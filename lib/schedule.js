// The daily plan, in US Eastern time (America/New_York, so EST/EDT both work):
//   - 2 to 5 work windows between 7:00 and 23:00, 5 to 6 hours in total, with
//     random lengths and random gaps (not evenly spread);
//   - a daily limit of 28 to 32 invitations;
//   - one message check per hour at a random minute, 7:00 to 23:00.

export const TZ = "America/New_York";
const DAY_START = 7 * 60;  // 07:00
const DAY_END = 23 * 60;   // 23:00
const MIN_WINDOW = 15;     // minutes
const MIN_GAP = 10;        // minutes between two windows

const ri = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

function wall(ts) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ts));
  const o = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour, mi: +o.minute, s: +o.second };
}

export function etDate(ts = Date.now()) {
  const w = wall(ts);
  return `${w.y}-${String(w.m).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
}

// Epoch ms of a wall-clock time (minutes after midnight) on an Eastern date.
export function etToEpoch(dateStr, minutes) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const target = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60);
  let ts = target;
  for (let i = 0; i < 3; i++) {             // converge on the offset (handles DST)
    const w = wall(ts);
    const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi);
    ts += target - asUtc;
  }
  return ts;
}

export const fmt = (ts) => {
  const w = wall(ts);
  return `${String(w.h).padStart(2, "0")}:${String(w.mi).padStart(2, "0")}`;
};

// Split `total` into `n` random parts, each at least `min`; skew makes some
// parts long and some short instead of all about equal.
function split(total, n, min) {
  const spare = total - n * min;
  const w = Array.from({ length: n }, () => 0.05 + Math.random() ** 2);
  const sum = w.reduce((a, b) => a + b, 0);
  const parts = w.map((x) => min + Math.floor((spare * x) / sum));
  parts[ri(0, n - 1)] += total - parts.reduce((a, b) => a + b, 0); // rounding leftovers
  return parts;
}

export function makeDay(dateStr) {
  const n = ri(2, 5);
  const total = ri(300, 360);                        // 5 to 6 hours of work
  const lengths = split(total, n, MIN_WINDOW);
  const free = DAY_END - DAY_START - total;          // the rest of 07:00-23:00
  // n+1 gaps: before the first window, between windows (at least MIN_GAP), after the last.
  const inner = n - 1;
  const gapPool = split(free - inner * MIN_GAP, n + 1, 0);
  const gaps = gapPool.map((g, i) => g + (i > 0 && i < n ? MIN_GAP : 0));

  const windows = [];
  let t = DAY_START + gaps[0];
  for (let i = 0; i < n; i++) {
    windows.push({ start: etToEpoch(dateStr, t), end: etToEpoch(dateStr, t + lengths[i]), minutes: lengths[i] });
    t += lengths[i] + gaps[i + 1];
  }
  const checks = [];
  for (let h = 7; h < 23; h++) checks.push(etToEpoch(dateStr, h * 60 + ri(0, 59)) + ri(0, 59) * 1000);
  return { date: dateStr, limit: ri(28, 32), sent: 0, totalMinutes: total, windows, checks, checksDone: 0 };
}

export const activeWindow = (day, ts = Date.now()) => day?.windows.find((w) => ts >= w.start && ts < w.end) || null;
export const nextWindow = (day, ts = Date.now()) => day?.windows.find((w) => w.start > ts) || null;
// The next message check that is due (time passed) and not done yet.
export const dueCheck = (day, ts = Date.now()) => (day && day.checksDone < day.checks.length && day.checks[day.checksDone] <= ts) ? day.checks[day.checksDone] : null;
export const nextCheck = (day) => (day && day.checksDone < day.checks.length) ? day.checks[day.checksDone] : null;

export function describe(day) {
  if (!day) return "";
  return `${day.windows.map((w) => `${fmt(w.start)}-${fmt(w.end)}`).join(", ")} ET (${Math.floor(day.totalMinutes / 60)}h ${day.totalMinutes % 60}m), limit ${day.limit}`;
}
