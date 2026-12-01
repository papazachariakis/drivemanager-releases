/** Ελαφρύ αντίγραφο της λογικής map/match από το DriveManager (χωρίς React). */

export const EXAM_PASS = "επιτυχία";
export const EXAM_FAIL = "αποτυχία";

export function mapGovExamResultToApp(raw) {
  const n = String(raw || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (!n || n === "-" || n === "—" || n === "–") return "";
  if (/απετυχ|ανεπιτυχ|αποτυχ/.test(n)) return EXAM_FAIL;
  if (/επετυχ|επιτυχια|επιτυχης|επιτυχουσ/.test(n)) return EXAM_PASS;
  if (n === EXAM_PASS) return EXAM_PASS;
  if (n === EXAM_FAIL || n === "ανεπιτυχια") return EXAM_FAIL;
  return "";
}

export function isExamRecordedResult(raw) {
  const n = String(raw || "").trim().toLowerCase();
  return n === EXAM_PASS || n === EXAM_FAIL || n === "ανεπιτυχία" || n === "μη προσέλθων";
}

export function isExamPassResult(raw) {
  return mapGovExamResultToApp(raw) === EXAM_PASS
    || String(raw || "").trim().toLowerCase() === EXAM_PASS;
}

/** Πράσινο μήνυμα καρτέλας: ολοκλήρωση εξετάσεων / αίτηση άδειας εγκρίθηκε. */
export function isGovCandidateLicenseTrackCompleted(text) {
  const f = String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return (
    /ολοκληρωθ[\w\s]{0,40}επιτυχ/.test(f)
    || /αιτηση εχει εγκριθ/.test(f)
    || /εκτυπωση της νεας αδειας/.test(f)
  );
}

function toIsoDate(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const gr = s.match(/(\d{1,2})[./\-](\d{1,2})[./\-](\d{2,4})/);
  if (!gr) return "";
  let y = Number(gr[3]);
  if (y < 100) y += 2000;
  return `${y}-${String(Number(gr[2])).padStart(2, "0")}-${String(Number(gr[1])).padStart(2, "0")}`;
}

function extractCat(raw) {
  const t = String(raw || "")
    .toUpperCase()
    .replace(/Α/g, "A")
    .replace(/Β/g, "B")
    .replace(/Ε/g, "E");
  const codes = ["B121", "B17", "BE", "CE", "DE", "C1", "D1", "A1", "A2", "AM", "A", "B", "C", "D"];
  for (const code of codes) {
    if (new RegExp(`(?:^|[^A-Z0-9])${code}(?:[^A-Z0-9]|$)`).test(t)) return code;
  }
  return "";
}

export function parsePracticalExamResultsFromGovProfile({ text = "", pairs = [], practicalExams = [] } = {}) {
  const out = [];
  const seen = new Set();
  function push(row) {
    const date = toIsoDate(row.date || row.examDate);
    const category = extractCat(row.category);
    const result = mapGovExamResultToApp(row.result || row.examResult || row.rawResult);
    if (!date || !result) return;
    const startTime = String(row.startTime || row.examTime || "").trim();
    const key = `${date}|${category}|${result}|${startTime}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ date, startTime, category, result, rawResult: String(row.result || row.examResult || "").trim() });
  }
  for (const row of practicalExams || []) push(row);

  // Ίδιο regex με Desktop — πίνακας πρακτικής σε κείμενο καρτέλας
  const blob = [
    String(text || ""),
    ...(pairs || []).map((p) => `${p.label} ${p.value}`),
  ].join("\n");
  const catAlt = "B121|B17|Β121|Β17|BE|ΒΕ|CE|DE|C1|D1|A1|Α1|A2|Α2|AM|ΑΜ|A|Α|B|Β|C|D";
  const resultAlt = "Επέτυχ\\w*|Απέτυχ\\w*|Επιτυχ\\w*|Αποτυχ\\w*|Ανεπιτυχ\\w*";
  const rowRe = new RegExp(
    `(\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4})\\s+(${catAlt})\\s+(\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4})\\s+(\\d{1,2}[:.]\\d{2})([\\s\\S]{0,180}?)(${resultAlt})`,
    "gi",
  );
  let m;
  while ((m = rowRe.exec(blob))) {
    push({
      date: m[3],
      category: m[2],
      startTime: m[4].replace(".", ":"),
      result: m[6],
    });
  }
  return out;
}

function normCat(a, b) {
  const x = extractCat(a);
  const y = extractCat(b);
  if (!x || !y) return !x && !y ? true : !x || !y;
  return x === y;
}

/** Ταίριασμα γραμμής Gov με εξέταση DM (ημ. + κατηγορία μαθητή· ώρα αγνοείται). */
export function pickGovPracticalResultForExam(govRows, exam, enrollment) {
  const wantDate = String(exam?.date || "").slice(0, 10);
  const wantCat = extractCat(exam?.category || enrollment?.category || "");
  const rows = govRows || [];
  if (!wantDate) return "";

  // 1) Ακριβής ημ. + κατηγορία
  const exact = rows.filter((r) => r.date === wantDate && normCat(r.category, wantCat));
  if (exact.length === 1) return exact[0].result;
  if (exact.length > 1) {
    const withCat = wantCat
      ? exact.filter((r) => extractCat(r.category) === wantCat)
      : exact;
    if (withCat.length >= 1) return withCat[0].result;
    return exact[0].result;
  }

  // 2) Μόνο ημερομηνία (μία γραμμή)
  if (!wantCat) {
    const byDate = rows.filter((r) => r.date === wantDate);
    if (byDate.length === 1) return byDate[0].result;
  } else {
    const byDateCatLoose = rows.filter((r) => r.date === wantDate);
    if (byDateCatLoose.length === 1) return byDateCatLoose[0].result;
  }

  // 3) Fallback: ίδια κατηγορία, ημ. ≥ εξέτασης (πρώτη διαθέσιμη)
  if (wantCat) {
    const sameCat = rows
      .filter((r) => extractCat(r.category) === wantCat && r.date >= wantDate)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (sameCat.length === 1) return sameCat[0].result;
    if (sameCat.length > 1) {
      // προτίμησε ίδια ημερομηνία, αλλιώς πλησιέστερη μετά
      const sameDay = sameCat.find((r) => r.date === wantDate);
      return (sameDay || sameCat[0]).result;
    }
    // Μόνο ένα αποτέλεσμα στην κατηγορία συνολικά
    const anyCat = rows.filter((r) => extractCat(r.category) === wantCat);
    if (anyCat.length === 1) return anyCat[0].result;
  }

  return "";
}

/** Έχει περάσει η εξέταση (+ προαιρετικό grace) — έτοιμη για ανάγνωση αποτελέσματος. */
export function isExamPastGracePeriod(exam, nowMs = Date.now(), graceHours = 1) {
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
  // 45 ήταν λάθος hardcoded από παλιό Gov Sync — αγνόησέ το αν η κατηγορία λέει αλλιώς
  const durationMin = (rawDur > 0 && !(rawDur === 45 && byCat !== 45)) ? rawDur : byCat;
  const start = new Date(y, mo, day, hh, mm, 0, 0).getTime();
  if (Number.isNaN(start)) return false;
  const end = start + durationMin * 60 * 1000;
  return nowMs >= end + Math.max(0, graceHours) * 60 * 60 * 1000;
}
