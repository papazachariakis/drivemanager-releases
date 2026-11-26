import test from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  toPdfUint8Array,
  parseSignedDeeText,
  readPdfTextFromBuffer,
  enrollmentAcceptsSharedDeePdf,
} from "./signedDeeImport.mjs";

test("toPdfUint8Array copies Node Buffer into a plain Uint8Array", () => {
  const buf = Buffer.from([0x25, 0x50, 0x44, 0x46]);
  const out = toPdfUint8Array(buf);
  assert.equal(out instanceof Uint8Array, true);
  assert.equal(Buffer.isBuffer(out), false);
  assert.deepEqual([...out], [0x25, 0x50, 0x44, 0x46]);
});

test("parseSignedDeeText finds all categories like ΔΕΕ νέου τύπου", () => {
  const text = [
    "ΕΠΩΝΥΜΟ: ΠΑΠΑΔΟΠΟΥΛΟΣ",
    "ΟΝΟΜΑ: ΓΙΩΡΓΟΣ",
    "ΑΦΜ: 123456789",
    "ΗΜ/ΝΙΑ ΕΚΔΟΣΗΣ: 01/02/2025",
    "ΗΜ/ΝΙΑ ΛΗΞΗΣ: 01/02/2028",
    "ΑΡ. ΠΡΩΤΟΚ. : 111/2025 - A1",
    "ΑΡ. ΠΡΩΤΟΚ. : 222/2025 - B ΑΥΤΟΜΑΤΟ",
  ].join("\n");
  const parsed = parseSignedDeeText(text);
  assert.equal(parsed.lastName, "ΠΑΠΑΔΟΠΟΥΛΟΣ");
  assert.equal(parsed.afm, "123456789");
  assert.deepEqual(parsed.categories.map((c) => c.cat), ["A1", "B"]);
  assert.equal(parsed.categories[1].isAuto, true);
});

test("parseSignedDeeText reads license number and held categories (AM, B)", () => {
  const text = [
    "ΕΠΩΝΥΜΟ: ΖΥΓΑΚΗΣ",
    "ΟΝΟΜΑ: ΕΜΜΑΝΟΥΗΛ",
    "ΑΦΜ: 123456789",
    "ΑΡΙΘΜΟΣ ΑΔΕΙΑΣ ΟΔΗΓΗΣΗΣ",
    "690010715 (AM, B)",
    "ΗΜ/ΝΙΑ ΕΚΔΟΣΗΣ: 04/11/2026",
    "ΑΡ. ΠΡΩΤΟΚ. : 000802/2026 - A2",
  ].join("\n");
  const parsed = parseSignedDeeText(text);
  assert.equal(parsed.licenseNumber, "690010715");
  assert.deepEqual(
    (parsed.existingCategories || []).map((c) => c.category),
    ["AM", "B"],
  );
  assert.deepEqual(parsed.categories.map((c) => c.cat), ["A2"]);
});

test("enrollmentAcceptsSharedDeePdf skips completed AM with practical pass", () => {
  const amId = "enr-am";
  const bId = "enr-b";
  const state = {
    exams: [{ id: "ex1", enrollmentId: amId, result: "επιτυχία" }],
    enrollments: [
      { id: amId, category: "AM", status: "active", dee: { expiry: "2028-12-03" } },
      { id: bId, category: "B", status: "active", dee: { expiry: "2029-11-17" } },
    ],
  };
  assert.equal(enrollmentAcceptsSharedDeePdf(state, state.enrollments[0]), false);
  assert.equal(enrollmentAcceptsSharedDeePdf(state, state.enrollments[1]), true);
});

test("readPdfTextFromBuffer does not reject Node Buffer as binary data", async () => {
  const buf = Buffer.from("%PDF-1.4\nnot a real pdf\n", "utf8");
  try {
    await readPdfTextFromBuffer(buf);
  } catch (err) {
    assert.equal(
      /rather than `Buffer`/i.test(String(err?.message || err)),
      false,
      String(err?.message || err),
    );
  }
});
