import test from "node:test";
import assert from "node:assert/strict";
import { hashGovRows, isStaleIso } from "./govSyncMeta.mjs";

test("hashGovRows σταθερό ανεξάρτητα σειράς", () => {
  const a = [
    { afm: "123", fullName: "Α Β", status: "Ενεργό", category: "B" },
    { afm: "999", fullName: "Γ Δ", status: "Ενεργό", category: "A" },
  ];
  const b = [...a].reverse();
  assert.equal(hashGovRows(a), hashGovRows(b));
});

test("hashGovRows αλλάζει όταν προστεθεί γραμμή", () => {
  const a = [{ afm: "123", fullName: "Α Β", status: "Ενεργό", category: "B" }];
  const b = [...a, { afm: "999", fullName: "Γ Δ", status: "Ενεργό", category: "A" }];
  assert.notEqual(hashGovRows(a), hashGovRows(b));
});

test("isStaleIso", () => {
  assert.equal(isStaleIso("", 12), true);
  assert.equal(isStaleIso(new Date().toISOString(), 12), false);
  assert.equal(isStaleIso(new Date(Date.now() - 13 * 3600 * 1000).toISOString(), 12), true);
});
