/**
 * Ανανέωση JWT σχολής πριν το sync.
 * 1) refresh_token  2) fallback password (DM_EMAIL + DM_PASSWORD)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.mjs";

function envPath() {
  const dataDir = String(process.env.GOV_SYNC_DATA_DIR || "").trim();
  if (dataDir) return path.join(dataDir, ".env");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return path.join(root, ".env");
}

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let val = m[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[m[1]] = val;
  }
  return out;
}

function writeEnvPatch(patch) {
  const p = envPath();
  const cur = parseEnvFile(p);
  const next = { ...cur, ...patch };
  const lines = Object.keys(next)
    .filter((k) => next[k] != null && String(next[k]).length > 0)
    .map((k) => `${k}=${String(next[k])}`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, lines.join("\n") + "\n", "utf8");
}

function applySession(access, refresh, userId) {
  const patch = {
    SUPABASE_ACCESS_TOKEN: access,
  };
  if (refresh) patch.SUPABASE_REFRESH_TOKEN = refresh;
  if (userId) patch.SCHOOL_USER_ID = userId;
  writeEnvPatch(patch);
  process.env.SUPABASE_ACCESS_TOKEN = access;
  if (refresh) process.env.SUPABASE_REFRESH_TOKEN = refresh;
  if (userId) {
    process.env.SCHOOL_USER_ID = userId;
    config.schoolUserId = userId;
  }
  config.supabaseKey = access;
}

/** Δευτερόλεπτα μέχρι τη λήξη JWT· null αν δεν διαβάζεται. */
export function jwtExpiresInSec(token) {
  const raw = String(token || "").trim();
  const parts = raw.split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const payload = JSON.parse(json);
    const exp = Number(payload?.exp);
    if (!Number.isFinite(exp)) return null;
    return exp - Math.floor(Date.now() / 1000);
  } catch {
    return null;
  }
}

function isRateLimitMessage(msg, status) {
  if (status === 429) return true;
  const s = String(msg || "").toLowerCase();
  return (
    s.includes("request rate limit")
    || s.includes("rate limit")
    || s.includes("over_request_rate_limit")
  );
}

function rateLimitStatePath() {
  return path.join(path.dirname(envPath()), "auth-rate-limit.json");
}

function readRateLimitUntil() {
  try {
    const raw = JSON.parse(fs.readFileSync(rateLimitStatePath(), "utf8"));
    const until = Number(raw?.until || 0);
    return Number.isFinite(until) ? until : 0;
  } catch {
    return 0;
  }
}

