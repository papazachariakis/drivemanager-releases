import fs from "node:fs";
import { spawn } from "node:child_process";

const OPTIONS_PATH = "/data/options.json";

function readOptions() {
  if (!fs.existsSync(OPTIONS_PATH)) {
    console.warn(`[ha-addon] ${OPTIONS_PATH} not found, using environment defaults`);
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(OPTIONS_PATH, "utf8"));
  } catch (err) {
    console.error(`[ha-addon] Failed to parse ${OPTIONS_PATH}:`, err?.message || err);
    return {};
  }
}

function setEnvIfPresent(env, key, value) {
  if (value === undefined || value === null) return;
  const str = String(value).trim();
  if (str.length > 0) env[key] = str;
}

const opts = readOptions();
const env = {
  ...process.env,
  GOV_SYNC_DATA_DIR: "/data",
  STORAGE_STATE_PATH: "/data/gov-storage.json",
  HEADLESS: "true",
  MAX_SYNCS_PER_DAY: "24",
  TZ: String(opts.timezone || "Europe/Athens").trim() || "Europe/Athens",
};

setEnvIfPresent(env, "SUPABASE_URL", opts.supabase_url);
setEnvIfPresent(env, "SUPABASE_ANON_KEY", opts.supabase_anon_key);
setEnvIfPresent(env, "DM_EMAIL", opts.dm_email);
setEnvIfPresent(env, "DM_PASSWORD", opts.dm_password);
setEnvIfPresent(env, "SCHOOL_USER_ID", opts.school_user_id);
setEnvIfPresent(env, "GOV_USERNAME", opts.gov_username);
setEnvIfPresent(env, "GOV_PASSWORD", opts.gov_password);
setEnvIfPresent(env, "R2_ACCOUNT_ID", opts.r2_account_id);
setEnvIfPresent(env, "R2_ACCESS_KEY_ID", opts.r2_access_key_id);
setEnvIfPresent(env, "R2_SECRET_ACCESS_KEY", opts.r2_secret_access_key);
setEnvIfPresent(env, "R2_SCHOOL_DOCS_BUCKET", opts.r2_school_docs_bucket);
setEnvIfPresent(env, "MAX_STUDENTS", opts.max_students);
setEnvIfPresent(env, "GRACE_HOURS", opts.grace_hours);
env.DRY_RUN = opts.dry_run ? "true" : "false";

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 0));
  });
}

async function ensureCloudConfig() {
  if (env.SUPABASE_URL && env.SUPABASE_ANON_KEY) return;
  const url = "https://app.drivemanager.gr/gov-sync/config.json";
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!env.SUPABASE_URL && data?.supabaseUrl) env.SUPABASE_URL = String(data.supabaseUrl).trim();
    if (!env.SUPABASE_ANON_KEY && data?.anonKey) env.SUPABASE_ANON_KEY = String(data.anonKey).trim();
    console.log("[ha-addon] Loaded DriveManager cloud config automatically.");
  } catch (err) {
    console.warn("[ha-addon] Failed to fetch cloud config:", err?.message || err);
  }
}

async function main() {
  await ensureCloudConfig();
  const scheduleArgs = [
    "src/index.mjs",
    "schedule-set",
    `--times=${Number(opts.schedule_times_per_day || 3)}`,
    `--from=${String(opts.schedule_from || "08:00").trim()}`,
    `--to=${String(opts.schedule_to || "18:00").trim()}`,
    `--days=${String(opts.schedule_days || "1,2,3,4,5").trim()}`,
    opts.schedule_enabled === false ? "--off" : "--on",
  ];

  console.log(`[ha-addon] Applying schedule (TZ=${env.TZ})...`);
  const schedCode = await runNode(scheduleArgs);
  if (schedCode !== 0) {
    console.warn(`[ha-addon] schedule-set exited with code ${schedCode}`);
  }

  console.log("[ha-addon] Starting DriveManager Gov Sync daemon...");
  const daemon = spawn(process.execPath, ["src/index.mjs", "daemon"], {
    env,
    stdio: "inherit",
  });

  const forwardSignal = (sig) => {
    console.log(`[ha-addon] Received ${sig}, stopping daemon...`);
    try {
      daemon.kill(sig);
    } catch {
      /* ignore */
    }
  };
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGINT", () => forwardSignal("SIGINT"));

  daemon.on("exit", (code, signal) => {
    console.log(`[ha-addon] Daemon exited (code=${code}, signal=${signal})`);
    process.exit(code ?? (signal ? 0 : 1));
  });
}

main().catch((err) => {
  console.error("[ha-addon] Fatal error:", err?.stack || err);
  process.exit(1);
});
