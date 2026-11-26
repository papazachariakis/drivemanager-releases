import test from "node:test";
import assert from "node:assert/strict";
import {
  addDaysIso,
  deeIssuedCutoffIso,
  filterCandidateRowsByDeeCutoff,
  filterExamRowsWithinDays,
  govExamRowIsoDate,
  isExamAtLeastHoursPast,
  lastRegisteredDeeIsoDate,
  toIsoDate,
} from "./syncSelective.mjs";

test("toIsoDate parses GR and ISO", () => {
  assert.equal(toIsoDate("05/11/2026 15:00"), "2026-11-05");
  assert.equal(toIsoDate("2026-11-05T15:00:00"), "2026-11-05");
});

test("filterExamRowsWithinDays keeps lookback + ahead (future scheduled)", () => {
  const now = new Date("2026-11-06T12:00:00");
  const rows = [
    { examDateTime: "01/11/2026 10:00" },
    { examDateTime: "02/11/2026 10:00" },
    { examDateTime: "06/11/2026 10:00" },
    { examDateTime: "07/11/2026 10:00" },
    { examDateTime: "20/12/2026 10:00" },
  ];
  const kept = filterExamRowsWithinDays(rows, 7, now, 30).map((r) => toIsoDate(r.examDateTime));
  assert.deepEqual(kept, ["2026-11-01", "2026-11-02", "2026-11-06", "2026-11-07"]);
});

test("filterExamRowsWithinDays reads theory date-only from cells", () => {
  const now = new Date("2026-11-06T12:00:00");
  const row = {
    submissionDate: "01/11/2026",
    cells: ["NAME", "123456789", "Ερωτηματολόγιο 1", "01/11/2026", "10/11/2026", "Προγραμματισμένο"],
  };
  assert.equal(govExamRowIsoDate(row), "2026-11-10");
  const kept = filterExamRowsWithinDays([row], 7, now, 30);
  assert.equal(kept.length, 1);
});

test("dee cutoff is lastDee - 1 day", () => {
  const state = {
    enrollments: [
      { dee: { issueDate: "2026-11-03" } },
      { dee: { createdAt: "2026-11-05T14:00:00" } },
    ],
  };
  assert.equal(lastRegisteredDeeIsoDate(state), "2026-11-05");
  assert.equal(deeIssuedCutoffIso(state, new Date("2026-11-06")), "2026-11-04");
  const rows = [
    { deeIssued: "03/11/2026" },
    { deeIssued: "04/11/2026" },
    { deeIssued: "05/11/2026" },
    { fullName: "χωρίς ημερομηνία" },
  ];
  const kept = filterCandidateRowsByDeeCutoff(rows, "2026-11-04")
    .map((r) => toIsoDate(r.deeIssued))
    .filter(Boolean);
  assert.deepEqual(kept, ["2026-11-04", "2026-11-05"]);
});

test("filterCandidateRowsByDeeCutoff keeps blank dates and CRM missing PDF", () => {
  const rows = [
    { afm: "111", deeIssued: "", deeExpiry: "", fullName: "ΝΕΟΣ" },
    { afm: "222", deeIssued: "01/10/2026", fullName: "ΠΑΛΙΟΣ" },
    { afm: "333", deeExpiry: "01/10/2027", fullName: "ΜΕ ΛΗΞΗ" },
  ];
  const kept = filterCandidateRowsByDeeCutoff(rows, "2026-11-04", new Set(["222"]));
  const afms = kept.map((r) => r.afm).sort();
  assert.deepEqual(afms, ["111", "222", "333"]);
});

test("isExamAtLeastHoursPast uses 24h after exam end", () => {
  const exam = { date: "2026-11-05", startTime: "15:00", category: "B", duration: 30 };
  // end 15:30 + 24h = 2026-11-06 15:30
  assert.equal(isExamAtLeastHoursPast(exam, 24, Date.parse("2026-11-06T15:00:00")), false);
  assert.equal(isExamAtLeastHoursPast(exam, 24, Date.parse("2026-11-06T15:31:00")), true);
});

test("addDaysIso", () => {
  assert.equal(addDaysIso("2026-11-05", -1), "2026-11-04");
});
