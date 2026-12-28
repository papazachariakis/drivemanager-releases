/**
 * Ίδια λογική με την «Εισαγωγή από ΔΕΕ» νέου τύπου / importSignedDeeFile του Desktop:
 * parse κειμένου PDF → όλες οι κατηγορίες + πρωτόκολλα → ενημέρωση/δημιουργία εγγραφών → ένα PDF σε όλες.
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { digits, findStudent, catCode } from "./applyImport.mjs";
import { todayLocal } from "./stateStore.mjs";
import {
  uploadPdfBase64,
  withSchoolDoc,
  getSchoolDoc,
  schoolDocExists,
  deleteSchoolDoc,
  archiveEnrollmentDeePdf,
  protectedDeeArchivePaths,
} from "./docsR2.mjs";
import { extractStudentPhotoFromDeePdf } from "./deePhoto.mjs";
import { isExamPassResult } from "./parse.mjs";

const require = createRequire(import.meta.url);

const CATEGORIES = ["AM", "A1", "A2", "A", "B121", "B", "B17", "BE", "C1", "C", "CE", "D1", "D", "DE"];

/** Μην μοιράζεις νέο PDF ΔΕΕ σε εγγραφή που ολοκληρώθηκε (π.χ. παλιά ΑΜ με επιτυχία). */
export function enrollmentAcceptsSharedDeePdf(state, enrollment) {
  if (!enrollment) return false;
  if (enrollment.category === "B121") return enrollment.inactive !== true;
  const st = String(enrollment.status || "").toLowerCase();
  if (st && /^(inactive|completed|cancelled|closed)$/i.test(st)) return false;
  if (enrollment.inactive === true) return false;
  if ((state?.exams || []).some(
    (ex) => ex.enrollmentId === enrollment.id && isExamPassResult(ex.result),
  )) {
    return false;
  }
  const expiry = enrollment.dee?.expiry ? String(enrollment.dee.expiry).slice(0, 10) : "";
  if (expiry) {
    const today = todayLocal();
    if (today > expiry) return false;
  }
  return true;
}

