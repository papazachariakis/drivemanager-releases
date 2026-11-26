#!/usr/bin/env node
import { assertConfigForSync, config } from "./config.mjs";
import { refreshDriveManagerSessionIfNeeded } from "./authRefresh.mjs";
import { loginCheck, syncOverduePracticalResults } from "./syncResults.mjs";
import { exportAllMnemonicPdfsToFolder, exportAllSignedDeePdfsToFolder, runFastGovSync, runFullGovSync } from "./fullSync.mjs";
import { startDaemon } from "./daemon.mjs";
import { describeSchedule, slotLabels } from "./schedule.mjs";
import { loadSchedule, saveSchedule } from "./scheduleStore.mjs";

const cmd = process.argv[2] || "full-sync";

async function prepareAuth() {
  try {
    await refreshDriveManagerSessionIfNeeded();
  } catch (e) {
    if (e?.code === "AUTH_RATE_LIMIT") {
      // Ήσυχη παράλειψη — μην γεμίζεις logs με FATAL / stack
      console.warn(`[gov-worker] ${e.message}`);
      process.exit(75);
    }
    console.error("[gov-worker] refresh session:", e?.message || e);
    throw e;
  }
}

async function main() {
  console.log(`[gov-worker] cmd=${cmd} headless=${config.headless} dryRun=${config.dryRun}`);
  if (cmd === "login-check") {
    await prepareAuth();
    assertConfigForSync();
    const r = await loginCheck();
    process.exit(r?.ok ? 0 : 1);
  }
  if (cmd === "sync-results") {
    await prepareAuth();
    assertConfigForSync();
    const r = await syncOverduePracticalResults();
    process.exit(r?.ok === false ? 1 : 0);
  }
  if (cmd === "full-sync") {
    await prepareAuth();
    assertConfigForSync();
    const r = await runFullGovSync({ mode: "full" });
    process.exit(r?.ok === false ? 1 : 0);
  }
  if (cmd === "fast-sync") {
    await prepareAuth();
    assertConfigForSync();
    const r = await runFastGovSync();
    process.exit(r?.ok === false ? 1 : 0);
  }
  if (cmd === "export-dees") {
    await prepareAuth();
    assertConfigForSync();
    const targetDir = process.argv[3] || process.env.GOV_EXPORT_DEE_DIR || "./exported-dee";
    const r = await exportAllSignedDeePdfsToFolder(targetDir);
    process.exit(r?.ok === false ? 1 : 0);
  }
  if (cmd === "export-mnemonics") {
    await prepareAuth();
    assertConfigForSync();
    const targetDir = process.argv[3] || process.env.GOV_EXPORT_MNEMONIC_DIR || "./exported-mnemonics";
    const r = await exportAllMnemonicPdfsToFolder(targetDir);
    process.exit(r?.ok === false ? 1 : 0);
  }
  if (cmd === "daemon") {
    await startDaemon();
    return;
  }
  if (cmd === "schedule-show") {
    const s = loadSchedule();
    console.log(describeSchedule(s));
    console.log("slots:", slotLabels(s).join(", "));
    process.exit(0);
  }
  if (cmd === "schedule-set") {
    // παράδειγμα: node src/index.mjs schedule-set --times=3 --from=08:00 --to=18:00 --days=1,2,3,4,5
    const args = process.argv.slice(3);
    const cur = loadSchedule();
    const get = (name) => {
      const hit = args.find((a) => a.startsWith(`--${name}=`));
      return hit ? hit.slice(name.length + 3) : null;
    };
    if (get("times")) cur.timesPerDay = Number(get("times"));
    if (get("from")) cur.from = get("from");
    if (get("to")) cur.to = get("to");
    if (get("days")) cur.weekdays = get("days").split(",").map((x) => Number(x.trim())).filter((n) => n >= 0 && n <= 6);
    if (args.includes("--off")) cur.enabled = false;
    if (args.includes("--on")) cur.enabled = true;
    const saved = saveSchedule(cur);
    console.log(describeSchedule(saved));
    console.log("slots:", slotLabels(saved).join(", "));
    process.exit(0);
  }
  console.error(`Άγνωστη εντολή: ${cmd}
Χρήση:
  node src/index.mjs full-sync                 # πελάτες + ΔΕΕ + μνημόνια + θεωρία/πρακτική + αποτελέσματα
  node src/index.mjs export-dees "C:/path/to/folder"     # κατεβάζει όλα τα ΔΕΕ ως PDF σε φάκελο
  node src/index.mjs export-mnemonics "C:/path/to/folder" # κατεβάζει όλα τα μνημόνια ως PDF σε φάκελο
  node src/index.mjs sync-results             # μόνο αποτελέσματα πρακτικών
  node src/index.mjs login-check              # δοκιμή σύνδεσης
  node src/index.mjs daemon                   # τρέχει συνεχώς με πρόγραμμα (schedule.json)
  node src/index.mjs schedule-show
  node src/index.mjs schedule-set --times=3 --from=08:00 --to=18:00 --days=1,2,3,4,5`);
  process.exit(2);
}

main().catch((err) => {
  if (err?.code === "AUTH_RATE_LIMIT") {
    console.warn(`[gov-worker] ${err.message}`);
    process.exitCode = 75;
    setTimeout(() => {
      try { process.exit(75); } catch { /* ignore */ }
    }, 80).unref?.();
    return;
  }
  console.error("[gov-worker] FATAL", err?.stack || err);
  // Soft exit — αποφεύγει UV_HANDLE_CLOSING crash σε Windows/Electron-as-node
  process.exitCode = 1;
  setTimeout(() => {
    try { process.exit(1); } catch { /* ignore */ }
  }, 80).unref?.();
});
