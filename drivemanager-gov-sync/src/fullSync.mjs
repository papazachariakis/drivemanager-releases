import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "./config.mjs";
import { createStateStore } from "./stateStore.mjs";
import {
  withBrowser,
  ensureGovLogin,
  scrapeAllPages,
  navigateGov,
  clickGovTab,
  scrapeCandidateProfile,
} from "./govBrowser.mjs";
import {
  applyCandidates,
  applyExams,
  profileToStudentPatch,
  parsePracticalExamResultsFromGovProfile,
  pickGovPracticalResultForExam,
  applyGovPracticalPassesForStudent,
  enrollmentWaitingForDee,
  isExamPastGracePeriod,
  isExamRecordedResult,
  isExamPassResult,
  digits,
  findStudent,
  filterActiveCandidates,
  govRowMissingDeeDates,
  isActiveGovExamRow,
  isActiveCandidateRow,
  catCode,
} from "./applyImport.mjs";
import { mapGovExamResultToApp, isGovCandidateLicenseTrackCompleted } from "./parse.mjs";
import { downloadMnemonicPdf, downloadSignedDeePdf } from "./pdfDownloads.mjs";
import {
  uploadPdfBase64,
  uploadImageBase64,
  downloadSchoolDocBuffer,
  withSchoolDoc,
  getSchoolDoc,
  schoolDocExists,
  findLatestSchoolDoc,
  deleteSchoolDoc,
  studentHasStoredPhoto,
} from "./docsR2.mjs";
import { extractStudentPhotoFromDeePdf } from "./deePhoto.mjs";
import { importSignedDeeFromBase64 } from "./signedDeeImport.mjs";
import { todayLocal } from "./stateStore.mjs";
import { progressStart, reportProgress, progressDone, progressInPhase, progressGet } from "./progress.mjs";
import { loadSyncMeta, saveSyncMeta, hashGovRows, isStaleIso } from "./govSyncMeta.mjs";
import {
  FAST_EXAM_LOOKBACK_DAYS,
  FAST_EXAM_AHEAD_DAYS,
  FAST_RESULT_MIN_HOURS,
  filterCandidateRowsByDeeCutoff,
  filterExamRowsWithinDays,
  deeIssuedCutoffIso,
  isExamAtLeastHoursPast,
} from "./syncSelective.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Επανασυνδέει ΔΕΕ/μνημόνιο από R2 όταν χάθηκε το path στη βάση
 * (λάθος heal) αλλά το PDF υπάρχει ακόμα στο bucket.
 */
async function recoverSchoolDocsFromR2(store) {
  let recoveredDee = 0;
  let recoveredMn = 0;
  const today = todayLocal();
  const deePatches = [];
  const mnPatches = [];

  for (const enr of store.state.enrollments || []) {
    if (!isActiveEnrollment(enr, store.state)) continue;
    if (getSchoolDoc(enr, "dee")?.path) continue;
    try {
      const meta = await findLatestSchoolDoc("dee", enr.id);
      if (meta?.path) deePatches.push({ id: enr.id, meta });
    } catch (err) {
      console.warn(`[full] recover ΔΕΕ ${enr.id}: ${err?.message || err}`);
    }
  }
  for (const exam of store.state.exams || []) {
    if (getSchoolDoc(exam, "mnemonic")?.path) continue;
    try {
      const meta = await findLatestSchoolDoc("mnemonic", exam.id);
      if (meta?.path) mnPatches.push({ id: exam.id, meta });
    } catch (err) {
      console.warn(`[full] recover μνημόνιο ${exam.id}: ${err?.message || err}`);
    }
  }

  if (deePatches.length || mnPatches.length) {
    store.update((s) => {
      for (const { id, meta } of deePatches) {
        const i = (s.enrollments || []).findIndex((e) => e.id === id);
        if (i >= 0) s.enrollments[i] = withSchoolDoc(s.enrollments[i], "dee", meta);
      }
      for (const { id, meta } of mnPatches) {
        const i = (s.exams || []).findIndex((e) => e.id === id);
        if (i >= 0) s.exams[i] = withSchoolDoc(s.exams[i], "mnemonic", meta);
      }
    });
    recoveredDee = deePatches.length;
    recoveredMn = mnPatches.length;
  }

  // Ένα ψηφιακό ΔΕΕ ανά μαθητή → μοίρασε path σε όλες τις ενεργές κατηγορίες
  let sharedDee = 0;
  const studentIds = new Set(
    (store.state.enrollments || [])
      .filter((e) => isActiveEnrollment(e, store.state) && getSchoolDoc(e, "dee")?.path)
      .map((e) => e.studentId)
      .filter(Boolean),
  );
  for (const studentId of studentIds) {
    const shared = findSharedDeeMeta(store.state, studentId);
    if (!shared?.meta) continue;
    sharedDee += propagateDeeMetaToActiveSiblings(store, studentId, shared.meta);
  }
  // Ενεργές χωρίς PDF: δοκίμασε R2 φάκελο οποιασδήποτε αδελφής εγγραφής
  const missingAfterShare = (store.state.enrollments || []).filter(
    (e) => isActiveEnrollment(e, store.state) && !getSchoolDoc(e, "dee")?.path,
  );
  const triedStudents = new Set();
  for (const enr of missingAfterShare) {
    if (!enr.studentId || triedStudents.has(enr.studentId)) continue;
    // Μπορεί ήδη να μοιράστηκε από προηγούμενο sibling στο ίδιο loop
    if (findSharedDeeMeta(store.state, enr.studentId)) {
      sharedDee += propagateDeeMetaToActiveSiblings(
        store,
        enr.studentId,
        findSharedDeeMeta(store.state, enr.studentId).meta,
      );
      triedStudents.add(enr.studentId);
      continue;
    }
    triedStudents.add(enr.studentId);
    const siblings = listActiveEnrollmentsForStudent(store.state, enr.studentId);
    let found = null;
    for (const sib of siblings) {
      try {
        const meta = await findLatestSchoolDoc("dee", sib.id);
        if (meta?.path) {
          found = meta;
          break;
        }
      } catch (err) {
        console.warn(`[full] recover sibling ΔΕΕ ${sib.id}: ${err?.message || err}`);
      }
    }
    if (found) {
      sharedDee += propagateDeeMetaToActiveSiblings(store, enr.studentId, found);
      recoveredDee += 1;
    }
  }

  console.log(`[full] recover R2: ΔΕΕ ${recoveredDee} · μνημόνιο ${recoveredMn} · share αδελφών ${sharedDee}`);
  return { recoveredDee, recoveredMn, sharedDee };
}

/**
 * Καθαρίζει orphan schoolDocs ΜΟΝΟ με επιβεβαιωμένο 404 στο R2.
 * Πριν το clear δοκιμάζει findLatest (λάθος UUID path → επανασύνδεση).
 * Σε σφάλμα auth/δικτύου → ΔΕΝ σβήνει τίποτα (αλλιώς χάνονται όλα τα PDF).
 */