function fold(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function parseGreekDate(raw) {
  const m = String(raw || "").match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
  if (!m) return "";
  let y = Number(m[3]);
  if (y < 100) y += 2000;
  return `${y}-${String(Number(m[2])).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}`;
}

/** π.χ. «04/11/2026 10:01» → { date, time, dateTime, hasTime }. */
function parseGreekDateTime(raw) {
  const m = String(raw || "").match(
    /(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?/,
  );
  if (!m) return null;
  let y = Number(m[3]);
  if (y < 100) y += 2000;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const hh = m[4] != null ? Number(m[4]) : 0;
  const mm = m[5] != null ? Number(m[5]) : 0;
  if (d < 1 || d > 31 || mo < 1 || mo > 12 || y < 1900 || y > 2100) return null;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  const date = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const time = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  return { date, time, dateTime: `${date}T${time}`, hasTime: m[4] != null };
}

const CREATED_LABELS = [
  "Ημερομηνία δημιουργίας",
  "ΗΜΕΡΟΜΗΝΙΑ ΔΗΜΙΟΥΡΓΙΑΣ",
  "ΗΜ. ΔΗΜΙΟΥΡΓΙΑΣ",
  "ΗΜ/ΝΙΑ ΔΗΜΙΟΥΡΓΙΑΣ",
];

/** Εξαγωγή «Ημερομηνία δημιουργίας» (+ ώρα) από κείμενο PDF ΔΕΕ. */
function extractDeeCreatedAtFromText(fullText) {
  const src = String(fullText || "");
  const lines = src.split(/\n/);

  for (const label of CREATED_LABELS) {
    const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`${esc}\\s*[:：]?\\s*([^\\n]{1,80})`, "i");
    const m = src.match(re);
    if (m?.[1]) {
      const parsed = parseGreekDateTime(m[1]);
      if (parsed) return parsed;
    }
  }

  for (const label of CREATED_LABELS) {
    const labelNorm = label.replace(/\s+/g, " ").trim().toUpperCase();
    const idx = lines.findIndex((l) => {
      const norm = String(l || "").replace(/\s+/g, " ").trim().toUpperCase();
      return norm.includes(labelNorm);
    });
    if (idx < 0) continue;
    const blobParts = [];
    const line = String(lines[idx] || "");
    const colonIdx = line.search(/[:：]/);
    if (colonIdx >= 0) {
      const after = line.slice(colonIdx + 1).trim();
      if (after) blobParts.push(after);
    }
    for (let i = idx + 1; i < Math.min(idx + 6, lines.length); i += 1) {
      const next = String(lines[i] || "").trim();
      if (!next || next === "-") continue;
      if (/^(Κωδικός|ΚΩΔΙΚΟΣ|ΑΡ\.|ΗΜ\/?ΝΙΑ|ΗΜΕΡΟΜΗΝΙΑ|ΕΠΩΝΥΜΟ|ΟΝΟΜΑ|ΑΦΜ)\b/i.test(next) && blobParts.length) {
        break;
      }
      blobParts.push(next);
      const blob = blobParts.join(" ");
      const parsed = parseGreekDateTime(blob);
      if (parsed?.hasTime) return parsed;
    }
    const blob = blobParts.join(" ");
    const parsed = parseGreekDateTime(blob);
    if (parsed) return parsed;
  }

  const m = src.match(
    /Ημ(?:ερομηνία|\.?|\/?ΝΙΑ)\s*δημιουργίας[\s\S]{0,80}?(\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)/i,
  );
  return m?.[1] ? parseGreekDateTime(m[1]) : null;
}

function shouldPreferDeeCreatedAt(existing, incoming) {
  const cur = String(existing || "").trim();
  const next = String(incoming || "").trim();
  if (!next) return false;
  if (!cur) return true;
  const curHasTime = /T\d{2}:\d{2}/.test(cur) && !/T00:00/.test(cur);
  const nextHasTime = /T\d{2}:\d{2}/.test(next) && !/T00:00/.test(next);
  if (nextHasTime && !curHasTime) return true;
  return false;
}

function fieldAfter(text, labels) {
  const src = String(text || "");
  const lines = src.split(/\n/);
  for (const label of labels) {
    const re = new RegExp(`${label}\\s*[:：]?\\s*([^\\n]{1,120})`, "i");
    const m = src.match(re);
    if (m?.[1]) {
      const v = m[1].trim().replace(/\s+/g, " ");
      if (v && v !== "-" && !/^ΟΔΗΓΗΣΗΣ$/i.test(v)) return v;
    }
    const labelNorm = String(label || "").replace(/\s+/g, " ").trim().toUpperCase();
    const idx = lines.findIndex((l) => {
      const norm = String(l || "").replace(/\s+/g, " ").trim().toUpperCase();
      return norm === labelNorm || norm.startsWith(`${labelNorm}:`) || norm.startsWith(`${labelNorm} `);
    });
    if (idx >= 0) {
      const line = String(lines[idx] || "");
      const colonIdx = line.search(/[:：]/);
      if (colonIdx >= 0) {
        const afterColon = line.slice(colonIdx + 1).trim();
        if (afterColon && afterColon !== "-" && !/^ΟΔΗΓΗΣΗΣ$/i.test(afterColon)) return afterColon;
      }
      for (let i = idx + 1; i < Math.min(idx + 5, lines.length); i += 1) {
        const next = String(lines[i] || "").trim();
        if (next && next !== "-" && next.length >= 2 && !/^[:\-·\s]+$/.test(next) && !/^ΟΔΗΓΗΣΗΣ$/i.test(next)) {
          return next;
        }
      }
    }
  }
  return "";
}

/** Αριθμός άδειας μόνο (χωρίς τις κατηγορίες στην παρένθεση). */
function realLicenseNumber(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "-") return "";
  const m = s.match(/\b[A-ZΑ-Ω]{0,3}\d{5,12}\b/i) || s.match(/\d{5,12}/);
  const num = String(m?.[0] || "").replace(/\s/g, "");
  if (!num || /^0+$/.test(num)) return "";
  return num;
}

