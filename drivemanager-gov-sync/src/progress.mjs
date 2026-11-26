import fs from "node:fs";
import path from "node:path";

const PREFIX = "__DM_PROGRESS__";

let startedAt = 0;
let lastPct = 0;
let lastLabel = "";

function dataDir() {
  return String(process.env.GOV_SYNC_DATA_DIR || "").trim();
}

function formatEta(etaSec) {
  if (etaSec == null || !Number.isFinite(etaSec) || etaSec < 0) return "";
  if (etaSec < 60) return `≈${Math.max(1, etaSec)} δευτ.`;
  const m = Math.ceil(etaSec / 60);
  return `≈${m} λεπ.`;
}

/**
 * @param {number} pct 0–100
 * @param {string} label
 * @param {object} [extra]
 */
export function reportProgress(pct, label, extra = {}) {
  let p = Math.round(Number(pct) || 0);
  if (!Number.isFinite(p)) p = lastPct;
  p = Math.max(0, Math.min(100, p));
  // Μην γυρνάς πίσω (εκτός reset στο start)
  if (p < lastPct && p !== 0) p = lastPct;
  lastPct = p;
  lastLabel = String(label || lastLabel || "");

  const elapsedMs = startedAt ? Date.now() - startedAt : 0;
  let etaSec = null;
  if (p >= 8 && p < 100 && elapsedMs >= 3000) {
    etaSec = Math.round(((elapsedMs / p) * (100 - p)) / 1000);
  }

  const payload = {
    pct: p,
    label: lastLabel,
    etaSec,
    etaLabel: formatEta(etaSec),
    elapsedMs,
    at: new Date().toISOString(),
    ...extra,
  };

  // Γραμμή για το tray (parse stdout)
  console.log(`${PREFIX}${JSON.stringify(payload)}`);
  const eta = payload.etaLabel ? ` · απομένουν ${payload.etaLabel}` : "";
  console.log(`[progress] ${p}% — ${lastLabel}${eta}`);

  const dir = dataDir();
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "sync-progress.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } catch { /* ignore */ }
  }
  return payload;
}

export function progressStart(label = "Έναρξη sync") {
  startedAt = Date.now();
  lastPct = 0;
  lastLabel = label;
  return reportProgress(0, label);
}

export function progressDone(ok = true) {
  return reportProgress(100, ok ? "Ολοκληρώθηκε" : "Τέλος με σφάλματα");
}

export function progressGet() {
  return { pct: lastPct, label: lastLabel, startedAt };
}

/** Interpolate μέσα σε φάση: fromPct..toPct κατά index/total */
export function progressInPhase(fromPct, toPct, index, total, label) {
  const n = Math.max(1, Number(total) || 1);
  const i = Math.min(Math.max(0, Number(index) || 0), n);
  const pct = fromPct + ((toPct - fromPct) * i) / n;
  return reportProgress(pct, label, { index: i, total: n });
}

export { PREFIX as PROGRESS_LINE_PREFIX };
