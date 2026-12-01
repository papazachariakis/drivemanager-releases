import http from "node:http";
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
const INGRESS_PORT = Number(process.env.INGRESS_PORT || 8099);
let running = false;
let lastLogNext = "";
let lastRateLimitLog = "";
let lastRunAt = "";
let lastOk = null;
let lastError = "";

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
    lastRunAt = new Date().toISOString();
    lastOk = r?.ok !== false;
    lastError = lastOk ? "" : String(r?.error || "fail");
    console.log(`[daemon] sync done ok=${r?.ok !== false}`, r?.summary || r || "");
  } catch (err) {
    lastRunAt = new Date().toISOString();
    lastOk = false;
    lastError = String(err?.message || err);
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

  startIngressServer();

  await tick();
  setInterval(() => {
    void tick();
  }, CHECK_MS);

  // κράτα process ζωντανό
  await new Promise(() => {});
}

function startIngressServer() {
  const html = `<!doctype html>
<html lang="el">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>DriveManager Gov Sync</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }
  .card { max-width: 460px; margin: 40px auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 16px; }
  .row { margin: 8px 0; font-size: 14px; color: #cbd5e1; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .ok { background: #064e3b; color: #6ee7b7; }
  .run { background: #78350f; color: #fcd34d; }
  .err { background: #7f1d1d; color: #fca5a5; }
  button { margin-top: 18px; width: 100%; padding: 12px; border: 0; border-radius: 8px; background: #0ea5e9; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
</head>
<body>
  <div class="card">
    <h1>DriveManager Gov Sync</h1>
    <div class="row">Κατάσταση: <span id="st" class="badge ok">Φόρτωση…</span></div>
    <div class="row">Επόμενο προγραμματισμένο: <strong id="nxt">—</strong></div>
    <div class="row">Τελευταίο sync: <strong id="last">—</strong></div>
    <div class="row" id="errRow" style="display:none;color:#fca5a5;"></div>
    <button id="btn" onclick="syncNow()">Sync Now</button>
  </div>
<script>
async function refresh() {
  try {
    const r = await fetch('status');
    const d = await r.json();
    const st = document.getElementById('st');
    const btn = document.getElementById('btn');
    if (d.running) {
      st.textContent = 'Τρέχει sync…';
      st.className = 'badge run';
      btn.disabled = true;
    } else {
      st.textContent = d.lastOk === false ? 'Σφάλμα' : 'Αναμονή';
      st.className = 'badge ' + (d.lastOk === false ? 'err' : 'ok');
      btn.disabled = false;
    }
    document.getElementById('nxt').textContent = d.nextSlot || '—';
    document.getElementById('last').textContent = d.lastRunAt ? new Date(d.lastRunAt).toLocaleString('el-GR') : '—';
    const er = document.getElementById('errRow');
    if (d.lastError) { er.style.display = 'block'; er.textContent = d.lastError; } else { er.style.display = 'none'; }
  } catch {}
}
async function syncNow() {
  document.getElementById('btn').disabled = true;
  await fetch('sync', { method: 'POST' });
  refresh();
}
refresh();
setInterval(refresh, 3000);
</script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "POST" && urlPath.endsWith("/sync")) {
      const started = !running;
      if (started) void runOnce("χειροκίνητα (HA UI)");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ started, running: true }));
      return;
    }
    if (req.method === "GET" && urlPath.endsWith("/status")) {
      const s = loadSchedule();
      const n = s.enabled ? nextSlot(s) : null;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({
        running,
        nextSlot: n ? n.label : "απενεργοποιημένο",
        lastRunAt,
        lastOk,
        lastError,
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  server.listen(INGRESS_PORT, "0.0.0.0", () => {
    console.log(`[daemon] Ingress UI listening on :${INGRESS_PORT}`);
  });
}

/** Για χειροκίνητο «τρέξε τώρα» από το UI. */
export async function runSyncNow() {
  await runOnce("χειροκίνητα");
}
