import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function loadEnvFile(filePath, { override = false } = {}) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!override && process.env[key]) continue;
    process.env[key] = val;
  }
}

const dataDir = String(process.env.GOV_SYNC_DATA_DIR || "").trim();
loadEnvFile(path.join(root, ".env"));
// userData (.env της εφαρμογής tray) υπερισχύει
if (dataDir) loadEnvFile(path.join(dataDir, ".env"), { override: true });

function bool(name, fallback = false) {
  const v = process.env[name];
  if (v == null || v === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(v).trim());
}

function num(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

const defaultDataRoot = dataDir || path.join(root, "data");

/** JWT σχολής (login) ή παλιό service role — για Authorization. */
const accessOrService = String(
  process.env.SUPABASE_ACCESS_TOKEN || process.env.SUPABASE_SERVICE_ROLE_KEY || "",
).trim();
const anonKey = String(process.env.SUPABASE_ANON_KEY || "").trim();

export const config = {
  supabaseUrl: String(process.env.SUPABASE_URL || "").replace(/\/$/, ""),
  /** Bearer token για REST */
  supabaseKey: accessOrService,
  /** apikey header — προτιμάται anon */
  supabaseAnonKey: anonKey || accessOrService,
  schoolUserId: String(process.env.SCHOOL_USER_ID || "").trim(),
  dmEmail: String(process.env.DM_EMAIL || "").trim(),
  govUsername: String(process.env.GOV_USERNAME || "").trim(),
  govPassword: String(process.env.GOV_PASSWORD || ""),
  headless: bool("HEADLESS", true),
  maxStudents: num("MAX_STUDENTS", 25),
  /** Ώρες μετά το τέλος εξέτασης πριν ψάξουμε αποτέλεσμα στο Gov (default 1). */
  graceHours: num("GRACE_HOURS", 1),
  dryRun: bool("DRY_RUN", false),
  storageStatePath: String(
    process.env.STORAGE_STATE_PATH || path.join(defaultDataRoot, "gov-storage.json"),
  ),
  haWebhookUrl: String(process.env.HA_WEBHOOK_URL || "").trim(),
  urls: {
    schoolLogin: "https://drivers-vehicles.services.gov.gr/driving-school-login",
    candidates: "https://drivers-vehicles.services.gov.gr/driving-school/candidates",
  },
};

export function assertConfigForSync() {
  const missing = [];
  if (!config.supabaseUrl) missing.push("Σύνδεση DriveManager (cloud)");
  if (!config.supabaseKey) missing.push("Σύνδεση DriveManager (email/κωδικός)");
  if (!config.schoolUserId) missing.push("Σύνδεση DriveManager (σχολή)");
  if (!config.govUsername) missing.push("Taxisnet χρήστης");
  if (!config.govPassword) missing.push("Taxisnet κωδικός");
  if (missing.length) {
    throw new Error(`Λείπουν ρυθμίσεις: ${missing.join(", ")}`);
  }
}
