import { randomUUID } from "node:crypto";
import {
  isExamRecordedResult,
  isExamPassResult,
  mapGovExamResultToApp,
  parsePracticalExamResultsFromGovProfile,
  pickGovPracticalResultForExam,
  isExamPastGracePeriod,
  EXAM_PASS,
} from "./parse.mjs";
import { todayLocal } from "./stateStore.mjs";

function digits(s) {
  return String(s || "").replace(/\D/g, "");
}

function fold(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/** Gov «Υποψήφιοι οδηγοί»: ΟΝΟΜΑ ΕΠΩΝΥΜΟ — τελευταίο token = επίθετο. */
function splitName(fullName) {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { lastName: "", firstName: "" };
  if (parts.length === 1) return { lastName: parts[0], firstName: "" };
  return {
    firstName: parts.slice(0, -1).join(" "),
    lastName: parts[parts.length - 1],
  };
}

function normalizeProcedure(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (/επέκτ|επεκτ|extension/.test(s)) return "Επέκταση";
  if (/αρχικ|initial/.test(s)) return "Αρχική";
  return "";
}

function enrollmentTypeFromRow(row, student) {
  const blob = [row?.procedure, ...(row?.cells || []), row?.status].filter(Boolean).join(" ");
  const fromProc = normalizeProcedure(row?.procedure) || normalizeProcedure(blob);
  if (fromProc) return fromProc;
  const lic = String(student?.licenseNumber || "").replace(/\D/g, "");
  if (lic.length >= 5 || (student?.existingCategories || []).length) return "Επέκταση";
  return "Αρχική";
}

function catCode(raw) {
  const t = String(raw || "").toUpperCase().replace(/Α/g, "A").replace(/Β/g, "B").replace(/Ε/g, "E");
  for (const code of ["B121", "B17", "BE", "CE", "DE", "C1", "D1", "A1", "A2", "AM", "A", "B", "C", "D"]) {
    if (new RegExp(`(?:^|[^A-Z0-9])${code}(?:[^A-Z0-9]|$)`).test(t)) return code;
  }
  return "";
}

/** Ίδιο με Desktop EXAM_DURATIONS / THEORY_EXAM_DUR */
const EXAM_DURATIONS = {
  B: 30, B17: 30, BE: 30,
  AM: 35, A1: 35, A2: 35, A: 35, B121: 35,
  C1: 55, C: 55, CE: 55, D1: 55, D: 55, DE: 55,
};
const THEORY_EXAM_DUR = 90;

export function examDurationMinutes(category) {
  const cat = catCode(category);
  return EXAM_DURATIONS[cat] || 55;
}

function toIsoDate(raw) {
  const s = String(raw || "").trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const gr = s.match(/(\d{1,2})[./\-](\d{1,2})[./\-](\d{2,4})/);
  if (!gr) return "";
  let y = Number(gr[3]);
  if (y < 100) y += 2000;
  return `${y}-${String(Number(gr[2])).padStart(2, "0")}-${String(Number(gr[1])).padStart(2, "0")}`;
}

function clock(raw) {
  const m = String(raw || "").match(/(\d{1,2})[:.](\d{2})/);
  if (!m) return "";
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

export function matchCandidateName(name1, name2) {
  if (!name1 || !name2) return false;
  const f1 = fold(name1);
  const f2 = fold(name2);
  if (f1 === f2 || f1.includes(f2) || f2.includes(f1)) return true;
  const tokens1 = f1.split(/[\s,.-]+/).filter((t) => t.length >= 3);
  const tokens2 = f2.split(/[\s,.-]+/).filter((t) => t.length >= 3);
  if (tokens1.length >= 2 && tokens1.every((t) => f2.includes(t))) return true;
  if (tokens2.length >= 2 && tokens2.every((t) => f1.includes(t))) return true;
  if (tokens1.length === 1 && tokens1[0].length >= 4 && f2.includes(tokens1[0])) return true;
  if (tokens2.length === 1 && tokens2[0].length >= 4 && f1.includes(tokens2[0])) return true;
  return false;
}

function findStudent(students, afm, fullName) {
  const a = digits(afm);
  if (a) {
    const byAfm = (students || []).find((s) => digits(s.afm) === a);
    if (byAfm) return byAfm;
  }
  if (!fullName) return null;
  return (students || []).find((s) => {
    const sName = `${s.lastName || ""} ${s.firstName || ""} ${s.name || ""}`;
    return matchCandidateName(sName, fullName);
  }) || null;
}

function pickEnrollment(state, student, category) {
  const list = (state.enrollments || []).filter((e) => e.studentId === student.id);
  if (!list.length) return null;
  const cat = catCode(category);
  if (cat) {
    const hit = list.find((e) => catCode(e.category) === cat);
    if (hit) return hit;
  }
  return list.find((e) => String(e.status || "active") !== "inactive") || list[0];
}

function defaultInstructorId(state, category) {
  const list = state.instructors || [];
  const cat = catCode(category);
  const hit = list.find((i) => !i.categories?.length || i.categories.includes(cat) || (cat === "B121" && i.categories?.includes("A1")));
  return hit?.id || list[0]?.id || "";
}

/** Ίδια λογική με Desktop: όχημα κατάλληλο για κατηγορία (+ κιβώτιο). */
function vehicleSuitable(vehicle, category, gearbox) {
  const cat = catCode(category);
  const want = cat === "B121" ? ["A1", "B121"] : cat ? [cat] : [];
  if (want.length && vehicle?.categories?.length) {
    if (!vehicle.categories.some((c) => want.includes(String(c || "").toUpperCase()))) return false;
  }
  if (gearbox && cat !== "B121" && vehicle?.gearbox && vehicle.gearbox !== gearbox) return false;
  return true;
}

function defaultVehicleId(state, category, enrollment) {
  const gearbox = enrollment?.gearbox || "Manual";
  const list = state.vehicles || [];
  const suitable = list.filter((v) => vehicleSuitable(v, category || enrollment?.category, gearbox));
  return suitable[0]?.id || "";
}

function instructorOk(instructor, category) {
  const cat = catCode(category);
  if (!instructor) return false;
  if (!instructor.categories?.length) return true;
  if (cat === "B121") {
    return instructor.categories.includes("A1") || instructor.categories.includes("B121");
  }
  return !cat || instructor.categories.includes(cat);
}

/**
 * Διορθώνει όχημα / εκπαιδευτή / διάρκεια σε υπάρχουσα πρακτική
 * αν λείπουν ή δεν ταιριάζουν στην κατηγορία.
 * @returns {boolean}
 */
export function healPracticalExamResources(s, examIndex, enrollment) {
  if (!s?.exams || examIndex < 0 || examIndex >= s.exams.length) return false;
  const ex = s.exams[examIndex];
  const cat = ex.category || enrollment?.category || "";
  const gearbox = enrollment?.gearbox || "Manual";
  const patch = {};

  const veh = (s.vehicles || []).find((v) => v.id === ex.vehicleId);
  if (!ex.vehicleId || !vehicleSuitable(veh, cat, gearbox)) {
    const next = defaultVehicleId(s, cat, enrollment);
    if (next && next !== ex.vehicleId) patch.vehicleId = next;
  }

  const ins = (s.instructors || []).find((i) => i.id === ex.instructorId);
  if (!ex.instructorId || !instructorOk(ins, cat)) {
    const next = defaultInstructorId(s, cat);
    if (next && next !== ex.instructorId) patch.instructorId = next;
  }

  const byCat = examDurationMinutes(cat);
  const rawDur = Number(ex.duration);
  if (!(rawDur > 0) || (rawDur === 45 && byCat !== 45)) {
    if (ex.duration !== byCat) patch.duration = byCat;
  }

  if (!Object.keys(patch).length) return false;
  s.exams[examIndex] = { ...ex, ...patch };
  return true;
}

/** Heal όλες τις πρακτικές χωρίς σωστό όχημα/εκπαιδευτή/διάρκεια. */
export function healAllPracticalExamResources(s) {
  let n = 0;
  for (let i = 0; i < (s.exams || []).length; i += 1) {
    const enr = (s.enrollments || []).find((e) => e.id === s.exams[i].enrollmentId);
    if (healPracticalExamResources(s, i, enr)) n += 1;
  }
  return n;
}

function examExists(state, enrollmentId, date, category, kind) {
  const needle = String(date || "").slice(0, 10);
  const list = kind === "theory" ? state.theoryExams : state.exams;
  const cat = catCode(category);
  return (list || []).some((e) => {
    if (String(e.date || "").slice(0, 10) !== needle) return false;
    if (e.enrollmentId !== enrollmentId) return false;
    if (kind === "practical" && cat && catCode(e.category) !== cat) return false;
    return true;
  });
}

function extractExamRow(r, kindHint) {
  const afm = digits(r.afm);
  const fullName = String(r.fullName || "").trim();
  if (!afm && !fullName) return null;
  const blob = [...(r.cells || []), r.examDateTime, r.status, r.rowText].filter(Boolean).join(" ");
  let date = "";
  let startTime = "";
  const dt = blob.match(/(\d{1,2})[./\-](\d{1,2})[./\-](\d{2,4})\s*[,\s]*(\d{1,2})[:.](\d{2})/);
  if (dt) {
    let y = Number(dt[3]);
    if (y < 100) y += 2000;
    date = `${y}-${String(Number(dt[2])).padStart(2, "0")}-${String(Number(dt[1])).padStart(2, "0")}`;
    startTime = `${String(Number(dt[4])).padStart(2, "0")}:${dt[5]}`;
  } else {
    date = toIsoDate(r.examDateTime || r.examDate || "");
    startTime = clock(r.examTime || r.examDateTime) || "10:00";
  }
  const category = catCode(r.category) || catCode((r.cells || []).join(" "));
  const mappedResult = mapGovExamResultToApp(r.examResult) || mapGovExamResultToApp(blob);
  const status = String(r.status || "").trim();
  const foldSt = fold(status);
  // Απορριφθέν/ακυρωμένο χωρίς αποτέλεσμα → έξω
  if (/απορριφ|ακυρ/.test(foldSt) && !mappedResult) return null;
  // «Νέο» χωρίς ημερομηνία εξέτασης = αίτηση, όχι προγραμματισμένη
  if (/\bνεο\b/.test(foldSt) && !mappedResult && !date) return null;
  if (!date && !mappedResult) return null;
  if (!date) date = toIsoDate(r.submissionDate) || "";
  if (!startTime) startTime = "10:00";

  let kind = kindHint;
  if (!kind) {
    if (r.questionnaire || /ερωτηματολ/i.test(blob)) kind = "theory";
    else kind = "practical";
  }
  const questionnaires = [];
  const qm = String(r.questionnaire || blob).match(/ερωτηματολ[^\d]*(\d+)/i) || String(r.questionnaire || "").match(/(\d+)/);
  if (qm) questionnaires.push(qm[1]);

  return {
    afm,
    fullName,
    date,
    startTime,
    category,
    mappedResult,
    examResult: r.examResult,
    status: status || "Προγραμματισμένη",
    questionnaires,
    templates: questionnaires[0] === "2" ? ["ER2"] : questionnaires.length ? ["ER1"] : kind === "theory" ? ["ER1"] : [],
    mnemonicUrl: String(r.mnemonicUrl || "").trim(),
    hasMnemonicView: !!r.hasMnemonicView || !!r.mnemonicUrl,
    rowIndex: Number.isFinite(Number(r.rowIndex)) ? Number(r.rowIndex) : -1,
    kind,
  };
}

/** Κενή τιμή ημ. ΔΕΕ από Gov (—, -, κενό). */
export function isBlankDeeDate(v) {
  const s = String(v || "").replace(/\u00a0/g, " ").trim();
  if (!s) return true;
  if (/^[-–—·.•]+$/.test(s)) return true;
  if (/^(n\/?a|null|none|κεν|χωρις)$/i.test(s)) return true;
  return false;
}

/** Ενεργή γραμμή υποψηφίου (όχι ακυρωμένη / ανενεργή / απορριφθείσα). */
export function isActiveCandidateRow(row) {
  const blob = fold(`${row?.status || ""} ${(row?.buttons || []).join(" ")} ${row?.rowText || ""} ${(row?.cells || []).join(" ")}`);
  if (/ακυρ|ανενεργ|απορριφ|απενεργ|διακοπ|ολοκληρωμ.*αδει/.test(blob) && !/ενεργ|σε ισχυ|προγραμματισ/.test(blob)) {
    return false;
  }
  // Ρητά ανενεργό status
  if (/^ανενεργ|^ακυρ|^απορριφ/.test(fold(row?.status || ""))) return false;
  // Αν υπάρχει ρητά «ενεργ» / «σε ισχύ» → OK
  if (/ενεργ|σε ισχυ|ισχυουσα|ενεργη/.test(blob)) return true;
  // Χωρίς ξεκάθαρο status: κράτα (συχνά η στήλη είναι κενή για ενεργούς)
  if (!String(row?.status || "").trim()) return true;
  // Άλλα status (π.χ. προγραμματισμένη διαδικασία) — κράτα εκτός αν φαίνεται κλειστό
  return !/ακυρ|ανενεργ|απορριφ/.test(fold(row?.status || ""));
}

/** Μόνο ενεργές γραμμές υποψηφίων από το Gov. */
export function filterActiveCandidates(rows) {
  return (rows || []).filter(isActiveCandidateRow);
}

/**
 * Στο Gov: κενές Ημ. έκδοσης ΚΑΙ Ημ. λήξης Δελτίου Εκπαίδευσης
 * → χρειάζεται εμπλουτισμός στοιχείων στην εγγραφή.
 */
export function govRowMissingDeeDates(row) {
  if (!row) return false;
  const issued = row.deeIssued ?? row.deeIssue ?? "";
  const expiry = row.deeExpiry ?? row.deeExpire ?? "";
  const hasIssuedKey = Object.prototype.hasOwnProperty.call(row, "deeIssued")
    || Object.prototype.hasOwnProperty.call(row, "deeIssue");
  const hasExpiryKey = Object.prototype.hasOwnProperty.call(row, "deeExpiry")
    || Object.prototype.hasOwnProperty.call(row, "deeExpire");
  if (!hasIssuedKey && !hasExpiryKey) return false;
  return isBlankDeeDate(issued) && isBlankDeeDate(expiry);
}

/** @deprecated χρήση filterActiveCandidates + govRowMissingDeeDates */
export function filterActiveCandidatesMissingDeeDates(rows) {
  return filterActiveCandidates(rows).filter(govRowMissingDeeDates);
}

/** Ενεργή/προγραμματισμένη εξέταση (όχι απορριφθέν/ακυρωμένο· «Νέο» μόνο αν έχει ημ. εξέτασης). */
export function isActiveGovExamRow(row) {
  const st = fold(row?.status || "");
  if (/ακυρ|απορριφ/.test(st)) return false;
  if (/^νεο$|\bνεο\b/.test(st) && !row?.examResult && !row?.mappedResult) {
    const hasExamDate = !!(
      toIsoDate(row?.examDateTime || row?.examDate || row?.date || "")
      || (Array.isArray(row?.cells) && row.cells.some((c) => toIsoDate(c) && !/υποβολ/i.test(String(c || ""))))
    );
    if (!hasExamDate) return false;
  }
  return true;
}

export function applyCandidates(update, scrapedRows) {
  let created = 0;
  let updated = 0;
  let enrollments = 0;
  update((s) => {
    for (const row of scrapedRows || []) {
      const afm = digits(row.afm);
      const fullName = String(row.fullName || "").trim();
      if (!afm && !fullName) continue;
      const { lastName, firstName } = splitName(fullName);
      let student = findStudent(s.students, afm, fullName);
      if (!student) {
        student = {
          id: randomUUID(),
          lastName: lastName || fullName || "—",
          firstName: firstName || "",
          name: `${lastName || ""} ${firstName || ""}`.trim() || fullName,
          afm: afm || "",
          lastNameLatin: lastName || "",
          firstNameLatin: firstName || "",
          source: "gov-worker",
          createdAt: todayLocal(),
        };
        s.students = [...(s.students || []), student];
        created += 1;
      } else {
        const idx = s.students.findIndex((x) => x.id === student.id);
        if (idx >= 0) {
          const cur = s.students[idx];
          const patch = {};
          if (afm && !digits(cur.afm)) patch.afm = afm;
          if (lastName && firstName) {
            if (fold(cur.lastName) !== fold(lastName)) patch.lastName = lastName;
            if (fold(cur.firstName) !== fold(firstName)) patch.firstName = firstName;
            if (fold(cur.lastNameLatin) === fold(cur.lastName) || !cur.lastNameLatin) patch.lastNameLatin = lastName;
            if (fold(cur.firstNameLatin) === fold(cur.firstName) || !cur.firstNameLatin) patch.firstNameLatin = firstName;
          } else {
            if (lastName && !cur.lastName) patch.lastName = lastName;
            if (firstName && !cur.firstName) patch.firstName = firstName;
          }
          if (Object.keys(patch).length) {
            const nextLast = patch.lastName || cur.lastName || "";
            const nextFirst = patch.firstName || cur.firstName || "";
            s.students[idx] = {
              ...cur,
              ...patch,
              name: `${nextLast} ${nextFirst}`.trim() || cur.name,
            };
            updated += 1;
            student = s.students[idx];
          }
        }
      }
      const category = catCode(row.category)
        || catCode((row.cells || []).join(" "))
        || catCode(`${row.rowText || ""} ${(row.buttons || []).join(" ")}`);
      const type = enrollmentTypeFromRow(row, student);
      if (category && student?.id) {
        const existingIdx = (s.enrollments || []).findIndex(
          (e) => e.studentId === student.id && catCode(e.category) === category,
        );
        if (existingIdx < 0) {
          s.enrollments = [...(s.enrollments || []), {
            id: randomUUID(),
            studentId: student.id,
            category,
            type,
            gearbox: "Manual",
            status: "active",
            startDate: todayLocal(),
            source: "gov-worker",
          }];
          enrollments += 1;
        } else if (type === "Επέκταση" && s.enrollments[existingIdx].type !== "Επέκταση") {
          s.enrollments[existingIdx] = { ...s.enrollments[existingIdx], type: "Επέκταση" };
          updated += 1;
        }
      }
    }
  });
  return { created, updated, enrollments };
}

export function applyExams(update, state, scrapedRows, kindHint) {
  let imported = 0;
  let skippedExisting = 0;
  let noStudent = 0;
  let resultsUpdated = 0;
  const added = [];
  const mnemonicTargets = [];
  const today = todayLocal();

  update((s) => {
    for (const raw of scrapedRows || []) {
      const row = extractExamRow(raw, kindHint);
      if (!row) continue;
      const kind = row.kind || kindHint || "practical";
      const student = findStudent(s.students, row.afm, row.fullName);
      if (!student) {
        noStudent += 1;
        continue;
      }
      let enrollment = pickEnrollment(s, student, row.category);
      if (!enrollment && row.category) {
        enrollment = {
          id: randomUUID(),
          studentId: student.id,
          category: row.category,
          type: "Αρχική",
          gearbox: "Manual",
          status: "active",
          startDate: todayLocal(),
          source: "gov-worker",
        };
        s.enrollments = [...(s.enrollments || []), enrollment];
      }
      if (!enrollment) {
        noStudent += 1;
        continue;
      }

      if (row.date && examExists(s, enrollment.id, row.date, row.category, kind)) {
        skippedExisting += 1;
        if (kind === "practical") {
          const i = (s.exams || []).findIndex((e) =>
            e.enrollmentId === enrollment.id
            && String(e.date || "").slice(0, 10) === row.date
            && (!row.category || catCode(e.category) === catCode(row.category)),
          );
          if (i >= 0) {
            healPracticalExamResources(s, i, enrollment);
            if (row.mappedResult && !isExamRecordedResult(s.exams[i].result)) {
              s.exams[i] = {
                ...s.exams[i],
                result: row.mappedResult,
                resultSource: "gov-worker",
                resultSyncedAt: new Date().toISOString(),
              };
              resultsUpdated += 1;
            }
          }
        }
        continue;
      }

      if (kind === "practical") {
        const instructorId = defaultInstructorId(s, row.category || enrollment.category);
        const vehicleId = defaultVehicleId(s, row.category || enrollment.category, enrollment);
        const category = row.category || enrollment.category || "B";
        const exam = {
          id: randomUUID(),
          enrollmentId: enrollment.id,
          category,
          instructorId,
          vehicleId,
          date: row.date,
          startTime: row.startTime || "10:00",
          duration: examDurationMinutes(category),
          result: row.mappedResult && row.date <= today ? row.mappedResult : null,
          resultSource: row.mappedResult ? "gov-worker" : undefined,
          resultSyncedAt: row.mappedResult ? new Date().toISOString() : undefined,
          source: "gov-worker",
        };
        if (row.mappedResult && row.date <= today) resultsUpdated += 1;
        s.exams = [...(s.exams || []), exam];
        const entry = {
          exam,
          afm: row.afm,
          fullName: row.fullName,
          examDate: row.date,
          category: exam.category,
          mnemonicUrl: row.mnemonicUrl,
          hasMnemonicView: row.hasMnemonicView,
          rowIndex: row.rowIndex,
        };
        added.push(entry);
        // Μόνο αν υπάρχει πραγματικά «Προβολή» (ή URL) — αλλιώς άσκοπο fail
        if (row.hasMnemonicView || row.mnemonicUrl) {
          mnemonicTargets.push(entry);
        }
        imported += 1;
      } else {
        const exam = {
          id: randomUUID(),
          enrollmentId: enrollment.id,
          date: row.date,
          startTime: row.startTime || "10:00",
          templates: row.templates?.length ? row.templates : ["ER1"],
          duration: THEORY_EXAM_DUR,
          result: null,
          source: "gov-worker",
        };
        s.theoryExams = [...(s.theoryExams || []), exam];
        added.push({ exam, afm: row.afm, fullName: row.fullName });
        imported += 1;
      }
    }

    // Μνημόνια για υπάρχουσες χωρίς PDF
    if (kindHint === "practical" || !kindHint) {
      for (const exam of s.exams || []) {
        if (exam?.schoolDocs?.mnemonic?.path) continue;
        if (mnemonicTargets.some((t) => t.exam?.id === exam.id)) continue;
        const enr = (s.enrollments || []).find((e) => e.id === exam.enrollmentId);
        const st = (s.students || []).find((x) => x.id === enr?.studentId);
        const stAfm = digits(st?.afm);
        const stName = String(st?.name || `${st?.lastName || ""} ${st?.firstName || ""}`).trim();
        const row = (scrapedRows || []).find((r) => {
          if (stAfm && digits(r.afm) === stAfm) return true;
          return matchCandidateName(stName, r.fullName);
        });
        if (String(exam.date || "").slice(0, 10) >= today || (row && (row.hasMnemonicView || row.mnemonicUrl))) {
          mnemonicTargets.push({
            exam,
            afm: stAfm,
            fullName: stName || row?.fullName || "",
            examDate: exam.date,
            category: exam.category,
            mnemonicUrl: row?.mnemonicUrl || "",
            hasMnemonicView: true,
            rowIndex: row?.rowIndex,
          });
        }
      }
    }

    // Αυτόματη διόρθωση οχήματος / εκπαιδευτή / διάρκειας σε όλες τις πρακτικές
    if (kindHint === "practical" || !kindHint) {
      healAllPracticalExamResources(s);
    }
  });

  return { imported, skippedExisting, noStudent, resultsUpdated, added, mnemonicTargets };
}

export function classifyCandidateRow(row) {
  const blob = fold([
    row?.status,
    row?.rowText,
    ...(row?.cells || []),
    ...(row?.buttons || []),
  ].filter(Boolean).join(" "));
  // «Εγκεκριμένη αίτηση Δελτίου Εκπαίδευσης» / ψηφιακά υπογεγραμμένο ΔΕΕ
  if (
    (/εγκεκριμεν/.test(blob) && /αιτησ/.test(blob) && /δελτι/.test(blob))
    || (/ψηφιακ/.test(blob) && /υπογεγρ/.test(blob) && /δελτι/.test(blob))
  ) return "signed-dee";
  if (/χωρις/.test(blob) && /δελτι/.test(blob)) return "profile";
  // Ημ. έκδοσης+λήξης στο Gov → υπάρχει ψηφιακό ΔΕΕ προς λήψη
  if (!govRowMissingDeeDates(row)) {
    const issued = row?.deeIssued ?? row?.deeIssue ?? "";
    const expiry = row?.deeExpiry ?? row?.deeExpire ?? "";
    if (!isBlankDeeDate(issued) || !isBlankDeeDate(expiry)) return "signed-dee";
  }
  return "";
}

export function profileToStudentPatch(pairs) {
  const patch = {};
  const map = [
    [/αφμ/, "afm"],
    [/αμκα/, "amka"],
    [/αδτ|ταυτοτ/, "idNumber"],
    [/επωνυμο/, "lastName"],
    [/ονομα πατερα|πατρωνυμο/, "fatherName"],
    [/ονομα μητερα|μητρωνυμο/, "motherName"],
    [/^ονομα$|ονομα$/, "firstName"],
    [/ημ.*γενν|γεννησ/, "dob"],
    [/e-?mail|email|ηλεκτρονικ.*ταχυδρομ/, "email"],
    [/κινητ/, "mobile"],
    [/τηλεφων|τηλ\b/, "phone"],
    [/^χωρα$|^χωρα\s/, "birthCountry"],
    [/^τοπος$|τοπος\s*γενν/, "birthPlace"],
    [/περιφερειακη\s*ενοτητα/, "regionalUnit"],
    [/^περιφερεια$/, "region"],
    [/^δημος$/, "municipality"],
    [/^πολη$/, "city"],
    [/διευθυνση\s*κατοικ|^διευθυνση$/, "street"],
    [/ταχυδρομικ|^τ\.?κ\.?$/, "postalCode"],
  ];
  for (const pair of pairs || []) {
    const label = fold(pair.label).replace(/[\s*:：]+$/g, "");
    const value = String(pair.value || "").trim();
    if (!value) continue;
    for (const [re, key] of map) {
      if (!re.test(label) || patch[key]) continue;
      if (key === "dob") {
        const m = value.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
        if (!m) break;
        let y = Number(m[3]);
        if (y < 100) y += 2000;
        patch.dob = `${y}-${String(Number(m[2])).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}`;
      } else if (key === "afm" || key === "amka" || key === "postalCode") {
        patch[key] = digits(value);
      } else if (key === "phone") {
        const d = digits(value).replace(/^30(?=69\d{8}$)/, "");
        if (/^69\d{8}$/.test(d) && !patch.mobile) {
          patch.mobile = d;
        } else {
          patch.phone = value;
        }
      } else if (key === "mobile") {
        patch.mobile = digits(value).replace(/^30(?=69\d{8}$)/, "") || value;
      } else if (key === "municipality") {
        patch.municipality = value;
        if (!patch.city) patch.city = value;
      } else if (key === "street") {
        patch.address = value;
        const sm = value.match(/^(.+?)\s+(\d+[A-Za-zΑ-Ωα-ω]?)$/);
        if (sm) {
          patch.street = sm[1].trim();
          if (!patch.streetNo) patch.streetNo = sm[2].trim();
        } else {
          patch.street = value;
        }
      } else {
        patch[key] = value;
      }
      break;
    }
  }
  if (!patch.mobile && patch.phone && /^(?:30)?69\d{8}$/.test(digits(patch.phone))) {
    patch.mobile = patch.phone;
  }
  return patch;
}

function enrollmentWaitingForDee(e) {
  if (!e || e.inactive === true) return false;
  if (String(e.category || "").toUpperCase() === "B121") return false;
  return !(e.dee && (e.dee.issueDate || e.dee.expiry || e.dee.number));
}

/**
 * Επιτυχίες από καρτέλα Gov → ενημέρωση/δημιουργία εξετάσεων (ιστορικοί «Σε αναμονή»).
 */
export function applyGovPracticalPassesForStudent(s, studentId, govRows, { forceComplete = false } = {}) {
  if (!s || !studentId) return 0;
  const passes = (govRows || []).filter((r) => isExamPassResult(r?.result) && r?.date);
  if (!passes.length && !forceComplete) return 0;

  const latestByCat = new Map();
  for (const p of passes) {
    const cat = catCode(p.category) || "_";
    const prev = latestByCat.get(cat);
    if (!prev || String(p.date) > String(prev.date)) latestByCat.set(cat, p);
  }

  const exams = [...(s.exams || [])];
  const hasPass = (enrollmentId) =>
    exams.some((ex) => ex.enrollmentId === enrollmentId && isExamPassResult(ex.result));
  let updated = 0;

  function applyPass(enr, pass, cat) {
    if (!enr?.id || !pass?.result) return false;
    let idx = exams.findIndex(
      (ex) =>
        ex.enrollmentId === enr.id
        && !isExamRecordedResult(ex.result)
        && String(ex.date || "").slice(0, 10) === String(pass.date || "").slice(0, 10),
    );
    if (idx < 0) {
      idx = exams.findIndex((ex) => {
        if (ex.enrollmentId !== enr.id || isExamRecordedResult(ex.result)) return false;
        const exCat = catCode(ex.category) || catCode(enr.category);
        return !cat || !exCat || exCat === cat;
      });
    }
    const category = enr.category || cat || pass.category || "";
    const stamp = {
      result: pass.result,
      resultSource: "gov-worker-history",
      resultSyncedAt: new Date().toISOString(),
      date: pass.date || todayLocal(),
      startTime: pass.startTime || "10:00",
      category,
      duration: examDurationMinutes(category),
    };
    if (idx >= 0) {
      const prev = exams[idx];
      const keepDur = Number(prev.duration) > 0 && Number(prev.duration) !== 45
        ? prev.duration
        : stamp.duration;
      exams[idx] = {
        ...prev,
        ...stamp,
        date: prev.date || stamp.date,
        duration: keepDur,
      };
    } else {
      exams.push({ id: randomUUID(), enrollmentId: enr.id, ...stamp });
    }
    const j = (s.enrollments || []).findIndex((e) => e.id === enr.id);
    if (j >= 0 && isExamPassResult(pass.result)) {
      s.enrollments[j] = { ...s.enrollments[j], inactive: true };
      const si = (s.students || []).findIndex((st) => st.id === studentId);
      if (si >= 0) {
        const st = s.students[si];
        const cats = Array.isArray(st.existingCategories) ? [...st.existingCategories] : [];
        const want = String(enr.category || cat || "").toUpperCase();
        if (want && !cats.some((c) => String(c?.category || "").toUpperCase() === want)) {
          cats.push({ category: enr.category || cat, since: stamp.date, gearbox: enr.gearbox || "Manual" });
          s.students[si] = { ...st, existingCategories: cats };
        }
      }
    }
    return true;
  }

  for (const [catKey, pass] of latestByCat) {
    const cat = catKey === "_" ? "" : catKey;
    const candidates = (s.enrollments || []).filter((e) => {
      if (e.studentId !== studentId) return false;
      if (hasPass(e.id)) return false;
      const eCat = catCode(e.category);
      if (cat && eCat && eCat !== cat) return false;
      if (cat && !eCat) return false;
      return true;
    });
    if (!candidates.length) continue;
    candidates.sort((a, b) => (enrollmentWaitingForDee(a) ? 0 : 1) - (enrollmentWaitingForDee(b) ? 0 : 1));
    if (applyPass(candidates[0], pass, cat)) updated += 1;
  }

  if (forceComplete && updated === 0) {
    for (const enr of (s.enrollments || []).filter(
      (e) => e.studentId === studentId && !hasPass(e.id) && enrollmentWaitingForDee(e),
    )) {
      if (applyPass(enr, {
        date: String(enr.startDate || todayLocal()).slice(0, 10),
        startTime: "10:00",
        category: enr.category || "",
        result: EXAM_PASS,
      }, catCode(enr.category))) updated += 1;
    }
  }

  if (updated) s.exams = exams;
  return updated;
}

export {
  parsePracticalExamResultsFromGovProfile,
  pickGovPracticalResultForExam,
  isExamPastGracePeriod,
  isExamRecordedResult,
  isExamPassResult,
  digits,
  findStudent,
  catCode,
  enrollmentWaitingForDee,
};