async function healOrphanSchoolDocs(store) {
  const today = todayLocal();
  const state = store.state;
  const clearMn = [];
  const clearDee = [];
  const rematchMn = [];
  const rematchDee = [];

  try {
    // Μόνο επιβεβαιωμένο 404 (Head) ⇒ orphan. Σφάλμα δικτύου/Get ⇒ ΜΗΝ σβήνεις path.
    async function isConfirmedMissing(path) {
      try {
        return !(await schoolDocExists(path));
      } catch (err) {
        console.warn(`[full] heal exists check skip: ${err?.message || err}`);
        return false;
      }
    }

    for (const exam of state.exams || []) {
      const path = getSchoolDoc(exam, "mnemonic")?.path;
      if (!path) continue;
      if (!(await isConfirmedMissing(path))) continue;
      const meta = await findLatestSchoolDoc("mnemonic", exam.id);
      if (meta?.path && !(await isConfirmedMissing(meta.path))) rematchMn.push({ id: exam.id, meta });
      else clearMn.push(exam.id); // orphan path → καθάρισε ώστε να ξαναμπεί στην ουρά λήψης
    }
    for (const enr of state.enrollments || []) {
      const path = getSchoolDoc(enr, "dee")?.path;
      if (!path) continue;
      // Ανενεργή/ληγμένη: μην επανασυνδέεις — το purge θα σβήσει το PDF
      if (!isActiveEnrollment(enr, state)) {
        clearDee.push(enr.id);
        continue;
      }
      if (!(await isConfirmedMissing(path))) continue;
      // Πρώτα αδελφή ενεργή κατηγορία με έγκυρο path (ίδιο ψηφιακό ΔΕΕ)
      const sibling = findSharedDeeMeta(state, enr.studentId);
      if (sibling?.meta?.path && sibling.fromId !== enr.id) {
        const sibOk = await schoolDocExists(sibling.meta.path).catch(() => false);
        if (sibOk) {
          rematchDee.push({ id: enr.id, meta: sibling.meta });
          continue;
        }
      }
      let meta = await findLatestSchoolDoc("dee", enr.id);
      if (!meta?.path) {
        for (const sib of listActiveEnrollmentsForStudent(state, enr.studentId)) {
          if (sib.id === enr.id) continue;
          meta = await findLatestSchoolDoc("dee", sib.id);
          if (meta?.path) break;
        }
      }
      if (meta?.path) rematchDee.push({ id: enr.id, meta });
      else clearDee.push(enr.id);
    }
  } catch (err) {
    console.warn(
      `[full] heal orphans ΑΚΥΡΩΘΗΚΕ (χωρίς διαγραφές): ${err?.message || err}`,
    );
    return {
      clearedMn: 0,
      clearedDee: 0,
      rematchedMn: 0,
      rematchedDee: 0,
      aborted: true,
      error: String(err?.message || err),
    };
  }

  if (!clearMn.length && !clearDee.length && !rematchMn.length && !rematchDee.length) {
    return { clearedMn: 0, clearedDee: 0, rematchedMn: 0, rematchedDee: 0 };
  }

  store.update((s) => {
    for (const { id, meta } of rematchMn) {
      const i = (s.exams || []).findIndex((e) => e.id === id);
      if (i >= 0) s.exams[i] = withSchoolDoc(s.exams[i], "mnemonic", meta);
    }
    for (const { id, meta } of rematchDee) {
      const i = (s.enrollments || []).findIndex((e) => e.id === id);
      if (i >= 0) s.enrollments[i] = withSchoolDoc(s.enrollments[i], "dee", meta);
    }
    for (const id of clearMn) {
      const i = (s.exams || []).findIndex((e) => e.id === id);
      if (i >= 0) s.exams[i] = withSchoolDoc(s.exams[i], "mnemonic", null);
    }
    for (const id of clearDee) {
      const i = (s.enrollments || []).findIndex((e) => e.id === id);
      if (i >= 0) s.enrollments[i] = withSchoolDoc(s.enrollments[i], "dee", null);
    }
  });

  // Μετά rematch: μοίρασε το ίδιο ΔΕΕ σε όλες τις ενεργές κατηγορίες του μαθητή
  let sharedAfterHeal = 0;
  const rematchStudentIds = new Set();
  for (const { id } of rematchDee) {
    const enr = (store.state.enrollments || []).find((e) => e.id === id);
    if (enr?.studentId) rematchStudentIds.add(enr.studentId);
  }
  for (const studentId of rematchStudentIds) {
    const shared = findSharedDeeMeta(store.state, studentId);
    if (shared?.meta) {
      sharedAfterHeal += propagateDeeMetaToActiveSiblings(store, studentId, shared.meta);
    }
  }

  console.log(
    `[full] heal orphans: μνημόνιο clear ${clearMn.length}/rematch ${rematchMn.length}`
      + ` · ΔΕΕ clear ${clearDee.length}/rematch ${rematchDee.length}`
      + (sharedAfterHeal ? ` · share αδελφών ${sharedAfterHeal}` : ""),
  );
  return {
    clearedMn: clearMn.length,
    clearedDee: clearDee.length,
    rematchedMn: rematchMn.length,
    rematchedDee: rematchDee.length,
    sharedDee: sharedAfterHeal,
  };
}

/**
 * Εξάγει φωτογραφία από PDF ΔΕΕ και την αποθηκεύει στο R2 αν λείπει από τον μαθητή.
 * @param {Buffer|string} pdfSource — Buffer ή base64 του PDF
 */
function normalizePdfBinarySource(pdfSource) {
  if (pdfSource == null) return null;
  if (Buffer.isBuffer(pdfSource)) return pdfSource;
  if (pdfSource instanceof Uint8Array) return Buffer.from(pdfSource);
  if (pdfSource instanceof ArrayBuffer) return Buffer.from(new Uint8Array(pdfSource));
  if (ArrayBuffer.isView(pdfSource)) return Buffer.from(pdfSource.buffer, pdfSource.byteOffset, pdfSource.byteLength);
  if (typeof pdfSource === "string") {
    const cleaned = String(pdfSource).replace(/^data:[^;]+;base64,/, "");
    if (!cleaned) return null;
    return Buffer.from(cleaned, "base64");
  }
  return null;
}

async function ensureStudentPhotoFromDeePdf(store, studentId, pdfSource) {
  if (!studentId || pdfSource == null) return { ok: false, reason: "missing" };
  let hasPhoto = false;
  store.update((s) => {
    const st = (s.students || []).find((x) => x.id === studentId);
    hasPhoto = studentHasStoredPhoto(st);
  });
  if (hasPhoto) return { ok: false, reason: "exists" };

  const buf = normalizePdfBinarySource(pdfSource);
  if (!buf || !buf.length) return { ok: false, reason: "bad-source" };
  const photo = extractStudentPhotoFromDeePdf(buf);
  if (!photo?.base64) return { ok: false, reason: "no-photo" };

  const meta = await uploadImageBase64({
    base64: photo.base64,
    kind: "student_photo",
    entityId: studentId,
    contentType: photo.contentType,
    ext: photo.ext,
    fileName: `student-${studentId}.${photo.ext}`,
  });

  let prevPath = "";
  store.update((s) => {
    const i = (s.students || []).findIndex((x) => x.id === studentId);
    if (i < 0) return;
    prevPath = s.students[i].photoPath || getSchoolDoc(s.students[i], "student_photo")?.path || "";
    let st = {
      ...s.students[i],
      photoPath: meta.path,
      photo: "",
    };
    st = withSchoolDoc(st, "student_photo", meta);
    s.students[i] = st;
  });
  if (prevPath && prevPath !== meta.path) {
    deleteSchoolDoc(prevPath).catch(() => {});
  }
  return { ok: true, path: meta.path };
}

/**
 * Για ενεργούς με PDF ΔΕΕ αλλά χωρίς φωτό: κατεβάζει το ΔΕΕ από R2 και ανεβάζει πορτρέτο.
 */
async function backfillPhotosFromStoredDees(store, { max = 80 } = {}) {
  const jobs = [];
  for (const enr of store.state.enrollments || []) {
    if (!isActiveEnrollment(enr, store.state)) continue;
    const deePath = getSchoolDoc(enr, "dee")?.path;
    if (!deePath || !enr.studentId) continue;
    const st = (store.state.students || []).find((x) => x.id === enr.studentId);
    if (studentHasStoredPhoto(st)) continue;
    if (jobs.some((j) => j.studentId === enr.studentId)) continue;
    jobs.push({ studentId: enr.studentId, deePath });
    if (jobs.length >= max) break;
  }

  let ok = 0;
  let fail = 0;
  let skipped = 0;
  for (const job of jobs) {
    try {
      const buf = await downloadSchoolDocBuffer(job.deePath);
      if (!buf?.length) {
        fail += 1;
        continue;
      }
      const res = await ensureStudentPhotoFromDeePdf(store, job.studentId, buf);
      if (res.ok) ok += 1;
      else if (res.reason === "exists" || res.reason === "no-photo") skipped += 1;
      else fail += 1;
    } catch (err) {
      fail += 1;
      console.warn(`[full] photo backfill ${job.studentId}: ${err?.message || err}`);
    }
  }
  console.log(`[full] φωτογραφίες από ΔΕΕ: ok=${ok} skip=${skipped} fail=${fail} (ουρά ${jobs.length})`);
  return { ok, skipped, fail, queued: jobs.length };
}

/**
 * Διαγράφει PDF ΔΕΕ από R2 + metadata για ληγμένες / ολοκληρωμένες (επιτυχία πρακτικής) εγγραφές.
 * Δεν σβήνει το R2 object αν το κρατάει ακόμα ενεργή αδελφή κατηγορία (ίδιο path).
 */
async function purgeInactiveDeeDocuments(store) {
  const state = store.state;
  const doomed = [];
  for (const enr of state.enrollments || []) {
    const path = getSchoolDoc(enr, "dee")?.path;
    if (!path) continue;
    if (isActiveEnrollment(enr, state)) continue;
    doomed.push({ id: enr.id, path });
  }
  if (!doomed.length) return { purged: 0 };

  // Paths που μένουν σε ενεργές εγγραφές μετά το clear metadata
  const doomedIds = new Set(doomed.map((d) => d.id));
  const keepPaths = new Set();
  for (const enr of state.enrollments || []) {
    if (doomedIds.has(enr.id)) continue;
    const p = getSchoolDoc(enr, "dee")?.path;
    if (p) keepPaths.add(p);
  }

  const pathsToDelete = [...new Set(doomed.map((d) => d.path).filter((p) => !keepPaths.has(p)))];
  for (const path of pathsToDelete) {
    try {
      await deleteSchoolDoc(path);
    } catch (err) {
      console.warn(`[full] purge ΔΕΕ R2: ${err?.message || err}`);
    }
  }
  store.update((s) => {
    for (const { id } of doomed) {
      const i = (s.enrollments || []).findIndex((e) => e.id === id);
      if (i >= 0) s.enrollments[i] = withSchoolDoc(s.enrollments[i], "dee", null);
    }
  });
  console.log(
    `[full] purge ανενεργών ΔΕΕ: meta ${doomed.length} · R2 delete ${pathsToDelete.length}`
      + (keepPaths.size ? ` · κρατήθηκαν shared ${[...keepPaths].filter((p) => doomed.some((d) => d.path === p)).length}` : ""),
  );
  return { purged: doomed.length, deletedR2: pathsToDelete.length };
}