/** Κατηγορίες υφιστάμενης άδειας από «ΑΡΙΘΜΟΣ ΑΔΕΙΑΣ … 690010715 (AM, B)» ή «ΚΑΤΕΧΟΜΕΝΗΣ ΑΔΕΙΑΣ ΟΔΗΓΗΣΗΣ: 540278547 [B]». */
function extractExistingLicenseCategories(fullText, issueDate = "") {
  const chunks = [];
  const licenseLineRx = /(?:ΑΡ(?:ΙΘΜ(?:ΟΣ|ΟΙ)|\.)?|ΚΑΤΕΧΟΜΕΝΗΣ)\s*ΑΔΕΙΑΣ?\s*ΟΔΗΓΗΣΗΣ/i;
  for (const line of String(fullText || "").split(/\n/)) {
    if (licenseLineRx.test(line)) chunks.push(line);
  }
  const block = String(fullText || "").match(/(?:ΑΡ(?:ΙΘΜ(?:ΟΣ|ΟΙ)|\.)?|ΚΑΤΕΧΟΜΕΝΗΣ)\s*ΑΔΕΙΑΣ?[\s\r\n]+ΟΔΗΓΗΣΗΣ[\s\S]{0,180}/i);
  if (block?.[0]) chunks.push(block[0]);

  const categories = [];
  const seen = new Set();
  const add = (cat) => {
    const c = String(cat || "").toUpperCase();
    if (!c || !CATEGORIES.includes(c) || seen.has(c)) return;
    seen.add(c);
    categories.push({ category: c, since: issueDate || "", gearbox: "Manual" });
  };
  for (const chunk of chunks) {
    const bracketParts = String(chunk).match(/[\[(]([A-ZΑ-Ω0-9,\s/+.-]{1,80})[\])]/gi) || [];
    for (const part of bracketParts) {
      const body = part.slice(1, -1);
      const matches = body.match(/\b(AM|A1|A2|A|B121|B17|B|BE|C1|C|CE|D1|D|DE)\b/gi) || [];
      matches.forEach((x) => add(x));
    }
  }
  return categories;
}

function mergeExistingCategories(cur, incoming) {
  const out = Array.isArray(cur) ? [...cur] : [];
  const seen = new Set(out.map((e) => String(e?.category || "").toUpperCase()).filter(Boolean));
  for (const row of incoming || []) {
    const cat = String(row?.category || "").toUpperCase();
    if (!cat || seen.has(cat)) continue;
    seen.add(cat);
    out.push({
      category: cat,
      since: row.since || "",
      gearbox: row.gearbox || "Manual",
    });
  }
  return out;
}

/**
 * pdf.js απορρίπτει Node Buffer (είναι Uint8Array subclass).
 * Πάντα αντιγραφή σε «καθαρό» Uint8Array.
 */
export function toPdfUint8Array(buf) {
  if (buf == null) return new Uint8Array();
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const data = new Uint8Array(view.byteLength);
  data.set(view);
  return data;
}

/** Εξαγωγή κειμένου από PDF (ίδια πηγή με Desktop pdf.js). */
export async function readPdfTextFromBuffer(buf) {
  const data = toPdfUint8Array(buf);
  const pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
  // Node: χωρίς worker (μόνο text extract)
  if (pdfjs.GlobalWorkerOptions) {
    pdfjs.GlobalWorkerOptions.workerSrc = require.resolve(
      "pdfjs-dist/legacy/build/pdf.worker.js",
    );
  }
  const loading = pdfjs.getDocument({
    data,
    useSystemFonts: true,
    isEvalSupported: false,
    useWorkerFetch: false,
    isOffscreenCanvasSupported: false,
  });
  const pdf = await loading.promise;
  const lines = [];
  for (let p = 1; p <= (pdf.numPages || 1); p += 1) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent().catch(() => ({ items: [] }));
    for (const item of tc.items || []) {
      const t = String(item.str || "").trim();
      if (t) lines.push(t);
    }
  }
  return lines.join("\n");
}

