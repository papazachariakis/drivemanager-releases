/**
 * Μεταδεδομένα incremental sync — fingerprints λιστών Gov + χρονισμός heal.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function dataDir() {
  const override = String(process.env.GOV_SYNC_DATA_DIR || "").trim();
  if (override) return override;
  return path.join(root, "data");
}

export function syncMetaPath() {
  return path.join(dataDir(), "gov-sync-meta.json");
}

function ensureDir() {
  fs.mkdirSync(dataDir(), { recursive: true });
}

export function loadSyncMeta() {
  ensureDir();
  const p = syncMetaPath();
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) || {};
  } catch {
    return {};
  }
}

export function saveSyncMeta(patch) {
  ensureDir();
  const next = { ...loadSyncMeta(), ...(patch || {}), updatedAt: new Date().toISOString() };
  fs.writeFileSync(syncMetaPath(), JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

/** Σταθερό hash γραμμών λίστας (για να ξέρουμε αν άλλαξε το Gov). */
export function hashGovRows(rows) {
  const lines = (rows || [])
    .map((row) => {
      const afm = String(row?.afm || "").replace(/\D/g, "");
      const name = String(row?.fullName || "").trim().toLowerCase();
      const date = String(row?.examDateTime || row?.deeIssued || row?.status || "").trim();
      const cat = String(row?.category || "").trim();
      const result = String(row?.examResult || row?.mappedResult || "").trim();
      return `${afm}|${name}|${date}|${cat}|${result}`;
    })
    .filter(Boolean)
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** true αν πέρασαν τουλάχιστον `hours` από το lastAt ISO. */
export function isStaleIso(lastAt, hours) {
  if (!lastAt) return true;
  const t = Date.parse(String(lastAt));
  if (!Number.isFinite(t)) return true;
  const h = Math.max(0, Number(hours) || 0);
  return Date.now() - t >= h * 3600 * 1000;
}