const URLS = {
  candidates: "https://drivers-vehicles.services.gov.gr/driving-school/candidates",
  theory: "https://drivers-vehicles.services.gov.gr/driving-school/candidates/theory",
  practice: "https://drivers-vehicles.services.gov.gr/driving-school/candidates/practice",
};

async function scrapeSection(page, kind) {
  if (kind === "candidates") {
    await navigateGov(page, URLS.candidates);
    await sleep(1200);
    await clickGovTab(page, "Υποψήφιοι").catch(() => null);
  } else if (kind === "theory") {
    await navigateGov(page, URLS.theory);
    await sleep(1200);
    await clickGovTab(page, "Θεωρητικές").catch(() => null);
  } else {
    await navigateGov(page, URLS.practice);
    await sleep(1500);
    await clickGovTab(page, "Πρακτικές").catch(() => null);
  }
  await sleep(1800);
  return scrapeAllPages(page, { maxPages: Number(process.env.GOV_MAX_PAGES || 40) });
}

async function notifyHa(payload) {
  if (!config.haWebhookUrl) return;
  try {
    await fetch(config.haWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn("[ha]", err?.message || err);
  }
}

async function attachMnemonics(page, store, targets) {
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  const errors = [];
  const list = (targets || []).filter((t) => t?.exam?.id);
  for (let ti = 0; ti < list.length; ti += 1) {
    const item = list[ti];
    try {
      progressInPhase(32, 40, ti, list.length, `Μνημόνιο ${ti + 1}/${list.length}: ${item.fullName || item.afm || ""}`);
      // Live check: αν το path υπάρχει ακόμα στο R2, μην ξανακατεβάσεις
      let livePath = "";
      store.update((s) => {
        const ex = (s.exams || []).find((e) => e.id === item.exam.id);
        livePath = getSchoolDoc(ex, "mnemonic")?.path || "";
      });
      if (livePath) {
        const exists = await schoolDocExists(livePath).catch(() => false);
        if (exists) {
          skipped += 1;
          continue;
        }
        // Orphan path στο state — καθάρισε πριν το ξανακατέβασμα
        store.update((s) => {
          const i = (s.exams || []).findIndex((e) => e.id === item.exam.id);
          if (i >= 0) s.exams[i] = withSchoolDoc(s.exams[i], "mnemonic", null);
        });
      }

      const dl = await downloadMnemonicPdf(page, item);
      if (!dl?.ok || !dl.base64) {
        failed += 1;
        errors.push(dl?.error || `μνημόνιο ${item.afm || "?"}`);
        console.log(`  ✗ μνημόνιο ${item.fullName || item.afm}: ${dl?.error || "fail"}`);
        continue;
      }
      const meta = await uploadPdfBase64({
        base64: dl.base64,
        kind: "mnemonic",
        entityId: item.exam.id,
        fileName: dl.filename || "mnimonio.pdf",
      });
      let prevPath = "";
      store.update((s) => {
        const i = (s.exams || []).findIndex((e) => e.id === item.exam.id);
        if (i < 0) return;
        prevPath = getSchoolDoc(s.exams[i], "mnemonic")?.path || "";
        s.exams[i] = withSchoolDoc(s.exams[i], "mnemonic", meta);
      });
      if (prevPath && prevPath !== meta.path) {
        deleteSchoolDoc(prevPath).catch(() => {});
      }
      ok += 1;
      console.log(`  ✓ μνημόνιο ${item.fullName || item.afm}`);
    } catch (err) {
      failed += 1;
      errors.push(err?.message || String(err));
    }
  }
  return { ok, failed, skipped, errors };
}

/**
 * Ενεργή εγγραφή (ίδια λογική με CRM): όχι επιτυχία πρακτικής, όχι ληγμένο ΔΕΕ.
 * PDF ΔΕΕ κρατάμε ΜΟΝΟ για αυτές — ληγμένα / ολοκληρωμένα διαγράφονται.
 */
function enrollmentHasPracticalPass(state, enrollmentId) {
  if (!enrollmentId) return false;
  return (state?.exams || []).some(
    (ex) => ex.enrollmentId === enrollmentId && isExamPassResult(ex.result),
  );
}

function isActiveEnrollment(e, state = null, dateToCheck = todayLocal()) {
  if (!e) return false;
  if (e.category === "B121") return e.inactive !== true;
  const st = String(e?.status || "").toLowerCase();
  if (st && /^(inactive|completed|cancelled|closed)$/i.test(st)) return false;
  if (state) {
    if (enrollmentHasPracticalPass(state, e.id)) return false;
    if (!e.dee) return false;
    const expiry = e.dee?.expiry ? String(e.dee.expiry).slice(0, 10) : "";
    if (expiry && dateToCheck > expiry) return false;
    return true;
  }
  // Fallback χωρίς state (π.χ. ενδιάμεσα patches): μόνο flag/status
  if (e.inactive === true) return false;
  return true;
}

/** Ενεργές εγγραφές ίδιου μαθητή (π.χ. A1+B — ένα ψηφιακό ΔΕΕ και για τις δύο). */
function listActiveEnrollmentsForStudent(state, studentId) {
  if (!studentId) return [];
  return (state?.enrollments || []).filter(
    (e) => e.studentId === studentId && isActiveEnrollment(e, state),
  );
}

/** Meta ΔΕΕ από οποιαδήποτε ενεργή αδελφή εγγραφή που έχει ήδη path. */
function findSharedDeeMeta(state, studentId) {
  for (const e of listActiveEnrollmentsForStudent(state, studentId)) {
    const meta = getSchoolDoc(e, "dee");
    if (meta?.path) return { meta, fromId: e.id };
  }
  return null;
}

/**
 * Το ψηφιακό ΔΕΕ είναι ένα ανά μαθητή· το ίδιο path/meta πάει σε όλες τις ενεργές κατηγορίες.
 * Επιστρέφει πόσες εγγραφές ενημερώθηκαν (συμπ. ήδη ίδιου path = 0).
 */
function propagateDeeMetaToActiveSiblings(store, studentId, meta) {
  if (!studentId || !meta?.path) return 0;
  let n = 0;
  store.update((s) => {
    for (let i = 0; i < (s.enrollments || []).length; i += 1) {
      const e = s.enrollments[i];
      if (e.studentId !== studentId) continue;
      if (!isActiveEnrollment(e, s)) continue;
      const cur = getSchoolDoc(e, "dee")?.path || "";
      if (cur === meta.path) continue;
      s.enrollments[i] = withSchoolDoc(e, "dee", meta);
      n += 1;
    }
  });
  return n;
}

/** Διαγραφή R2 μόνο αν κανένα enrollment δεν κρατάει ακόμα το path. */
function safeDeleteDeePath(store, path) {
  if (!path) return;
  let stillUsed = false;
  store.update((s) => {
    stillUsed = (s.enrollments || []).some((e) => getSchoolDoc(e, "dee")?.path === path);
  });
  if (!stillUsed) deleteSchoolDoc(path).catch(() => {});
}

/** Ενεργές εγγραφές CRM χωρίς PDF ΔΕΕ. */
function collectMissingDeeAfms(state) {
  const out = new Set();
  for (const enr of state?.enrollments || []) {
    if (!isActiveEnrollment(enr, state)) continue;
    if (getSchoolDoc(enr, "dee")?.path) continue;
    const st = (state.students || []).find((s) => s.id === enr.studentId);
    const afm = digits(st?.afm);
    if (afm) out.add(afm);
  }
  return out;
}

/** Ενεργή εγγραφή με ΔΕΕ αλλά χωρίς ημ./ώρα δημιουργίας από το PDF. */
function deeMissingCreatedAt(enr) {
  if (!enr?.dee) return false;
  if (!(enr.dee.number || enr.dee.issueDate || enr.dee.expiry || getSchoolDoc(enr, "dee")?.path)) return false;
  const created = String(enr.dee.createdAt || "").trim();
  if (!created) return true;
  // Έχει ημερομηνία αλλά όχι ώρα (π.χ. μόνο YYYY-MM-DD) → heal
  if (!/T\d{2}:\d{2}/.test(created) || /T00:00/.test(created)) return true;
  return false;
}

function collectAfmsNeedingDeeCreatedAtHeal(state) {
  const out = new Set();
  for (const enr of state?.enrollments || []) {
    if (!isActiveEnrollment(enr, state)) continue;
    if (!deeMissingCreatedAt(enr)) continue;
    const st = (state.students || []).find((s) => s.id === enr.studentId);
    const afm = digits(st?.afm);
    if (afm) out.add(afm);
  }
  return out;
}

/**
 * Ενεργός στο Gov αλλά χωρίς ενεργή εγγραφή CRM (π.χ. μετά από διαγραφή πελάτη
 * ή δημιουργία χωρίς κατηγορία) → πρέπει να κατέβει ΔΕΕ για να ξαναχτιστεί.
 */
function collectAfmsMissingActiveEnrollment(state, scrapedActiveRows) {
  const out = new Set();
  for (const row of scrapedActiveRows || []) {
    if (!isActiveCandidateRow(row)) continue;
    const afm = digits(row.afm);
    if (!afm) continue;
    const st = findStudent(state?.students, afm, row.fullName);
    if (!st) {
      out.add(afm);
      continue;
    }
    const cat = catCode(row.category) || catCode((row.cells || []).join(" "));
    const mine = (state?.enrollments || []).filter(
      (e) => e.studentId === st.id && isActiveEnrollment(e, state),
    );
    if (!mine.length) {
      out.add(afm);
      continue;
    }
    if (cat && !mine.some((e) => String(e.category || "").toUpperCase() === cat)) {
      out.add(afm);
    }
  }
  return out;
}

/**
 * Χρειάζεται ακόμα άνοιγμα καρτέλας Gov για στοιχεία;
 * Όχι αν η εγγραφή έχει ήδη ημερομηνίες/αριθμό ΔΕΕ ή έχει συγχρονιστεί προφίλ.
 */
function crmNeedsGovProfile(state, afm, fullName, cat) {
  const st = findStudent(state?.students, afm, fullName);
  if (!st) return true;
  const list = (state?.enrollments || []).filter((e) => e.studentId === st.id && isActiveEnrollment(e, state));
  let enr = null;
  if (cat) {
    const want = String(cat || "").toUpperCase();
    enr = list.find((e) => String(e.category || "").toUpperCase() === want) || null;
  }
  if (!enr) enr = list[0] || null;
  if (!enr) return true;
  if (enr.dee?.issueDate || enr.dee?.expiry || enr.dee?.number) return false;
  if (enr.govProfileSyncedAt) return false;
  if (st.amka && (st.idNumber || st.dob)) return false;
  return true;
}

/** Αλλαγή ΔΕΕ στο Gov (κατηγορία / «αλλαγή δελτίου») → πρέπει νέο PDF, παλιό κρατιέται ως αποδεικτικό. */
function govRowSignalsDeeChange(row) {
  const blob = [
    row?.status,
    row?.rowText,
    ...(Array.isArray(row?.buttons) ? row.buttons : []),
    ...(Array.isArray(row?.cells) ? row.cells : []),
  ].filter(Boolean).join(" ");
  const f = String(blob || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return /αλλαγ/.test(f) && /δελτι/.test(f);
}

function crmNeedsDeeRefreshForGovRow(state, row) {
  const afm = digits(row?.afm);
  if (!afm || !state) return false;
  if (govRowSignalsDeeChange(row)) return true;
  const st = (state.students || []).find((x) => digits(x.afm) === afm);
  if (!st) return false;
  const govCat = catCode(row?.category) || catCode((row?.cells || []).join(" "));
  const mine = (state.enrollments || []).filter(
    (e) => e.studentId === st.id && isActiveEnrollment(e, state),
  );
  if (!mine.length) return false;
  if (govCat) {
    const sameCat = mine.find((e) => catCode(e.category) === govCat);
    if (!sameCat) {
      // Gov δείχνει κατηγορία που δεν υπάρχει ενεργή στο CRM (π.χ. ΑΜ→Α1)
      const hasPdf = mine.some((e) => getSchoolDoc(e, "dee")?.path);
      if (hasPdf) return true;
    } else {
      // Ίδια κατηγορία αλλά νεότερη ημ. έκδοσης/δημιουργίας στο Gov από το CRM
      const govIssued = String(
        (row?.deeIssued ?? row?.deeIssue ?? ""),
      ).trim();
      const crmIssue = String(sameCat.dee?.issueDate || "").slice(0, 10);
      const crmCreated = String(sameCat.dee?.createdAt || "").slice(0, 10);
      const govIso = govIssued.match(/(\d{1,2})[./\-](\d{1,2})[./\-](\d{2,4})/);
      if (govIso) {
        let y = Number(govIso[3]);
        if (y < 100) y += 2000;
        const iso = `${y}-${String(Number(govIso[2])).padStart(2, "0")}-${String(Number(govIso[1])).padStart(2, "0")}`;
        if (iso && ((crmIssue && iso > crmIssue) || (crmCreated && iso > crmCreated))) return true;
      }
    }
  }
  return false;
}

/**
 * Ουρά enrich μόνο για ενεργούς που λείπουν ακόμα:
 * - needDee: λείπει PDF ΔΕΕ / λείπει createdAt / λείπει εγγραφή μετά από διαγραφή / αλλαγή ΔΕΕ
 * - needProfile: κενές ημ. στο Gov ΚΑΙ λείπουν ακόμα στο CRM
 */
function buildEnrichQueue(store, scrapedActiveRows) {
  const missingDeeAfms = collectMissingDeeAfms(store.state);
  const healCreatedAtAfms = collectAfmsNeedingDeeCreatedAtHeal(store.state);
  const missingEnrollmentAfms = collectAfmsMissingActiveEnrollment(store.state, scrapedActiveRows);
  const byAfm = new Map();
  const s0 = store.state;

  const ensure = (row) => {
    const afm = digits(row?.afm);
    const key = afm || `n:${String(row?.fullName || "").trim().toLowerCase()}`;
    if (!key) return null;
    if (!byAfm.has(key)) {
      byAfm.set(key, {
        afm,
        fullName: String(row?.fullName || "").trim(),
        category: String(row?.category || "").trim(),
        needDee: false,
        needProfile: false,
        forceDeeRefresh: false,
      });
    }
    const item = byAfm.get(key);
    if (row?.fullName && !item.fullName) item.fullName = String(row.fullName).trim();
    if (row?.category && !item.category) item.category = String(row.category).trim();
    return item;
  };

  for (const row of scrapedActiveRows || []) {
    if (!isActiveCandidateRow(row)) continue;
    const item = ensure(row);
    if (!item) continue;
    const afm = digits(row.afm);
    if (
      afm
      && (missingDeeAfms.has(afm) || healCreatedAtAfms.has(afm) || missingEnrollmentAfms.has(afm))
    ) {
      item.needDee = true;
    }
    if (crmNeedsDeeRefreshForGovRow(s0, row)) {
      item.needDee = true;
      item.forceDeeRefresh = true;
    }
    if (
      govRowMissingDeeDates(row)
      && crmNeedsGovProfile(s0, afm, item.fullName, item.category)
    ) {
      item.needProfile = true;
    }
    // Νέοι μαθητές ή μαθητές χωρίς τηλέφωνο/email στο CRM → άνοιγμα καρτέλας Gov για στοιχεία επικοινωνίας
    {
      const st = findStudent(s0.students, afm, item.fullName);
      const missingContact = !st || (!String(st.mobile || "").trim() && !String(st.phone || "").trim()) || !String(st.email || "").trim();
      const enr = st ? pickActiveEnrollment(s0, st.id, item.category) : null;
      if (missingContact && (item.needDee || !enr?.govProfileSyncedAt)) {
        item.needProfile = true;
      }
    }
    // Χωρίς πελάτη/εγγραφή στο CRM → άνοιγμα καρτέλας + ΔΕΕ ακόμα κι αν οι ημ. φαίνονται στο Gov
    if (afm && missingEnrollmentAfms.has(afm)) {
      item.needDee = true;
      item.needProfile = true;
    }
  }

  // CRM ενεργές χωρίς PDF / χωρίς createdAt που δεν εμφανίστηκαν στο scrape
  for (const afm of new Set([...missingDeeAfms, ...healCreatedAtAfms])) {
    const item = ensure({
      afm,
      fullName: "",
      category: "",
    });
    if (!item) continue;
    if (!item.fullName) {
      const st = (s0.students || []).find((x) => digits(x.afm) === afm);
      item.fullName = String(st?.name || `${st?.lastName || ""} ${st?.firstName || ""}`).trim();
      const enr = (s0.enrollments || []).find(
        (e) => e.studentId === st?.id && isActiveEnrollment(e, s0) && (
          !getSchoolDoc(e, "dee")?.path || deeMissingCreatedAt(e)
        ),
      );
      item.category = String(enr?.category || item.category || "").trim();
    }
    item.needDee = true;
  }

  const queue = [...byAfm.values()].filter((x) => x.needDee || x.needProfile);
  queue.sort((a, b) => Number(b.needDee) - Number(a.needDee) || Number(b.needProfile) - Number(a.needProfile));
  return {
    queue,
    missingDeeAfms,
    healCreatedAtAfms,
    missingEnrollmentAfms,
    needDee: queue.filter((x) => x.needDee).length,
    needProfile: queue.filter((x) => x.needProfile).length,
  };
}

function pickActiveEnrollment(s, studentId, cat) {
  const list = (s.enrollments || []).filter((e) => e.studentId === studentId && isActiveEnrollment(e, s));
  if (!list.length) return null;
  if (cat) {
    const hit = list.find((e) => String(e.category || "").toUpperCase() === cat.toUpperCase());
    if (hit) return hit;
  }
  return list.find((e) => !getSchoolDoc(e, "dee")?.path) || list[0];
}

async function enrichCandidates(page, store, rows) {
  let profiles = 0;
  let dees = 0;
  let failed = 0;
  let skipped = 0;
  const errors = [];
  const { queue, missingDeeAfms, needDee, needProfile } = buildEnrichQueue(store, rows);
  const maxDee = Math.max(8, Number(process.env.GOV_MAX_DEE_PER_SYNC || 80));
  let deeAttempts = 0;
  console.log(
    `[full] enrich ουρά: ${queue.length} (ΔΕΕ PDF: ${needDee}, στοιχεία χωρίς ημ.: ${needProfile}, max ΔΕΕ/run: ${maxDee})`,
  );
  reportProgress(72, `Εμπλουτισμός: ${queue.length} στόχοι (ΔΕΕ ${needDee} · στοιχεία ${needProfile})`);

  for (let qi = 0; qi < queue.length; qi += 1) {
    const row = queue[qi];
    const afm = digits(row.afm);
    const fullName = String(row.fullName || "").trim();
    const cat = String(row.category || "").trim();
    try {
      progressInPhase(
        72,
        96,
        qi,
        queue.length,
        `Εμπλουτισμός ${qi + 1}/${queue.length}: ${fullName || afm}`,
      );
      // 1) Κενές ημ. έκδοσης/λήξης στο Gov → στοιχεία καρτέλας σε μαθητή + εγγραφή
      if (row.needProfile) {
        console.log(`  … στοιχεία ${qi + 1}/${queue.length} ${fullName || afm}`);
        const scraped = await scrapeCandidateProfile(page, {
          afm,
          fullName,
          fullNameLatin: fullName,
          stayOnProfile: !!row.needDee,
          allowExtension: true,
        });
        if (!scraped?.ok) {
          failed += 1;
          errors.push(scraped?.error || fullName || afm);
        } else {
          const patch = profileToStudentPatch(scraped.profile?.pairs);
          store.update((s) => {
            const st = findStudent(s.students, afm || patch.afm, fullName);
            if (!st) return;
            const i = s.students.findIndex((x) => x.id === st.id);
            if (i < 0) return;
            const cur = s.students[i];
            const next = { ...cur };
            for (const [k, v] of Object.entries(patch)) {
              if (v && !String(next[k] || "").trim()) next[k] = v;
            }
            next.name = `${next.lastName || ""} ${next.firstName || ""}`.trim() || next.name;
            s.students[i] = next;

            const enr = pickActiveEnrollment(s, st.id, cat);
            if (enr) {
              const ei = s.enrollments.findIndex((e) => e.id === enr.id);
              if (ei >= 0) {
                s.enrollments[ei] = {
                  ...s.enrollments[ei],
                  govProfileSyncedAt: new Date().toISOString(),
                  source: s.enrollments[ei].source || "gov-worker",
                };
              }
            }
          });
          profiles += 1;
          console.log(`  ✓ στοιχεία ${fullName || afm} (${Object.keys(patch).join(",") || "κενό"})`);
        }
      }

      // 2) Ενεργή εγγραφή χωρίς PDF ΔΕΕ → κατέβασμα + ανέβασμα
      //    Ένα ψηφιακό ΔΕΕ ανά μαθητή → ίδιο meta σε όλες τις ενεργές κατηγορίες (A1+B κλπ.)
      if (row.needDee) {
        if (deeAttempts >= maxDee) {
          skipped += 1;
          continue;
        }
        deeAttempts += 1;
        console.log(`  … ΔΕΕ ${deeAttempts}/${maxDee} (${qi + 1}/${queue.length}) ${fullName || afm}`);

        let studentId = null;
        let enrollmentId = null;
        let existingDeePath = "";
        let sharedMeta = null;
        store.update((s) => {
          const st = findStudent(s.students, afm, fullName);
          studentId = st?.id;
          if (!st) return;
          const enr = pickActiveEnrollment(s, studentId, cat);
          enrollmentId = enr?.id || null;
          existingDeePath = getSchoolDoc(enr, "dee")?.path || "";
          const shared = findSharedDeeMeta(s, studentId);
          if (shared?.meta) {
            sharedMeta = shared.meta;
            if (!existingDeePath) existingDeePath = shared.meta.path;
          }
        });
        // Αν λείπει ο μαθητής στο CRM (π.χ. διαγραφή), κατεβάζουμε το PDF και η
        // importSignedDeeFromBase64 τον ξαναδημιουργεί από το κείμενο του ΔΕΕ.
        if (!studentId) {
          console.log(`  · ΔΕΕ χωρίς CRM μαθητή — επαναφορά από PDF ${fullName || afm}`);
        }

        const finishWithMeta = async (meta, label) => {
          const sharedN = propagateDeeMetaToActiveSiblings(store, studentId, meta);
          if (afm) missingDeeAfms.delete(afm);
          try {
            const buf = await downloadSchoolDocBuffer(meta.path);
            if (buf?.length) {
              // Heal: άδεια + υφιστάμενες κατηγορίες από ήδη αποθηκευμένο ΔΕΕ
              try {
                const healed = await importSignedDeeFromBase64(store, {
                  base64: Buffer.from(buf).toString("base64"),
                  fileName: "dee-heal.pdf",
                  afmHint: afm,
                  categoryHint: cat,
                  skipUpload: true,
                  ensureStudentPhoto: ensureStudentPhotoFromDeePdf,
                });
                if (healed?.ok && (healed.licenseNumber || (healed.existingCategories || []).length)) {
                  const cats = (healed.existingCategories || []).map((c) => c.category).join(",");
                  console.log(
                    `  · ΔΕΕ heal άδεια/κατηγ. ${fullName || afm}`
                      + (healed.licenseNumber ? ` · ${healed.licenseNumber}` : "")
                      + (cats ? ` (${cats})` : ""),
                  );
                }
              } catch (healErr) {
                console.warn(`[full] heal ΔΕΕ ${fullName || afm}: ${healErr?.message || healErr}`);
                await ensureStudentPhotoFromDeePdf(store, studentId, buf);
              }
            }
          } catch (photoErr) {
            console.warn(`[full] φωτό ${label} ΔΕΕ ${fullName || afm}: ${photoErr?.message || photoErr}`);
          }
          if (sharedN > 0) console.log(`  ✓ ΔΕΕ share → ${sharedN} αδελφές (${fullName || afm})`);
        };

        if ((existingDeePath || sharedMeta?.path) && !row.forceDeeRefresh) {
          const pathToCheck = existingDeePath || sharedMeta.path;
          const exists = await schoolDocExists(pathToCheck).catch(() => false);
          if (exists) {
            let readable = false;
            try {
              const buf = await downloadSchoolDocBuffer(pathToCheck);
              readable = !!(buf && buf.length > 500);
            } catch { readable = false; }
            if (readable) {
              const meta = sharedMeta?.path === pathToCheck
                ? sharedMeta
                : { ...(sharedMeta || {}), path: pathToCheck };
              let fullMeta = meta;
              store.update((s) => {
                const hit = findSharedDeeMeta(s, studentId);
                if (hit?.meta) fullMeta = hit.meta;
              });
              await finishWithMeta(fullMeta, "υπάρχοντος");
              skipped += 1;
              console.log(`  · ΔΕΕ ήδη στο R2 ${fullName || afm}`);
              continue;
            }
            console.warn(`  · ΔΕΕ path άκυρο στο R2 — ξανακατέβασμα ${fullName || afm}`);
            store.update((s) => {
              for (let i = 0; i < (s.enrollments || []).length; i += 1) {
                const e = s.enrollments[i];
                if (e.studentId !== studentId) continue;
                if (getSchoolDoc(e, "dee")?.path === pathToCheck) {
                  s.enrollments[i] = withSchoolDoc(e, "dee", null);
                }
              }
            });
          }
          // Λάθος UUID — rematch από R2 (ίδια ή αδελφή εγγραφή)
          try {
            let recovered = null;
            const tryIds = [
              enrollmentId,
              ...listActiveEnrollmentsForStudent(store.state, studentId).map((e) => e.id),
            ].filter(Boolean);
            const seen = new Set();
            for (const id of tryIds) {
              if (seen.has(id)) continue;
              seen.add(id);
              recovered = await findLatestSchoolDoc("dee", id);
              if (recovered?.path) break;
            }
            if (recovered?.path) {
              await finishWithMeta(recovered, "rematch");
              continue;
            }
          } catch (err) {
            console.warn(`[full] rematch ΔΕΕ ${enrollmentId}: ${err?.message || err}`);
          }
        }

        if (row.forceDeeRefresh) {
          console.log(`  · αλλαγή ΔΕΕ — νέο PDF, παλιό κρατιέται ως αποδεικτικό ${fullName || afm}`);
        }
        // Ίδια λογική με «Εισαγωγή από ΔΕΕ» νέου τύπου: parse PDF → κατηγορίες → PDF σε όλες
        const dl = await downloadSignedDeePdf(page, { afm, fullName });
        if (!dl?.ok || !dl.base64) {
          failed += 1;
          errors.push(dl?.error || `ΔΕΕ ${fullName || afm}`);
          console.log(`  ✗ ΔΕΕ ${fullName || afm}: ${dl?.error || "fail"}`);
          continue;
        }
        const imported = await importSignedDeeFromBase64(store, {
          base64: dl.base64,
          fileName: dl.filename || "dee.pdf",
          afmHint: afm,
          categoryHint: cat,
          ensureStudentPhoto: ensureStudentPhotoFromDeePdf,
        });
        if (!imported.ok) {
          failed += 1;
          errors.push(imported.error || `ΔΕΕ εισαγωγή ${fullName || afm}`);
          console.log(`  ✗ ΔΕΕ εισαγωγή ${fullName || afm}: ${imported.error || "fail"}`);
          continue;
        }
        dees += 1;
        if (afm) missingDeeAfms.delete(afm);
        console.log(
          `  ✓ ΔΕΕ ${fullName || afm}`
            + ` · εγγραφές ${imported.enrollmentIds?.length || 0}`
            + (imported.created ? ` (+${imported.created} νέες)` : "")
            + (imported.shared ? ` · share ${imported.shared}` : ""),
        );
      }
    } catch (err) {
      failed += 1;
      errors.push(err?.message || String(err));
      console.log(`  ✗ enrich ${fullName || afm}: ${err?.message || err}`);
    }
  }
  return {
    profiles,
    dees,
    failed,
    skipped,
    errors,
    queued: queue.length,
    deeAttempts,
    needDee,
    needProfile,
  };
}

function listRowMappedResult(raw) {
  const blob = [...(raw?.cells || []), raw?.examDateTime, raw?.status, raw?.examResult, raw?.rowText]
    .filter(Boolean)
    .join(" ");
  return mapGovExamResultToApp(raw?.examResult) || mapGovExamResultToApp(blob);
}

function listRowIsoDate(raw) {
  const blob = `${raw?.examDateTime || ""} ${raw?.rowText || ""} ${(raw?.cells || []).join(" ")}`;
  const dt = blob.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
  if (!dt) return "";
  let y = Number(dt[3]);
  if (y < 100) y += 2000;
  return `${y}-${String(Number(dt[2])).padStart(2, "0")}-${String(Number(dt[1])).padStart(2, "0")}`;
}

/**
 * Πρακτικές χωρίς αποτέλεσμα στο DriveManager:
 * 1) γρήγορο match από λίστα Gov  2) καρτέλα μαθητή → ημ. + κατηγορία → καταχώρηση
 * @param {{ minHoursAfterExam?: number, includeHistoricalWaiting?: boolean }} [opts]
 */
async function syncMissingPracticalResults(page, store, listRows = [], opts = {}) {
  const minHours = Number(opts.minHoursAfterExam);
  const hoursGate = Number.isFinite(minHours) && minHours > 0
    ? (ex) => isExamAtLeastHoursPast(ex, minHours)
    : (ex) => isExamPastGracePeriod(ex, Date.now(), config.graceHours);
  const includeHistoricalWaiting = opts.includeHistoricalWaiting !== false;

  const pending = (store.state.exams || []).filter((ex) => {
    if (isExamRecordedResult(ex?.result)) return false;
    return hoursGate(ex);
  });

  let fromList = 0;
  if (listRows?.length && pending.length) {
    store.update((s) => {
      for (const exam of pending) {
        const i = (s.exams || []).findIndex((e) => e.id === exam.id);
        if (i < 0 || isExamRecordedResult(s.exams[i].result)) continue;
        const enr = (s.enrollments || []).find((e) => e.id === s.exams[i].enrollmentId);
        const st = (s.students || []).find((x) => x.id === enr?.studentId);
        const afm = digits(st?.afm);
        const wantDate = String(s.exams[i].date || "").slice(0, 10);
        const wantCat = catCode(s.exams[i].category || enr?.category || "");
        const hit = (listRows || []).find((r) => {
          if (afm && digits(r.afm) !== afm) return false;
          if (listRowIsoDate(r) !== wantDate) return false;
          const mapped = listRowMappedResult(r);
          if (!mapped) return false;
          const rowCat = catCode(r.category || (r.cells || []).join(" "));
          if (wantCat && rowCat && rowCat !== wantCat) return false;
          return true;
        });
        if (!hit) continue;
        const mapped = listRowMappedResult(hit);
        if (!mapped) continue;
        s.exams[i] = {
          ...s.exams[i],
          result: mapped,
          resultSource: "gov-worker-list",
          resultSyncedAt: new Date().toISOString(),
        };
        fromList += 1;
      }
    });
  }

  const stillPending = (store.state.exams || []).filter((ex) => {
    if (isExamRecordedResult(ex?.result)) return false;
    return hoursGate(ex);
  });

  const byStudent = new Map();
  for (const exam of stillPending) {
    const enr = (store.state.enrollments || []).find((e) => e.id === exam.enrollmentId);
    if (!enr?.studentId) continue;
    if (!byStudent.has(enr.studentId)) byStudent.set(enr.studentId, []);
    byStudent.get(enr.studentId).push({ exam, enr });
  }
  // Ιστορικοί απόφοιτοι: «Σε αναμονή» χωρίς επιτυχία στο DM — μόνο σε πλήρες sync
  if (includeHistoricalWaiting) {
    for (const enr of store.state.enrollments || []) {
      if (!enr?.studentId || !enrollmentWaitingForDee(enr)) continue;
      const hasPass = (store.state.exams || []).some(
        (ex) => ex.enrollmentId === enr.id && isExamPassResult(ex.result),
      );
      if (hasPass) continue;
      if (!byStudent.has(enr.studentId)) byStudent.set(enr.studentId, []);
    }
  }

  // Ιστορικοί «Σε αναμονή» (χωρίς εξέταση στο DM) πρώτα — αλλιώς κόβονται από το όριο
  const studentIds = [...byStudent.keys()]
    .sort((a, b) => {
      const aItems = byStudent.get(a) || [];
      const bItems = byStudent.get(b) || [];
      const aHist = aItems.length === 0 ? 0 : 1;
      const bHist = bItems.length === 0 ? 0 : 1;
      if (aHist !== bHist) return aHist - bHist;
      const da = Math.min(
        ...aItems.map((x) => String(x.exam?.date || "9999")),
        "9999",
      );
      const db = Math.min(
        ...bItems.map((x) => String(x.exam?.date || "9999")),
        "9999",
      );
      return String(da).localeCompare(String(db));
    })
    .slice(0, Math.max(config.maxStudents, 80));

  let updated = fromList;
  let checked = 0;
  const errors = [];
  console.log(
    `[full] αποτελέσματα: εκκρεμείς ${pending.length} · από λίστα ${fromList} · καρτέλες ${studentIds.length}`,
  );
  reportProgress(42, `Αποτελέσματα πρακτικών: ${stillPending.length} εκκρεμείς…`);

  for (let si = 0; si < studentIds.length; si += 1) {
    const studentId = studentIds[si];
    const items = byStudent.get(studentId) || [];
    const st = (store.state.students || []).find((x) => x.id === studentId);
    const afm = digits(st?.afm);
    const fullName = String(st?.name || `${st?.lastName || ""} ${st?.firstName || ""}`).trim();
    checked += 1;
    progressInPhase(
      42,
      48,
      si,
      studentIds.length,
      `Αποτέλεσμα ${si + 1}/${studentIds.length}: ${fullName || afm}`,
    );
    try {
      const scraped = await scrapeCandidateProfile(page, { afm, fullName, fullNameLatin: fullName });
      if (!scraped?.ok) {
        errors.push(scraped?.error || fullName || afm);
        console.log(`  ✗ αποτέλεσμα ${fullName || afm}: ${scraped?.error || "fail"}`);
        continue;
      }
      const profileText = scraped.profile?.text || "";
      const pairs = scraped.profile?.pairs || [];
      const govRows = parsePracticalExamResultsFromGovProfile({
        text: profileText,
        pairs,
        practicalExams: scraped.profile?.practicalExams || [],
      });
      const bannerDone =
        isGovCandidateLicenseTrackCompleted(profileText)
        || isGovCandidateLicenseTrackCompleted(pairs.map((p) => `${p.label} ${p.value}`).join("\n"));
      if (!govRows.length && !bannerDone) {
        errors.push(`χωρίς αποτέλεσμα στην καρτέλα: ${fullName || afm}`);
        continue;
      }
      let did = 0;
      store.update((s) => {
        for (const { exam, enr } of items) {
          if (!exam?.id) continue;
          const i = (s.exams || []).findIndex((e) => e.id === exam.id);
          if (i < 0) continue;
          if (isExamRecordedResult(s.exams[i].result)) continue;
          const govResult = pickGovPracticalResultForExam(govRows, s.exams[i], enr);
          if (!govResult) {
            const want = `${String(s.exams[i].date || "").slice(0, 10)} ${s.exams[i].category || enr.category || ""}`;
            const have = govRows.map((r) => `${r.date} ${r.category} ${r.result}`).join("; ");
            errors.push(`χωρίς match ${fullName || afm} θέλω=${want} gov=[${have}]`);
            continue;
          }
          s.exams[i] = {
            ...s.exams[i],
            result: govResult,
            resultSource: "gov-worker",
            resultSyncedAt: new Date().toISOString(),
          };
          did += 1;
        }
        did += applyGovPracticalPassesForStudent(s, studentId, govRows, { forceComplete: bannerDone });
      });
      if (did) {
        updated += did;
        console.log(`  ✓ αποτέλεσμα ${fullName || afm} ×${did}`);
      }
    } catch (err) {
      errors.push(err?.message || String(err));
      console.log(`  ✗ αποτέλεσμα ${fullName || afm}: ${err?.message || err}`);
    }
  }
  return { updated, checked, fromList, pending: pending.length, errors };
}

export function sanitizeExportName(input) {
  return String(input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}._ -]+/gu, " ")
    .replace(/[-/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+/g, " ")
    .trim();
}

function saveExportedPdf(outDir, base64, fallbackName) {
  const stemParts = [fallbackName || "document"].map((part) => sanitizeExportName(part)).filter(Boolean);
  let stem = stemParts.join("_") || "document";
  stem = stem.replace(/[\s._]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  if (!stem) stem = "document";
  let filePath = path.join(outDir, `${stem}.pdf`);
  let counter = 1;
  while (fs.existsSync(filePath)) {
    filePath = path.join(outDir, `${stem}_${counter}.pdf`);
    counter += 1;
  }
  fs.writeFileSync(filePath, Buffer.from(base64, "base64"));
  return filePath;
}

export async function exportAllSignedDeePdfsToFolder(targetDir) {
  const outDir = path.resolve(String(targetDir || process.env.GOV_EXPORT_DEE_DIR || path.join(process.cwd(), "exported-dee")));
  fs.mkdirSync(outDir, { recursive: true });
  progressStart("Εξαγωγή ΔΕΕ…");
  let exported = 0;
  let failed = 0;
  let total = 0;

  try {
    await withBrowser(async ({ page }) => {
      reportProgress(4, "Σύνδεση Taxisnet…");
      const login = await ensureGovLogin(page);
      if (!login.ok) throw new Error(login.error || "login failed");

      const candScraped = await scrapeSection(page, "candidates");
      const rows = (candScraped?.rows || []).filter(isActiveCandidateRow);
      total = rows.length;
      reportProgress(8, `Εντοπίστηκαν ${total} ενεργοί υποψήφιοι…`);

      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const afm = digits(row.afm);
        const fullName = String(row.fullName || "").trim();
        progressInPhase(8, 96, i, rows.length, `ΔΕΕ ${i + 1}/${rows.length}: ${fullName || afm || "υποψήφιος"}`);

        try {
          const dl = await downloadSignedDeePdf(page, { afm, fullName });
          if (!dl?.ok || !dl.base64) {
            failed += 1;
            console.warn(`[export] δελτίο ${fullName || afm || i}: ${dl?.error || "χωρίς PDF"}`);
            continue;
          }

          const filePath = saveExportedPdf(outDir, dl.base64, `${afm || String(i + 1)} ${fullName || "candidate"} dee`);
          exported += 1;
          console.log(`[export] ${filePath}`);
        } catch (err) {
          failed += 1;
          console.warn(`[export] ${fullName || afm || i}: ${err?.message || err}`);
        }
      }
    });

    reportProgress(100, `Έτοιμο: ${exported}/${total} PDF κατέβηκαν · αποτυχίες ${failed}`);
    progressDone(true);
    return { ok: true, exported, failed, total, folder: outDir };
  } catch (err) {
    reportProgress(0, `Σφάλμα εξαγωγής: ${err?.message || err}`);
    progressDone(false);
    throw err;
  }
}

export async function exportAllMnemonicPdfsToFolder(targetDir) {
  const outDir = path.resolve(String(targetDir || process.env.GOV_EXPORT_MNEMONIC_DIR || path.join(process.cwd(), "exported-mnemonics")));
  fs.mkdirSync(outDir, { recursive: true });
  progressStart("Εξαγωγή μνημονίων…");
  let exported = 0;
  let failed = 0;
  let total = 0;

  try {
    await withBrowser(async ({ page }) => {
      reportProgress(4, "Σύνδεση Taxisnet…");
      const login = await ensureGovLogin(page);
      if (!login.ok) throw new Error(login.error || "login failed");

      const practScraped = await scrapeSection(page, "practical");
      const rows = (practScraped?.rows || []).filter(isActiveGovExamRow);
      total = rows.length;
      reportProgress(8, `Εντοπίστηκαν ${total} ενεργές πρακτικές εξετάσεις…`);

      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const afm = digits(row.afm);
        const fullName = String(row.fullName || "").trim();
        const examDate = String(row.examDate || row.date || "").slice(0, 10);
        const category = String(row.category || "").trim();
        progressInPhase(8, 96, i, rows.length, `Μνημόνιο ${i + 1}/${rows.length}: ${fullName || afm || "εξέταση"}`);

        try {
          const dl = await downloadMnemonicPdf(page, { afm, fullName, examDate, category });
          if (!dl?.ok || !dl.base64) {
            failed += 1;
            console.warn(`[export] μνημόνιο ${fullName || afm || i}: ${dl?.error || "χωρίς PDF"}`);
            continue;
          }

          const filePath = saveExportedPdf(outDir, dl.base64, `${afm || String(i + 1)} ${fullName || "exam"} ${category || "mnemonic"}`);
          exported += 1;
          console.log(`[export] ${filePath}`);
        } catch (err) {
          failed += 1;
          console.warn(`[export] μνημόνιο ${fullName || afm || i}: ${err?.message || err}`);
        }
      }
    });

    reportProgress(100, `Έτοιμο: ${exported}/${total} μνημόνια κατέβηκαν · αποτυχίες ${failed}`);
    progressDone(true);
    return { ok: true, exported, failed, total, folder: outDir };
  } catch (err) {
    reportProgress(0, `Σφάλμα εξαγωγής μνημονίων: ${err?.message || err}`);
    progressDone(false);
    throw err;
  }
}