/**
 * Parse όπως parseDEENewType / parseSignedDeeText — όλες οι κατηγορίες με πρωτόκολλο.
 */
export function parseSignedDeeText(fullText) {
  const lastName = fieldAfter(fullText, ["ΕΠΩΝΥΜΟ"]);
  const firstName = (() => {
    const m = String(fullText || "").match(/(?<!\w)ΟΝΟΜΑ:\s*([^\n]+)/i);
    return m ? m[1].trim() : fieldAfter(fullText, ["ΟΝΟΜΑ"]);
  })();
  const fatherName = fieldAfter(fullText, ["ΟΝΟΜΑ ΠΑΤΕΡΑ", "ΠΑΤΡΩΝΥΜΟ"]);
  const motherName = fieldAfter(fullText, ["ΟΝΟΜΑ ΜΗΤΕΡΑΣ", "ΜΗΤΡΩΝΥΜΟ"]);
  const dob = parseGreekDate(fieldAfter(fullText, ["ΗΜ/ΝΙΑ ΓΕΝΝΗΣΗΣ", "ΗΜΕΡΟΜΗΝΙΑ ΓΕΝΝΗΣΗΣ"]));
  const idNumber = fieldAfter(fullText, ["ΤΑΥΤΟΠΟΙΗΣΗΣ", "ΑΡ. ΤΑΥΤΟΠΟΙΗΣΗΣ", "ΔΕΛΤΙΟ ΤΑΥΤΟΤΗΤΑΣ"]).replace(/\s/g, "");
  const afm = digits(fieldAfter(fullText, ["ΑΦΜ", "Α.Φ.Μ"]));
  const licenseRaw = fieldAfter(fullText, [
    "ΚΑΤΕΧΟΜΕΝΗΣ ΑΔΕΙΑΣ ΟΔΗΓΗΣΗΣ",
    "ΑΡΙΘΜΟΣ ΑΔΕΙΑΣ ΟΔΗΓΗΣΗΣ",
    "ΑΡ. ΑΔΕΙΑΣ ΟΔΗΓΗΣΗΣ",
    "ΑΡΙΘΜΟΙ ΑΔΕΙΑΣ ΟΔΗΓΗΣΗΣ",
    "ΑΡΙΘΜΟΣ ΑΔΕΙΑΣ",
    "ΑΡ. ΑΔΕΙΑΣ",
    "ΑΔΕΙΑ ΟΔΗΓΗΣΗΣ",
  ]) || (String(fullText || "").match(/(?:ΑΡΙΘΜ(?:ΟΣ|\.)?|ΚΑΤΕΧΟΜΕΝΗΣ)\s*ΑΔΕΙΑΣ?[\s\r\n]+ΟΔΗΓΗΣΗΣ\s*[:：-]?\s*[\r\n\s]*([A-ZΑ-Ω]{0,3}\s*\d{5,12})/i)?.[1] || "");
  const licenseNumber = realLicenseNumber(licenseRaw);
  let issueDate = parseGreekDate(fieldAfter(fullText, ["ΗΜ/ΝΙΑ ΕΚΔΟΣΗΣ", "ΗΜΕΡΟΜΗΝΙΑ ΕΚΔΟΣΗΣ"]));
  let expiry = parseGreekDate(fieldAfter(fullText, ["ΗΜ/ΝΙΑ ΛΗΞΗΣ", "ΗΜΕΡΟΜΗΝΙΑ ΛΗΞΗΣ"]));
  const created = extractDeeCreatedAtFromText(fullText);
  const protocolFallback = (String(fullText).match(/\b\d{3,8}\/\d{4}\b/) || [])[0] || "";

  const categories = [];
  const seen = new Set();
  // 1) Προηγούμενος μορφότυπος: "ΑΡ. ΠΡΩΤΟΚ.: 015054/2026 - A2 [ΑΥΤΟΜΑΤΟ]"
  const catRe = /ΑΡ\.\s*ΠΡΩΤΟΚ\.\s*:\s*(\d+\/\d+)\s*[-–]\s*([A-Z0-9]+)(\s+ΑΥΤΟΜΑΤΟ)?/gi;
  let m;
  while ((m = catRe.exec(fullText))) {
    const cat = String(m[2] || "").toUpperCase().trim();
    if (!CATEGORIES.includes(cat) || seen.has(cat)) continue;
    seen.add(cat);
    let isAuto = !!m[3];
    const codeRe = new RegExp(`${cat}:\\s*([^\\nB-Z]+)`, "i");
    const cm = String(fullText).match(codeRe);
    if (cm && String(cm[1]).split(/[\s,]+/).some((cd) => cd.startsWith("078") || cd === "07800")) {
      isAuto = true;
    }
    categories.push({
      cat,
      isAuto,
      protocol: m[1],
      dee: {
        issueDate,
        expiry,
        startAllowed: created?.date || issueDate,
        ...(created?.dateTime ? { createdAt: created.dateTime } : {}),
        number: m[1],
      },
    });
  }
  // 2) Νέος μορφότυπος πίνακα gov.gr: "ΚΑΤΗΓΟΡΙΑ | ΑΡΙΘΜ. ΠΡΩΤΟΚ. | ΗΜ/ΝΙΑ ΕΚΔΟΣΗΣ | [ΗΜ/ΝΙΑ ΛΗΞΗΣ (κοινή σε merged cell)]"
  const tableRowRe = /\b(AM|A1|A2|A|B121|B17|B|BE|C1|C|CE|D1|D|DE)\b(?:\s+(ΑΥΤΟΜΑΤΟ))?[\s\r\n]+(\d{3,8}\/\d{4})[\s\r\n]+(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})(?:[\s\r\n]+(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}))?/gi;
  while ((m = tableRowRe.exec(fullText))) {
    const cat = String(m[1] || "").toUpperCase().trim();
    const rowProto = m[3].trim();
    const rowIssue = parseGreekDate(m[4]);
    const rowExpiry = m[5] ? parseGreekDate(m[5]) : "";
    if (rowIssue && (!issueDate || categories.length === 0)) issueDate = rowIssue;
    if (rowExpiry && (!expiry || categories.length === 0)) expiry = rowExpiry;
    if (!CATEGORIES.includes(cat) || seen.has(cat)) continue;
    seen.add(cat);
    let isAuto = !!m[2];
    const codeRe = new RegExp(`${cat}:\\s*([^\\nB-Z]+)`, "i");
    const cm = String(fullText).match(codeRe);
    if (cm && String(cm[1]).split(/[\s,]+/).some((cd) => cd.startsWith("078") || cd === "07800")) {
      isAuto = true;
    }
    categories.push({
      cat,
      isAuto,
      protocol: rowProto,
      dee: {
        issueDate: rowIssue || issueDate,
        expiry: rowExpiry || expiry,
        startAllowed: created?.date || rowIssue || issueDate,
        ...(created?.dateTime ? { createdAt: created.dateTime } : {}),
        number: rowProto,
      },
    });
  }
  // Αν η κοινή ΗΜ/ΝΙΑ ΛΗΞΗΣ (merged cell) βρέθηκε σε επόμενη γραμμή του πίνακα, συμπλήρωσέ τη σε όλες τις κατηγορίες
  for (const c of categories) {
    if (c.dee) {
      if (!c.dee.expiry && expiry) c.dee.expiry = expiry;
      if (!c.dee.issueDate && issueDate) c.dee.issueDate = issueDate;
      if (!c.dee.startAllowed && (created?.date || issueDate)) c.dee.startAllowed = created?.date || issueDate;
    }
  }
  const startAllowed = created?.date || issueDate;
  const existingCategories = licenseNumber
    ? extractExistingLicenseCategories(fullText, issueDate)
    : [];
  const deeBase = {
    issueDate,
    expiry,
    startAllowed,
    ...(created?.dateTime ? { createdAt: created.dateTime } : {}),
  };
  if (!categories.length) {
    for (const cat of CATEGORIES) {
      const re = new RegExp(`\\b${cat}\\b`);
      if (re.test(fullText) && !seen.has(cat)) {
        seen.add(cat);
        categories.push({
          cat,
          isAuto: /ΑΥΤΟΜΑΤΟ|078/.test(fullText),
          protocol: protocolFallback,
          dee: { ...deeBase, number: protocolFallback },
        });
        break;
      }
    }
  }

  return {
    lastName,
    firstName,
    fatherName,
    motherName,
    dob,
    idNumber,
    afm,
    licenseNumber,
    existingCategories,
    issueDate,
    expiry,
    createdAt: created?.dateTime || "",
    categories,
  };
}

