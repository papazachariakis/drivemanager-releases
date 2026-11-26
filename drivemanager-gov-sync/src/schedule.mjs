/**
 * Πρόγραμμα sync: N φορές/ημέρα, ισοκατανεμημένες από `from` έως `to`, σε επιλεγμένες ημέρες.
 * weekdays: 0=Κυρ … 6=Σάβ (Date.getDay())
 */
import { MAX_AUTO_SYNCS_PER_DAY } from "./syncSelective.mjs";

const DAY_LABELS = ["Κυρ", "Δευ", "Τρι", "Τετ", "Πεμ", "Παρ", "Σαβ"];

export function defaultSchedule() {
  return {
    enabled: true,
    timesPerDay: Math.min(2, MAX_AUTO_SYNCS_PER_DAY),
    // Μεσημέρι + βράδυ (2×/ημέρα)
    from: "13:00",
    to: "20:00",
    weekdays: [1, 2, 3, 4, 5],
    openAtLogin: true,
  };
}

export function parseHm(raw) {
  const m = String(raw || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function formatHm(totalMin) {
  const t = ((Number(totalMin) % (24 * 60)) + 24 * 60) % (24 * 60);
  const h = Math.floor(t / 60);
  const m = t % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function normalizeSchedule(raw) {
  const base = defaultSchedule();
  const src = raw && typeof raw === "object" ? raw : {};
  let timesPerDay = Math.round(Number(src.timesPerDay ?? base.timesPerDay));
  if (!Number.isFinite(timesPerDay) || timesPerDay < 1) timesPerDay = 1;
  // Αυτόματος συγχρονισμός: default έως MAX_AUTO_SYNCS_PER_DAY (ή MAX_SYNCS_PER_DAY από env)
  const maxPerDay = Math.max(1, Number(process.env.MAX_SYNCS_PER_DAY) || MAX_AUTO_SYNCS_PER_DAY);
  if (timesPerDay > maxPerDay) timesPerDay = maxPerDay;

  let from = String(src.from || base.from).trim();
  let to = String(src.to || base.to).trim();
  if (parseHm(from) == null) from = base.from;
  if (parseHm(to) == null) to = base.to;
  let fromMin = parseHm(from);
  let toMin = parseHm(to);
  if (toMin < fromMin) {
    // αντέστρεψε αν μπήκαν ανάποδα
    const tmp = fromMin;
    fromMin = toMin;
    toMin = tmp;
    from = formatHm(fromMin);
    to = formatHm(toMin);
  }

  let weekdays = Array.isArray(src.weekdays)
    ? src.weekdays.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : base.weekdays.slice();
  weekdays = [...new Set(weekdays)].sort((a, b) => a - b);
  if (!weekdays.length) weekdays = base.weekdays.slice();

  return {
    enabled: src.enabled !== false,
    timesPerDay,
    from,
    to,
    weekdays,
    openAtLogin: src.openAtLogin !== false,
  };
}

/** Ώρες εκτέλεσης μέσα στην ημέρα (ισοκατανεμημένες στο [from, to]). */
export function slotMinutesForDay(schedule) {
  const s = normalizeSchedule(schedule);
  const fromMin = parseHm(s.from);
  const toMin = parseHm(s.to);
  const n = s.timesPerDay;
  if (n === 1) return [fromMin];
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = Math.round(fromMin + ((toMin - fromMin) * i) / (n - 1));
    out.push(t);
  }
  return out;
}

export function slotLabels(schedule) {
  return slotMinutesForDay(schedule).map(formatHm);
}

export function weekdayLabels(schedule) {
  const s = normalizeSchedule(schedule);
  return s.weekdays.map((d) => DAY_LABELS[d] || String(d));
}

function ymd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Επόμενα slots από `fromDate` (default τώρα).
 * @returns {{ at: Date, key: string, label: string }[]}
 */
export function upcomingSlots(schedule, fromDate = new Date(), limit = 12) {
  const s = normalizeSchedule(schedule);
  if (!s.enabled) return [];
  const slots = slotMinutesForDay(s);
  const start = new Date(fromDate);
  const out = [];
  for (let dayOffset = 0; dayOffset < 21 && out.length < limit; dayOffset++) {
    const day = new Date(start);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() + dayOffset);
    if (!s.weekdays.includes(day.getDay())) continue;
    const dateStr = ymd(day);
    for (let i = 0; i < slots.length; i++) {
      const at = new Date(day);
      at.setHours(Math.floor(slots[i] / 60), slots[i] % 60, 0, 0);
      if (at.getTime() < start.getTime() - 30_000) continue; // ~μισό λεπτό ανοχή πίσω
      out.push({
        at,
        key: `${dateStr}#${i}`,
        label: `${dateStr} ${formatHm(slots[i])}`,
      });
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function nextSlot(schedule, fromDate = new Date()) {
  return upcomingSlots(schedule, fromDate, 1)[0] || null;
}

/**
 * Αν τώρα είμαστε μέσα στο παράθυρο ανοχής ενός slot που δεν έχει τρέξει.
 * @param {Set<string>|string[]} firedKeys
 */
export function dueSlot(schedule, now = new Date(), firedKeys = [], toleranceMs = 90_000) {
  const s = normalizeSchedule(schedule);
  if (!s.enabled) return null;
  if (!s.weekdays.includes(now.getDay())) return null;
  const fired = firedKeys instanceof Set ? firedKeys : new Set(firedKeys);
  const slots = slotMinutesForDay(s);
  const dateStr = ymd(now);
  const nowMs = now.getTime();
  for (let i = 0; i < slots.length; i++) {
    const key = `${dateStr}#${i}`;
    if (fired.has(key)) continue;
    const at = new Date(now);
    at.setHours(Math.floor(slots[i] / 60), slots[i] % 60, 0, 0);
    const delta = nowMs - at.getTime();
    if (delta >= 0 && delta <= toleranceMs) {
      return { at, key, label: `${dateStr} ${formatHm(slots[i])}` };
    }
  }
  return null;
}

export function describeSchedule(schedule) {
  const s = normalizeSchedule(schedule);
  if (!s.enabled) return "Απενεργοποιημένο";
  const days = weekdayLabels(s).join(", ");
  const times = slotLabels(s).join(", ");
  return `${s.timesPerDay}×/ημέρα · ${s.from}–${s.to} · ${days}\nΏρες: ${times}`;
}

export { DAY_LABELS };
