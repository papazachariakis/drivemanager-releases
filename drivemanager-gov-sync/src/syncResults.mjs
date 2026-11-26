import { config } from "./config.mjs";
import { loadSchoolState, patchExamResult } from "./db.mjs";
import { withBrowser, ensureGovLogin, scrapeCandidateProfile } from "./govBrowser.mjs";
import {
  isExamRecordedResult,
  parsePracticalExamResultsFromGovProfile,
  pickGovPracticalResultForExam,
} from "./parse.mjs";
import { FAST_RESULT_MIN_HOURS, isExamAtLeastHoursPast } from "./syncSelective.mjs";

function digits(s) {
  return String(s || "").replace(/\D/g, "");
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
    console.warn("[ha] webhook failed:", err?.message || err);
  }
}

export async function syncOverduePracticalResults() {
  const state = await loadSchoolState();
  const pending = (state.exams || []).filter((ex) => {
    if (isExamRecordedResult(ex?.result)) return false;
    return isExamAtLeastHoursPast(ex, FAST_RESULT_MIN_HOURS);
  });

  const byStudent = new Map();
  for (const exam of pending) {
    const enr = (state.enrollments || []).find((e) => e.id === exam.enrollmentId);
    if (!enr?.studentId) continue;
    if (!byStudent.has(enr.studentId)) byStudent.set(enr.studentId, []);
    byStudent.get(enr.studentId).push({ exam, enr });
  }

  const studentIds = [...byStudent.keys()]
    .sort((a, b) => {
      const da = Math.min(...(byStudent.get(a) || []).map((x) => String(x.exam?.date || "9999")));
      const db = Math.min(...(byStudent.get(b) || []).map((x) => String(x.exam?.date || "9999")));
      return da.localeCompare(db);
    })
    .slice(0, config.maxStudents);

  console.log(`[sync] εκκρεμείς εξετάσεις=${pending.length} μαθητές=${studentIds.length} dryRun=${config.dryRun}`);

  if (!studentIds.length) {
    const summary = { ok: true, updated: 0, checked: 0, errors: [], message: "καμία εκκρεμότητα" };
    await notifyHa({ event: "dm_gov_sync", ...summary });
    return summary;
  }

  const errors = [];
  let updated = 0;
  let checked = 0;

  await withBrowser(async ({ page }) => {
    const login = await ensureGovLogin(page);
    if (!login.ok) throw new Error(login.error || "login failed");

    for (const studentId of studentIds) {
      const items = byStudent.get(studentId) || [];
      const st = (state.students || []).find((x) => x.id === studentId);
      const afm = digits(st?.afm);
      const greekName = String(st?.name || `${st?.lastName || ""} ${st?.firstName || ""}`).trim();
      const fullNameLatin = [st?.lastNameLatin, st?.firstNameLatin].filter(Boolean).join(" ").trim();
      if (!afm && !greekName && !fullNameLatin) continue;

      checked += 1;
      console.log(`[sync] ${checked}/${studentIds.length} ${greekName || afm}`);
      try {
        const scraped = await scrapeCandidateProfile(page, {
          afm,
          fullName: greekName || fullNameLatin,
          fullNameLatin,
        });
        if (!scraped?.ok) {
          errors.push(`${greekName || afm}: ${scraped?.error || "άνοιγμα καρτέλας"}`);
          continue;
        }
        const govRows = parsePracticalExamResultsFromGovProfile({
          text: scraped.profile?.text || "",
          pairs: scraped.profile?.pairs || [],
          practicalExams: scraped.profile?.practicalExams || [],
        });
        if (!govRows.length) {
          errors.push(`χωρίς αποτέλεσμα: ${greekName || afm}`);
          continue;
        }

        for (const { exam, enr } of items) {
          const govResult = pickGovPracticalResultForExam(govRows, exam, enr);
          if (!govResult) {
            errors.push(`χωρίς match ${greekName || afm} ${exam.date} ${exam.category || enr.category || ""}`);
            continue;
          }
          if (isExamRecordedResult(exam.result)) continue;
          if (String(exam.result || "").toLowerCase() === govResult) continue;

          console.log(`  → ${exam.date} ${exam.category || ""} = ${govResult}`);
          if (config.dryRun) {
            updated += 1;
            continue;
          }
          const next = { ...exam, result: govResult, resultSource: "gov-worker", resultSyncedAt: new Date().toISOString() };
          await patchExamResult(exam.id, next);
          exam.result = govResult;
          updated += 1;
        }
      } catch (err) {
        errors.push(`${greekName || afm}: ${err?.message || err}`);
      }
    }
  });

  const summary = { ok: true, updated, checked, errors: errors.slice(0, 40) };
  console.log("[sync] done", summary);
  await notifyHa({ event: "dm_gov_sync", ...summary, at: new Date().toISOString() });
  return summary;
}

export async function loginCheck() {
  return withBrowser(async ({ page }) => {
    const login = await ensureGovLogin(page);
    console.log("[login-check]", login);
    return login;
  });
}