function writeRateLimitUntil(untilMs) {
  try {
    fs.mkdirSync(path.dirname(rateLimitStatePath()), { recursive: true });
    fs.writeFileSync(
      rateLimitStatePath(),
      `${JSON.stringify({ until: untilMs, at: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    /* ignore */
  }
}

function markRateLimited(minutes = 45) {
  const until = Date.now() + minutes * 60_000;
  writeRateLimitUntil(until);
  return until;
}

export function getAuthRateLimitUntil() {
  return readRateLimitUntil();
}

export function getAuthRateLimitMinutesLeft() {
  const until = readRateLimitUntil();
  if (until <= Date.now()) return 0;
  return Math.max(1, Math.ceil((until - Date.now()) / 60_000));
}

function rateLimitError() {
  const mins = getAuthRateLimitMinutesLeft() || 1;
  const err = new Error(
    `Auth rate limit ενεργό — το Gov Sync περιμένει ~${mins} λεπτά πριν ξαναδοκιμάσει σύνδεση.`,
  );
  err.code = "AUTH_RATE_LIMIT";
  return err;
}

async function refreshWithToken(url, anon, refresh) {
  const res = await fetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: {
      apikey: anon,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ refresh_token: refresh }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error_description || data?.msg || data?.error || `HTTP ${res.status}`;
    const err = new Error(String(msg));
    if (isRateLimitMessage(msg, res.status)) {
      err.code = "AUTH_RATE_LIMIT";
      markRateLimited(45);
    }
    throw err;
  }
  const access = String(data.access_token || "").trim();
  const nextRefresh = String(data.refresh_token || refresh).trim();
  if (!access) throw new Error("κενό access_token από refresh");
  return { access, refresh: nextRefresh, userId: String(data.user?.id || "").trim() };
}

async function loginWithPassword(url, anon, email, password) {
  const res = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: {
      apikey: anon,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error_description || data?.msg || data?.error || `HTTP ${res.status}`;
    const err = new Error(String(msg));
    if (isRateLimitMessage(msg, res.status)) {
      err.code = "AUTH_RATE_LIMIT";
      markRateLimited(45);
    }
    throw err;
  }
  const access = String(data.access_token || "").trim();
  const refresh = String(data.refresh_token || "").trim();
  const userId = String(data.user?.id || "").trim();
  if (!access) throw new Error("κενό access_token από password login");
  return { access, refresh, userId };
}

/**
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<boolean>} true αν ανανεώθηκε / ήταν ήδη έγκυρο
 */
export async function refreshDriveManagerSessionIfNeeded(opts = {}) {
  const force = !!opts.force;
  const env = parseEnvFile(envPath());
  const refresh = String(env.SUPABASE_REFRESH_TOKEN || process.env.SUPABASE_REFRESH_TOKEN || "").trim();
  const access = String(
    env.SUPABASE_ACCESS_TOKEN
    || process.env.SUPABASE_ACCESS_TOKEN
    || config.supabaseKey
    || "",
  ).trim();
  const anon = String(env.SUPABASE_ANON_KEY || config.supabaseAnonKey || "").trim();
  const url = String(env.SUPABASE_URL || config.supabaseUrl || "").replace(/\/$/, "");
  const email = String(process.env.DM_EMAIL || env.DM_EMAIL || config.dmEmail || "").trim().toLowerCase();
  const password = String(process.env.DM_PASSWORD || env.DM_PASSWORD || "");

  if (!url || !anon) {
    console.warn("[auth] λείπει SUPABASE_URL / ANON_KEY");
    return false;
  }

  const ttl = jwtExpiresInSec(access);
  const rateUntil = readRateLimitUntil();
  const rateLimited = rateUntil > Date.now();
  // Ανανέωση αν έληξε ή λήγει σε < 10 λεπτά
  const needsRefresh = force || ttl == null || ttl < 600;
  if (!needsRefresh) {
    if (access && config.supabaseKey !== access) config.supabaseKey = access;
    return true;
  }

  // Σε rate limit: μην χτυπάμε Auth. Αν το JWT ζει ακόμα, συνέχισε ήσυχα.
  if (rateLimited) {
    if (access && ttl != null && ttl > 60) {
      config.supabaseKey = access;
      console.warn(
        `[auth] rate limit ενεργό (~${getAuthRateLimitMinutesLeft()}λ) — συνέχεια με υπάρχον JWT (λήγει σε ${ttl}δ)`,
      );
      return true;
    }
    throw rateLimitError();
  }

  if (refresh) {
    try {
      const session = await refreshWithToken(url, anon, refresh);
      applySession(session.access, session.refresh, session.userId);
      writeRateLimitUntil(0);
      console.log("[auth] DriveManager session ανανεώθηκε (refresh_token)");
      return true;
    } catch (err) {
      console.warn(`[auth] refresh_token απέτυχε: ${err?.message || err}`);
      if (err?.code === "AUTH_RATE_LIMIT") {
        if (access && ttl != null && ttl > 60) {
          config.supabaseKey = access;
          console.warn(`[auth] rate limit — συνέχεια με υπάρχον JWT (λήγει σε ${ttl}δ)`);
          return true;
        }
        throw err;
      }
    }
  } else {
    console.warn("[auth] λείπει SUPABASE_REFRESH_TOKEN");
  }

  let passwordErr = "";
  if (email && password) {
    try {
      const session = await loginWithPassword(url, anon, email, password);
      applySession(session.access, session.refresh, session.userId);
      writeRateLimitUntil(0);
      console.log("[auth] DriveManager session ανανεώθηκε (password)");
      return true;
    } catch (err) {
      passwordErr = String(err?.message || err);
      console.warn(`[auth] password login απέτυχε: ${passwordErr}`);
      if (err?.code === "AUTH_RATE_LIMIT") {
        if (access && ttl != null && ttl > 60) {
          config.supabaseKey = access;
          console.warn(`[auth] rate limit — συνέχεια με υπάρχον JWT (λήγει σε ${ttl}δ)`);
          return true;
        }
        throw err;
      }
    }
  } else if (email && !password) {
    console.warn("[auth] υπάρχει DM_EMAIL αλλά όχι DM_PASSWORD — χρειάζεται νέα Σύνδεση DriveManager");
  }

  if (ttl != null && ttl > 30) {
    // Ακόμα λίγο έγκυρο — προσπάθησε με αυτό
    if (access) config.supabaseKey = access;
    return true;
  }

  throw new Error(
    passwordErr
      ? `Αποτυχία σύνδεσης DriveManager (${email}): ${passwordErr}`
      : "Η σύνδεση DriveManager έληξε (άκυρο refresh token). "
        + "Στο παράθυρο Gov Sync βάλε email + κωδικό σχολής και πάτα «Σύνδεση DriveManager», μετά Sync τώρα.",
  );
}