function fillIfEmpty(cur, patch) {
  const next = { ...cur };
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === "") continue;
    if (!String(next[k] || "").trim()) next[k] = v;
  }
  next.name = `${next.lastName || ""} ${next.firstName || ""}`.trim() || next.name;
  return next;
}

function mergeDee(existing, incoming) {
  const cur = existing && typeof existing === "object" ? { ...existing } : {};
  for (const [k, v] of Object.entries(incoming || {})) {
    if (v == null || v === "") continue;
    if (k === "createdAt") {
      if (shouldPreferDeeCreatedAt(cur.createdAt, v)) cur.createdAt = v;
      continue;
    }
    if (!String(cur[k] || "").trim()) cur[k] = v;
    else if (k === "number" || k === "issueDate" || k === "expiry" || k === "startAllowed") cur[k] = v;
  }
  if (cur.createdAt) {
    const createdDate = String(cur.createdAt).slice(0, 10);
    if (createdDate && (!cur.startAllowed || cur.startAllowed < createdDate)) {
      cur.startAllowed = createdDate;
    }
  }
  return cur;
}

/**
 * Εφαρμογή parsed ΔΕΕ στο state + ανέβασμα ενός PDF σε όλες τις σχετικές ενεργές εγγραφές.
 * @returns {{ ok: boolean, studentId?: string, enrollmentIds: string[], created: number, shared: number, error?: string }}
 */
