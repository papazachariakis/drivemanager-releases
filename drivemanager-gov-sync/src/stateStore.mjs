import { randomUUID } from "node:crypto";
import { config } from "./config.mjs";
import { loadSchoolState } from "./db.mjs";

function stripMeta(row) {
  if (!row || typeof row !== "object") return row;
  const { _userId, _rowId, ...rest } = row;
  return rest;
}

async function rest(pathname, { method = "GET", body, prefer } = {}) {
  const url = `${config.supabaseUrl}/rest/v1/${pathname}`;
  const headers = {
    apikey: config.supabaseAnonKey || config.supabaseKey,
    Authorization: `Bearer ${config.supabaseKey}`,
    "Content-Type": "application/json",
    Prefer: prefer || (method === "POST" ? "return=representation" : "return=minimal"),
  };
  const res = await fetch(url, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${pathname}: ${res.status} ${text.slice(0, 500)}`);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Mutable state + update(fn) όπως στο React Desktop, με flush στο Supabase.
 */
export async function createStateStore() {
  const loaded = await loadSchoolState();
  // instructors / vehicles χρειάζονται για πρακτικές
  const uid = encodeURIComponent(config.schoolUserId);
  const [instructors, vehicles, theoryExams] = await Promise.all([
    rest(`instructors?user_id=eq.${uid}&select=id,user_id,data`).catch(() => []),
    rest(`vehicles?user_id=eq.${uid}&select=id,user_id,data`).catch(() => []),
    rest(`theory_exams?user_id=eq.${uid}&select=id,user_id,data`).catch(() => []),
  ]);
  const unwrap = (row) => {
    const data = row?.data && typeof row.data === "object" ? row.data : {};
    return { ...data, id: row.id, _userId: row.user_id };
  };

  const state = {
    ...loaded,
    theoryExams: (theoryExams || []).map(unwrap),
    instructors: (instructors || []).map(unwrap),
    vehicles: (vehicles || []).map(unwrap),
  };

  const known = {
    students: new Set((state.students || []).map((r) => r.id)),
    enrollments: new Set((state.enrollments || []).map((r) => r.id)),
    exams: new Set((state.exams || []).map((r) => r.id)),
    theoryExams: new Set((state.theoryExams || []).map((r) => r.id)),
  };
  const dirty = {
    students: new Set(),
    enrollments: new Set(),
    exams: new Set(),
    theoryExams: new Set(),
  };

  function markDirty(table, id) {
    if (id) dirty[table].add(id);
  }

  function update(fn) {
    const before = {
      students: new Map((state.students || []).map((r) => [r.id, JSON.stringify(stripMeta(r))])),
      enrollments: new Map((state.enrollments || []).map((r) => [r.id, JSON.stringify(stripMeta(r))])),
      exams: new Map((state.exams || []).map((r) => [r.id, JSON.stringify(stripMeta(r))])),
      theoryExams: new Map((state.theoryExams || []).map((r) => [r.id, JSON.stringify(stripMeta(r))])),
    };
    fn(state);
    for (const table of Object.keys(dirty)) {
      for (const row of state[table] || []) {
        const prev = before[table].get(row.id);
        const now = JSON.stringify(stripMeta(row));
        if (prev !== now) markDirty(table, row.id);
      }
    }
  }

  async function flushTable(stateKey, apiTable) {
    const ids = [...dirty[stateKey]];
    if (!ids.length) return 0;
    let n = 0;
    for (const id of ids) {
      const row = (state[stateKey] || []).find((r) => r.id === id);
      if (!row) continue;
      const data = stripMeta(row);
      if (config.dryRun) {
        console.log(`[dry-run] ${apiTable} ${known[stateKey].has(id) ? "PATCH" : "POST"} ${id}`);
        n += 1;
        continue;
      }
      if (known[stateKey].has(id)) {
        await rest(`${apiTable}?id=eq.${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: { data },
        });
      } else {
        await rest(apiTable, {
          method: "POST",
          body: { id, user_id: config.schoolUserId, data },
        });
        known[stateKey].add(id);
      }
      n += 1;
    }
    dirty[stateKey].clear();
    return n;
  }

  async function flush() {
    return {
      students: await flushTable("students", "students"),
      enrollments: await flushTable("enrollments", "enrollments"),
      exams: await flushTable("exams", "exams"),
      theoryExams: await flushTable("theoryExams", "theory_exams"),
    };
  }

  return { state, update, flush, generateId: () => randomUUID() };
}

export function todayLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