/**
 * Συγχρονισμός Gov → DriveManager.
 * @param {{ mode?: "full"|"fast" }} [opts]
 * - full: όλα (χειροκίνητα)
 * - fast: επιλεκτικό — εξετάσεις ≤7ημ, αποτελέσματα ≥24ώρες χωρίς καταχώρηση,
 *         ΔΕΕ από (τελευταίο ΔΕΕ − 1ημ), χωρίς R2 heal / μνημόνια / ιστορικούς
 */
export async function runFullGovSync(opts = {}) {
  const mode = opts.mode === "fast" ? "fast" : "full";
  const fast = mode === "fast";
  const tag = fast ? "fast" : "full";
  progressStart(fast ? "Γρήγορος sync — σύνδεση…" : "Σύνδεση Taxisnet…");
  const store = await createStateStore();
  const report = {
    mode,
    heal: null,
    practical: null,
    theory: null,
    customers: null,
    mnemonics: null,
    results: null,
    enrich: null,
    flushed: null,
  };

  try {
    await withBrowser(async ({ page }) => {
      reportProgress(3, "Σύνδεση Taxisnet…");
      const login = await ensureGovLogin(page);
      if (!login.ok) throw new Error(login.error || "login failed");
      reportProgress(8, fast ? "Login OK — γρήγορος sync…" : "Login OK — έλεγχος orphan αρχείων…");

      const prevMeta = loadSyncMeta();
      const healEveryHours = Math.max(1, Number(process.env.GOV_HEAL_EVERY_HOURS || 12));
      const doR2Heal = !fast && isStaleIso(prevMeta.lastHealAt, healEveryHours);
      if (doR2Heal) {
        report.recover = await recoverSchoolDocsFromR2(store);
        report.heal = await healOrphanSchoolDocs(store);
        report.purgeInactiveDee = await purgeInactiveDeeDocuments(store);
        report.photosFromDee = await backfillPhotosFromStoredDees(store);
        saveSyncMeta({ lastHealAt: new Date().toISOString() });
      } else {
        console.log(`[${tag}] παράλειψη R2 heal (${fast ? "γρήγορος sync" : `τελευταίο < ${healEveryHours}ω`})`);
        report.heal = { skipped: true, reason: fast ? "fast-mode" : "recent" };
      }

      // 1) Πρακτικές
      reportProgress(12, fast ? `Πρακτικές (τελευταίες ${FAST_EXAM_LOOKBACK_DAYS} ημέρες)…` : "Πρακτικές εξετάσεις (όλες οι σελίδες)…");
      console.log(`[${tag}] 1/3 πρακτικές…`);
      const practScraped = await scrapeSection(page, "practical");
      let practRows = (practScraped?.rows || []).filter(isActiveGovExamRow);
      if (fast) {
        const before = practRows.length;
        practRows = filterExamRowsWithinDays(practRows, FAST_EXAM_LOOKBACK_DAYS);
        console.log(`[${tag}] πρακτικές παράθυρο ${FAST_EXAM_LOOKBACK_DAYS}ημ: ${before} → ${practRows.length}`);
      }
      const practHash = hashGovRows(practRows);
      const practUnchanged = !!prevMeta.practicalHash && prevMeta.practicalHash === practHash;
      console.log(`[${tag}] πρακτικές φίλτρο: ${practScraped?.count || 0} → ${practRows.length} ενεργές (σελ. ${practScraped?.pages || 1})${practUnchanged ? " · χωρίς αλλαγή" : ""}`);
      reportProgress(28, `Πρακτικές: ${practRows.length} ενεργές από ${practScraped?.count || 0}`);
      const pract = applyExams(store.update, store.state, practRows, "practical");
      report.practical = {
        scraped: practScraped?.count || 0,
        pages: practScraped?.pages || 1,
        filtered: practRows.length,
        unchanged: practUnchanged,
        imported: pract.imported,
        skippedExisting: pract.skippedExisting,
        noStudent: pract.noStudent,
        resultsUpdated: pract.resultsUpdated,
      };
      console.log(`[${tag}] πρακτικές`, report.practical);

      // Μνημόνια και στο γρήγορο sync — μόνο στόχοι χωρίς PDF (νέα / εκκρεμή).
      if (pract.mnemonicTargets?.length) {
        reportProgress(32, `Μνημόνια (${pract.mnemonicTargets.length})…`);
        console.log(`[${tag}] μνημόνια (${pract.mnemonicTargets.length})…`);
        report.mnemonics = await attachMnemonics(page, store, pract.mnemonicTargets);
        console.log(`[${tag}] μνημόνια`, report.mnemonics);
      } else if (practUnchanged && !fast) {
        report.mnemonics = { skipped: true, reason: "unchanged+complete" };
      } else {
        report.mnemonics = { skipped: true, reason: "no-targets" };
      }

      // Αποτελέσματα: χωρίς καταχώρηση + ≥24ώρες από την εξέταση
      reportProgress(42, "Αποτελέσματα πρακτικών (≥24ώρες, χωρίς καταχώρηση)…");
      console.log(`[${tag}] αποτελέσματα πρακτικών…`);
      report.results = await syncMissingPracticalResults(page, store, practScraped?.rows || [], {
        minHoursAfterExam: FAST_RESULT_MIN_HOURS,
        includeHistoricalWaiting: !fast,
      });
      console.log(`[${tag}] αποτελέσματα`, report.results);

      // 2) Θεωρητικές — πρώτα scrape/filter· apply μετά τους πελάτες αν λείπουν μαθητές
      reportProgress(48, fast
        ? `Θεωρητικές (−${FAST_EXAM_LOOKBACK_DAYS} / +${FAST_EXAM_AHEAD_DAYS} ημέρες)…`
        : "Θεωρητικές εξετάσεις (όλες οι σελίδες)…");
      console.log(`[${tag}] 2/3 θεωρητικές…`);
      const theoryScraped = await scrapeSection(page, "theory");
      let theoryRows = (theoryScraped?.rows || []).filter(isActiveGovExamRow);
      if (fast) {
        const before = theoryRows.length;
        theoryRows = filterExamRowsWithinDays(theoryRows, FAST_EXAM_LOOKBACK_DAYS);
        console.log(`[${tag}] θεωρητικές παράθυρο −${FAST_EXAM_LOOKBACK_DAYS}/+${FAST_EXAM_AHEAD_DAYS}ημ: ${before} → ${theoryRows.length}`);
      }
      const theoryHash = hashGovRows(theoryRows);
      console.log(`[${tag}] θεωρητικές φίλτρο: ${theoryScraped?.count || 0} → ${theoryRows.length} ενεργές (σελ. ${theoryScraped?.pages || 1})`);
      reportProgress(58, `Θεωρητικές: ${theoryRows.length} ενεργές από ${theoryScraped?.count || 0}`);
      let theory = applyExams(store.update, store.state, theoryRows, "theory");
      report.theory = {
        scraped: theoryScraped?.count || 0,
        pages: theoryScraped?.pages || 1,
        filtered: theoryRows.length,
        unchanged: !!prevMeta.theoryHash && prevMeta.theoryHash === theoryHash,
        imported: theory.imported,
        skippedExisting: theory.skippedExisting,
        noStudent: theory.noStudent,
      };
      console.log(`[${tag}] θεωρητικές`, report.theory);

      // 3) Πελάτες / ΔΕΕ
      reportProgress(62, fast ? "Πελάτες / νέα ΔΕΕ (παράθυρο έκδοσης)…" : "Πελάτες / υποψήφιοι (όλες οι σελίδες)…");
      console.log(`[${tag}] 3/3 πελάτες…`);
      const candScraped = await scrapeSection(page, "candidates");
      const candAll = candScraped?.rows || [];
      let candActive = filterActiveCandidates(candAll);
      const deeCutoff = fast ? deeIssuedCutoffIso(store.state) : "";
      if (fast) {
        const before = candActive.length;
        const missingDeeBefore = collectMissingDeeAfms(store.state);
        candActive = filterCandidateRowsByDeeCutoff(candActive, deeCutoff, missingDeeBefore);
        console.log(
          `[${tag}] πελάτες ΔΕΕ ≥ ${deeCutoff} (+κενές/CRM χωρίς PDF ${missingDeeBefore.size}): ${before} → ${candActive.length}`,
        );
      }
      const candHash = hashGovRows(candActive);
      const candUnchanged = !!prevMeta.candidatesHash && prevMeta.candidatesHash === candHash;
      const missingDates = candActive.filter(govRowMissingDeeDates).length;
      console.log(
        `[${tag}] πελάτες φίλτρο: ${candAll.length} → ${candActive.length} ενεργοί`
        + ` (χωρίς ημ. ΔΕΕ: ${missingDates}, σελ. ${candScraped?.pages || 1})`
        + (candUnchanged ? " · χωρίς αλλαγή" : ""),
      );
      reportProgress(70, `Πελάτες: ${candActive.length} ενεργοί (χωρίς ημ. ΔΕΕ: ${missingDates})`);
      const cand = applyCandidates(store.update, candActive);
      report.customers = {
        scraped: candScraped?.count || 0,
        pages: candScraped?.pages || 1,
        active: candActive.length,
        deeCutoff: deeCutoff || null,
        missingDeeDates: missingDates,
        unchanged: candUnchanged,
        ...cand,
      };
      console.log(`[${tag}] πελάτες`, report.customers);

      // Ξανά θεωρητικές μετά πελάτες — όσες κόπηκαν από noStudent
      if ((report.theory?.noStudent || 0) > 0 && theoryRows.length) {
        reportProgress(74, "Θεωρητικές (2η προσπάθεια μετά πελάτες)…");
        console.log(`[${tag}] θεωρητικές retry (noStudent=${report.theory.noStudent})…`);
        theory = applyExams(store.update, store.state, theoryRows, "theory");
        report.theory = {
          ...report.theory,
          imported: (report.theory.imported || 0) + (theory.imported || 0),
          skippedExisting: theory.skippedExisting,
          noStudent: theory.noStudent,
          retriedAfterCustomers: true,
        };
        console.log(`[${tag}] θεωρητικές retry`, report.theory);
      }

      const missingDeeAfms = collectMissingDeeAfms(store.state);
      const enrichPreview = buildEnrichQueue(store, candActive);
      if (enrichPreview.queue.length) {
        console.log(
          `[${tag}] εμπλουτισμός: ${enrichPreview.queue.length} στόχοι (ΔΕΕ ${enrichPreview.needDee}, στοιχεία ${enrichPreview.needProfile})`
          + ` · χωρίς PDF CRM ${missingDeeAfms.size}`
          + ` · χωρίς createdAt ${enrichPreview.healCreatedAtAfms?.size || 0}`
          + ` · χωρίς εγγραφή CRM ${enrichPreview.missingEnrollmentAfms?.size || 0}`,
        );
        report.enrich = await enrichCandidates(page, store, candActive);
        console.log(`[${tag}] enrich`, report.enrich);
      } else {
        console.log(`[${tag}] εμπλουτισμός: παράλειψη — τίποτα εκκρεμές στο παράθυρο`);
        report.enrich = {
          skipped: true,
          reason: candUnchanged ? "unchanged+complete" : "nothing-pending",
          needDee: 0,
          needProfile: 0,
        };
      }

      const metaPatch = {
        lastFullSyncAt: new Date().toISOString(),
        lastSyncMode: mode,
      };
      // Σε γρήγορο sync μην αντικαθιστάς τα πλήρη hashes (ώστε το επόμενο full να ξέρει αλλαγές)
      if (!fast) {
        metaPatch.practicalHash = practHash;
        metaPatch.theoryHash = theoryHash;
        metaPatch.candidatesHash = candHash;
      }
      saveSyncMeta(metaPatch);
    });

    reportProgress(97, "Αποθήκευση στο DriveManager…");
    report.flushed = await store.flush();
    console.log(`[${tag}] flush`, report.flushed);
    progressDone(true);

    const summary = {
      ok: true,
      event: fast ? "dm_gov_fast_sync" : "dm_gov_full_sync",
      mode,
      at: new Date().toISOString(),
      dryRun: config.dryRun,
      report,
    };
    await notifyHa(summary);
    return summary;
  } catch (err) {
    reportProgress(progressGet().pct || 0, `Σφάλμα: ${err?.message || err}`);
    progressDone(false);
    throw err;
  }
}

/** Alias για αυτόματο / on-open γρήγορο sync. */
export async function runFastGovSync() {
  return runFullGovSync({ mode: "fast" });
}