export async function importSignedDeeFromBase64(store, {
  base64,
  fileName = "dee.pdf",
  afmHint = "",
  categoryHint = "",
  ensureStudentPhoto,
  /** Μόνο parse/ενημέρωση μαθητή+εγγραφών — χωρίς νέο upload στο R2 (heal υπάρχοντος ΔΕΕ). */
  skipUpload = false,
}) {
  if (!base64) return { ok: false, enrollmentIds: [], created: 0, shared: 0, error: "χωρίς PDF" };

  const buf = Buffer.from(base64, "base64");
  let text = "";
  try {
    text = await readPdfTextFromBuffer(buf);
  } catch (err) {
    // Μην κόβεις το ανέβασμα — ίδια λογική με «Εισαγωγή ΔΕΕ νέου τύπου»:
    // το PDF πάει στις εγγραφές ακόμα κι αν το parse αποτύχει.
    console.warn(`[signed-dee] parse PDF: ${err?.message || err}`);
  }
  const parsed = text ? parseSignedDeeText(text) : {
    lastName: "", firstName: "", fatherName: "", motherName: "",
    dob: "", idNumber: "", afm: "", licenseNumber: "",
    existingCategories: [],
    issueDate: "", expiry: "", categories: [],
  };
  const needle = digits(parsed.afm || afmHint);
  const hintCat = catCode(categoryHint) || String(categoryHint || "").toUpperCase();

  let studentId = "";
  let enrollmentIds = [];
  let created = 0;

  store.update((s) => {
    let student = needle
      ? findStudent(s.students, needle, `${parsed.lastName || ""} ${parsed.firstName || ""}`.trim())
      : null;
    if (!student && parsed.lastName) {
      const ln = fold(parsed.lastName);
      const fn = fold(parsed.firstName);
      student = (s.students || []).find(
        (st) => fold(st.lastName) === ln && (!fn || fold(st.firstName) === fn),
      ) || null;
    }
    if (!student) {
      if (!parsed.lastName && !parsed.firstName) {
        studentId = "";
        enrollmentIds = [];
        return;
      }
      studentId = randomUUID();
      s.students = [...(s.students || []), {
        id: studentId,
        lastName: parsed.lastName || "—",
        firstName: parsed.firstName || "",
        fatherName: parsed.fatherName || "",
        motherName: parsed.motherName || "",
        dob: parsed.dob || "",
        idNumber: parsed.idNumber || "",
        afm: needle || "",
        licenseNumber: parsed.licenseNumber || "",
        existingCategories: Array.isArray(parsed.existingCategories) ? parsed.existingCategories : [],
        name: `${parsed.lastName || ""} ${parsed.firstName || ""}`.trim(),
        source: "gov-signed-dee",
        createdAt: todayLocal(),
      }];
    } else {
      studentId = student.id;
      const idx = s.students.findIndex((st) => st.id === studentId);
      if (idx >= 0) {
        let next = fillIfEmpty(s.students[idx], {
          lastName: parsed.lastName,
          firstName: parsed.firstName,
          fatherName: parsed.fatherName,
          motherName: parsed.motherName,
          dob: parsed.dob,
          idNumber: parsed.idNumber,
          afm: needle,
        });
        // Άδεια + κατηγορίες από ΔΕΕ: πάντα ενημέρωση (όχι μόνο αν κενό)
        if (parsed.licenseNumber) next.licenseNumber = parsed.licenseNumber;
        if ((parsed.existingCategories || []).length) {
          next.existingCategories = mergeExistingCategories(
            next.existingCategories,
            parsed.existingCategories,
          );
        }
        next.name = `${next.lastName || ""} ${next.firstName || ""}`.trim() || next.name;
        s.students[idx] = next;
      }
    }

    const cats = parsed.categories.length
      ? parsed.categories
      : (hintCat && CATEGORIES.includes(hintCat)
        ? [{
          cat: hintCat,
          isAuto: false,
          protocol: "",
          dee: {
            number: "",
            issueDate: parsed.issueDate,
            expiry: parsed.expiry,
            startAllowed: (parsed.createdAt || "").slice(0, 10) || parsed.issueDate,
            ...(parsed.createdAt ? { createdAt: parsed.createdAt } : {}),
          },
        }]
        : []);

    const ids = [];
    for (const c of cats) {
      if (!c.cat || !CATEGORIES.includes(c.cat)) continue;
      let ei = (s.enrollments || []).findIndex(
        (e) => e.studentId === studentId && String(e.category || "").toUpperCase() === c.cat,
      );
      if (ei >= 0) {
        const enr = s.enrollments[ei];
        s.enrollments[ei] = {
          ...enr,
          dee: mergeDee(enr.dee, c.dee),
          ...(c.isAuto && enr.gearbox !== "Automatic" ? { gearbox: "Automatic" } : {}),
          ...(parsed.licenseNumber && enr.type !== "Επέκταση" ? { type: "Επέκταση" } : {}),
          status: enr.status || "active",
        };
        ids.push(enr.id);
        continue;
      }
      const id = randomUUID();
      s.enrollments = [...(s.enrollments || []), {
        id,
        studentId,
        category: c.cat,
        gearbox: c.isAuto ? "Automatic" : "Manual",
        type: parsed.licenseNumber ? "Επέκταση" : "Αρχική",
        status: "active",
        startDate: todayLocal(),
        createdAt: todayLocal(),
        dee: c.dee || {},
        source: "gov-signed-dee",
      }];
      ids.push(id);
      created += 1;
    }
    // Ένα ψηφιακό ΔΕΕ ανά μαθητή → PDF μόνο στις ενεργές αδελφές (A1+B κλπ.)
    // Όχι σε ολοκληρωμένες (π.χ. παλιά ΑΜ με επιτυχία) — αλλιώς το purge τις σβήνει και χάνεται το PDF.
    if (studentId) {
      for (const e of s.enrollments || []) {
        if (e.studentId !== studentId) continue;
        if (ids.includes(e.id)) continue;
        if (!enrollmentAcceptsSharedDeePdf(s, e)) continue;
        ids.push(e.id);
      }
    }
    enrollmentIds = ids;
  });

  if (!studentId || !enrollmentIds.length) {
    if (
      skipUpload
      && studentId
      && (parsed.licenseNumber || (parsed.existingCategories || []).length)
    ) {
      return {
        ok: true,
        studentId,
        enrollmentIds: [],
        created,
        shared: 0,
        healed: true,
        licenseNumber: parsed.licenseNumber || "",
        existingCategories: parsed.existingCategories || [],
      };
    }
    return {
      ok: false,
      studentId,
      enrollmentIds: [],
      created,
      shared: 0,
      error: "χωρίς κατηγορίες στο PDF",
    };
  }

  if (skipUpload) {
    if (typeof ensureStudentPhoto === "function") {
      try {
        await ensureStudentPhoto(store, studentId, buf);
      } catch { /* optional */ }
    }
    return {
      ok: true,
      studentId,
      enrollmentIds,
      created,
      shared: 0,
      healed: true,
      parsedCats: enrollmentIds.length,
      licenseNumber: parsed.licenseNumber || "",
      existingCategories: parsed.existingCategories || [],
    };
  }

  // Ένα ανέβασμα → ίδιο meta σε όλες τις εγγραφές (όπως πρέπει για dual-cat)
  const entityId = enrollmentIds[0];
  const meta = await uploadPdfBase64({
    base64,
    kind: "dee",
    entityId,
    fileName,
  });

  const oldPaths = new Set();
  const protectedPaths = new Set();
  let shared = 0;
  let archived = 0;
  store.update((s) => {
    for (const id of enrollmentIds) {
      const i = (s.enrollments || []).findIndex((e) => e.id === id);
      if (i < 0) continue;
      let enr = s.enrollments[i];
      const prev = getSchoolDoc(enr, "dee")?.path || "";
      if (prev && prev !== meta.path) {
        oldPaths.add(prev);
        // Αλλαγή ΔΕΕ: κράτα παλιό PDF ως αποδεικτικό (το Gov το χάνει)
        enr = archiveEnrollmentDeePdf(enr, { reason: "dee-replace" });
        archived += 1;
        for (const p of protectedDeeArchivePaths(enr)) protectedPaths.add(p);
      }
      if (prev !== meta.path) shared += 1;
      s.enrollments[i] = withSchoolDoc(enr, "dee", meta);
    }
  });
  for (const p of oldPaths) {
    if (protectedPaths.has(p)) continue; // αποδεικτικό — μην σβήσεις από R2
    let stillUsed = false;
    store.update((s) => {
      stillUsed = (s.enrollments || []).some((e) => {
        if (getSchoolDoc(e, "dee")?.path === p) return true;
        if (getSchoolDoc(e, "dee_previous")?.path === p) return true;
        return (e?.schoolDocs?.dee_proofs || []).some((x) => x?.path === p);
      });
    });
    if (!stillUsed) deleteSchoolDoc(p).catch(() => {});
  }

  // Επιβεβαίωση ότι το path υπάρχει (orphan UUID)
  const exists = await schoolDocExists(meta.path).catch(() => false);
  if (!exists) {
    return {
      ok: false,
      studentId,
      enrollmentIds,
      created,
      shared,
      error: "το PDF δεν βρέθηκε στο R2 μετά το upload",
    };
  }

  if (typeof ensureStudentPhoto === "function") {
    try {
      await ensureStudentPhoto(store, studentId, buf);
    } catch {
      /* φωτό optional */
    }
  } else {
    try {
      const photo = extractStudentPhotoFromDeePdf(buf);
      if (photo?.length) {
        /* caller μπορεί να ανεβάσει — εδώ μόνο extract */
      }
    } catch { /* ignore */ }
  }

  return { ok: true, studentId, enrollmentIds, created, shared, parsedCats: enrollmentIds.length };
}
