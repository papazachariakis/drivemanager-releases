import { assertConfigForSync, config } from "./config.mjs";
import {
  getAuthRateLimitMinutesLeft,
  jwtExpiresInSec,
  refreshDriveManagerSessionIfNeeded,
} from "./authRefresh.mjs";
import { runFastGovSync } from "./fullSync.mjs";
import { describeSchedule, dueSlot, nextSlot } from "./schedule.mjs";
import { loadFiredKeys, loadSchedule, markFired } from "./scheduleStore.mjs";

const CHECK_MS = 20_000;
let running = false;
let lastLogNext = "";
let lastRateLimitLog = "";

async function runOnce(reason) {
  if (running) {
    console.log(`[daemon] skip (${reason}): ήδη τρέχει sync`);
    return;
  }
  const minsLeft = getAuthRateLimitMinutesLeft();
  if (minsLeft > 0) {
    const access = String(config.supabaseKey || process.env.SUPABASE_ACCESS_TOKEN || "").trim();
    const ttl = jwtExpiresInSec(access);
    // Χωρίς αρκετή ζωή στο JWT: μην ξεκινήσεις καθόλου (ούτε Auth spam ούτε log spam).
    if (ttl == null || ttl <= 60) {
      const msg = `skip Auth rate limit (~${minsLeft}λ)`;
      if (msg !== lastRateLimitLog) {
        console.warn(`[daemon] ${msg}`);
        lastRateLimitLog = msg;
      }
      return;
    }
  }
  running = true;
  console.log(`[daemon] γρήγορος sync start — ${reason}`);
  try {
    await refreshDriveManagerSessionIfNeeded();
    assertConfigForSync();
    const r = await runFastGovSync();
    console.log(`[daemon] sync done ok=${r?.ok !== false}`, r?.summary || r || "");
  } catch (err) {
    if (err?.code === "AUTH_RATE_LIMIT") {
      console.warn(`[daemon] ${err.message}`);
    } else {
      console.error(`[daemon] sync error`, err?.stack || err);
    }
  } finally {
    running = false;
  }
}

export async function startDaemon() {
  console.log(`[daemon] start headless=${config.headless} dryRun=${config.dryRun}`);
  const schedule = loadSchedule();
  console.log(`[daemon] πρόγραμμα:\n${describeSchedule(schedule)}`);
  const nxt = nextSlot(schedule);
  if (nxt) console.log(`[daemon] επόμενο: ${nxt.label}`);
  else console.log(`[daemon] δεν υπάρχει επόμενο slot (απενεργοποιημένο ή χωρίς ημέρες)`);

  const tick = async () => {
    const s = loadSchedule();
    if (!s.enabled) {
      const msg = "απενεργοποιημένο";
      if (msg !== lastLogNext) {
        console.log(`[daemon] ${msg}`);
        lastLogNext = msg;
      }
      return;
    }
    const fired = loadFiredKeys();
    const due = dueSlot(s, new Date(), fired);
    if (due) {
      markFired(due.key);
      await runOnce(due.label);
      return;
    }
    const n = nextSlot(s);
    const msg = n ? `επόμενο ${n.label}` : "χωρίς επόμενο";
    if (msg !== lastLogNext) {
      console.log(`[daemon] ${msg}`);
      lastLogNext = msg;
    }
  };

  await tick();
  setInterval(() => {
    void tick();
  }, CHECK_MS);

  // κράτα process ζωντανό
  await new Promise(() => {});
}

/** Για χειροκίνητο «τρέξε τώρα» από το UI. */
export async function runSyncNow() {
  await runOnce("χειροκίνητα");
}
