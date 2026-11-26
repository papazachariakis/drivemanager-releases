import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultSchedule, normalizeSchedule } from "./schedule.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function dataDir() {
  const override = String(process.env.GOV_SYNC_DATA_DIR || "").trim();
  if (override) return override;
  return path.join(root, "data");
}

export function schedulePath() {
  return path.join(dataDir(), "schedule.json");
}

export function firedPath() {
  return path.join(dataDir(), "schedule-fired.json");
}

function ensureDir() {
  fs.mkdirSync(dataDir(), { recursive: true });
}

export function loadSchedule() {
  ensureDir();
  const p = schedulePath();
  if (!fs.existsSync(p)) {
    const s = defaultSchedule();
    saveSchedule(s);
    return s;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    return normalizeSchedule(raw);
  } catch {
    return defaultSchedule();
  }
}

export function saveSchedule(raw) {
  ensureDir();
  const s = normalizeSchedule(raw);
  fs.writeFileSync(schedulePath(), JSON.stringify(s, null, 2) + "\n", "utf8");
  return s;
}

export function loadFiredKeys() {
  ensureDir();
  const p = firedPath();
  if (!fs.existsSync(p)) return new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    const keys = Array.isArray(raw?.keys) ? raw.keys : [];
    // κράτα μόνο τις τελευταίες ~60 ημέρες (πρακτικά ~120 keys)
    return new Set(keys.slice(-200));
  } catch {
    return new Set();
  }
}

export function markFired(key) {
  const set = loadFiredKeys();
  set.add(key);
  ensureDir();
  fs.writeFileSync(
    firedPath(),
    JSON.stringify({ keys: [...set].slice(-200), updatedAt: new Date().toISOString() }, null, 2) + "\n",
    "utf8",
  );
}
