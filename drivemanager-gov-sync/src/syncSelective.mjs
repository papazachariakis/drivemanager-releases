/**
 * Κανόνες γρήγορου/επιλεκτικού Gov Sync:
 * - αποτελέσματα πρακτικής: χωρίς αποτέλεσμα + ≥24ώρες από την εξέταση
 * - νέες εξετάσεις: ημερομηνία ∈ [today−lookback, today+ahead]
 *   (θεωρητικές συχνά μόνο ημερομηνία χωρίς ώρα + μελλοντικό πρόγραμμα)
 * - νέα ΔΕΕ: έκδοση ≥ (τελευταίο καταχωρημένο ΔΕΕ − 1 ημέρα)
 */

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function toIsoDate(raw) {
  const s = String(raw || "").trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const gr = s.match(/(\d{1,2})[./\-](\d{1,2})[./\-](\d{2,4})/);
  if (!gr) return "";
  let y = Number(gr[3]);
  if (y < 100) y += 2000;
  return `${y}-${pad2(Number(gr[2]))}-${pad2(Number(gr[1]))}`;
}

export function addDaysIso(iso, deltaDays) {
  const d = String(iso || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return "";
  const dt = new Date(`${d}T12:00:00`);
  if (Number.isNaN(dt.getTime())) return "";
  dt.setDate(dt.getDate() + Number(deltaDays || 0));
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

export function todayIso(now = new Date()) {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** Τέλος εξέτασης + τουλάχιστον `hours` ώρες. */
export function isExamAtLeastHoursPast(exam, hours = 24, nowMs = Date.now()) {
  const d = String(exam?.date || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const rawTime = String(exam?.startTime || "10:00").trim();
  const m = rawTime.match(/^(\d{1,2}):(\d{2})/);
  const hh = m ? Math.min(23, Math.max(0, Number(m[1]))) : 10;
  const mm = m ? Math.min(59, Math.max(0, Number(m[2]))) : 0;
  const y = Number(d.slice(0, 4));
  const mo = Number(d.slice(5, 7)) - 1;
  const day = Number(d.slice(8, 10));
  const cat = String(exam?.category || "").toUpperCase();
  const byCat = ({
    B: 30, B17: 30, BE: 30, AM: 35, A1: 35, A2: 35, A: 35, B121: 35,
    C1: 55, C: 55, CE: 55, D1: 55, D: 55, DE: 55,
  })[cat] || 55;
  const rawDur = Number(exam?.duration);
  const durationMin = (rawDur > 0 && !(rawDur === 45 && byCat !== 45)) ? rawDur : byCat;
  const start = new Date(y, mo, day, hh, mm, 0, 0).getTime();
  if (Number.isNaN(start)) return false;
  const end = start + durationMin * 60 * 1000;
  return nowMs >= end + Math.max(0, Number(hours) || 0) * 60 * 60 * 1000;
}

/**
 * Ημ. εξέτασης από scrape row.
 * Θεωρητικές συχνά έχουν μόνο ημερομηνία (χωρίς ώρα) σε cells — όχι στο examDateTime.
 */
export function govExamRowIsoDate(row) {
  const direct = toIsoDate(row?.examDateTime || row?.examDate || row?.date || "");
  if (direct) return direct;
  const submission = toIsoDate(row?.submissionDate || "");
  const blob = [
    ...(Array.isArray(row?.cells) ? row.cells : []),
    row?.rowText,
    row?.examDateTime,
    row?.examDate,
  ].filter(Boolean).join(" ");
  const withTime = [];
  const dtRe = /(\d{1,2})[./\-](\d{1,2})[./\-](\d{2,4})\s*[,\s]*(\d{1,2})[:.](\d{2})/g;
  let m;
  while ((m = dtRe.exec(blob))) {
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    withTime.push(`${y}-${pad2(Number(m[2]))}-${pad2(Number(m[1]))}`);
  }
  if (withTime.length) {
    return withTime.find((d) => d !== submission) || withTime[withTime.length - 1];
  }
  const dates = [];
  const dateRe = /(\d{1,2})[./\-](\d{1,2})[./\-](\d{2,4})/g;
  while ((m = dateRe.exec(blob))) {
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    dates.push(`${y}-${pad2(Number(m[2]))}-${pad2(Number(m[1]))}`);
  }
  return dates.find((d) => d !== submission) || "";
}

export function govDeeIssuedIso(row) {
  return toIsoDate(row?.deeIssued ?? row?.deeIssue ?? row?.issueDate ?? "");
}

/**
 * Νέες θεωρία/πρακτική: ημερομηνία ∈ [today−lookback, today+ahead].
 * @param {number} lookbackDays
 * @param {Date} [now]
 * @param {number} [aheadDays] μελλοντικές προγραμματισμένες (default FAST_EXAM_AHEAD_DAYS)
 */
export function filterExamRowsWithinDays(rows, lookbackDays = 7, now = new Date(), aheadDays = FAST_EXAM_AHEAD_DAYS) {
  const today = todayIso(now);
  const from = addDaysIso(today, -Math.max(0, Number(lookbackDays) || 0));
  const to = addDaysIso(today, Math.max(0, Number(aheadDays) || 0));
  return (rows || []).filter((row) => {
    const iso = govExamRowIsoDate(row);
    if (!iso) return false;
    return iso >= from && iso <= to;
  });
}

/**
 * Τελευταία ημερομηνία έκδοσης/δημιουργίας ΔΕΕ που υπάρχει ήδη στο CRM.
 */
export function lastRegisteredDeeIsoDate(state) {
  let best = "";
  for (const enr of state?.enrollments || []) {
    const dee = enr?.dee;
    if (!dee) continue;
    const candidates = [
      toIsoDate(dee.issueDate),
      toIsoDate(dee.createdAt),
      toIsoDate(dee.startAllowed),
    ].filter(Boolean);
    for (const iso of candidates) {
      if (iso > best) best = iso;
    }
  }
  return best;
}

/**
 * Νέα ΔΕΕ στο γρήγορο sync: έκδοση ≥ (τελευταίο ΔΕΕ − 1 ημέρα).
 * Αν δεν υπάρχει καταχωρημένο ΔΕΕ, fallback = σήμερα − 7 ημέρες.
 */
export function deeIssuedCutoffIso(state, now = new Date()) {
  const last = lastRegisteredDeeIsoDate(state);
  if (last) return addDaysIso(last, -1);
  return addDaysIso(todayIso(now), -7);
}

/**
 * Γρήγορο sync — κρατά νέες ΔΕΕ:
 * - έκδοση ≥ cutoff
 * - ή κενές ημ. (χρειάζονται εμπλουτισμό/PDF)
 * - ή υπάρχει λήξη (ΔΕΕ υπάρχει στο Gov)
 * - ή AFM ήδη στο CRM χωρίς PDF
 */
export function filterCandidateRowsByDeeCutoff(rows, cutoffIso, missingDeeAfms = null) {
  const cut = String(cutoffIso || "").slice(0, 10);
  const hasCut = /^\d{4}-\d{2}-\d{2}$/.test(cut);
  const missing = missingDeeAfms instanceof Set
    ? missingDeeAfms
    : new Set(
      Array.isArray(missingDeeAfms)
        ? missingDeeAfms.map((x) => String(x || "").replace(/\D/g, "")).filter(Boolean)
        : [],
    );
  return (rows || []).filter((row) => {
    const afm = String(row?.afm || "").replace(/\D/g, "");
    if (afm && missing.has(afm)) return true;

    const issued = govDeeIssuedIso(row);
    const expiry = toIsoDate(row?.deeExpiry ?? row?.deeExpire ?? "");
    const issuedBlank = !issued;
    const expiryBlank = !expiry;
    // Κενές ημ. έκδοσης+λήξης στο list → πιθανό νέο/εκκρεμές ΔΕΕ
    if (issuedBlank && expiryBlank) {
      const hasIssuedKey = Object.prototype.hasOwnProperty.call(row || {}, "deeIssued")
        || Object.prototype.hasOwnProperty.call(row || {}, "deeIssue");
      const hasExpiryKey = Object.prototype.hasOwnProperty.call(row || {}, "deeExpiry")
        || Object.prototype.hasOwnProperty.call(row || {}, "deeExpire");
      if (hasIssuedKey || hasExpiryKey) return true;
      const blob = [
        row?.status,
        row?.rowText,
        ...(Array.isArray(row?.buttons) ? row.buttons : []),
        ...(Array.isArray(row?.cells) ? row.cells : []),
      ].filter(Boolean).join(" ");
      if (/εγκεκριμ|ψηφιακ|δελτιου εκπαιδευσ|χωρις\s*δελτι/i.test(blob)) return true;
      return false;
    }
    if (issuedBlank && expiry) return true; // ΔΕΕ υπάρχει (έχει λήξη)
    if (!hasCut) return true;
    return issued >= cut;
  });
}

export const FAST_RESULT_MIN_HOURS = 24;
export const FAST_EXAM_LOOKBACK_DAYS = 7;
/** Μελλοντικές προγραμματισμένες (ιδίως θεωρητικές). */
export const FAST_EXAM_AHEAD_DAYS = 30;
/** Αυτόματο daemon: μεσημέρι + βράδυ. */
export const MAX_AUTO_SYNCS_PER_DAY = 2;
