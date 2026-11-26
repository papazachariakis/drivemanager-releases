import { config } from "./config.mjs";
import { refreshDriveManagerSessionIfNeeded } from "./authRefresh.mjs";

async function rest(pathname, { method = "GET", body, prefer, _retried } = {}) {
  const url = `${config.supabaseUrl}/rest/v1/${pathname}`;
  const isRpc = String(pathname || "").startsWith("rpc/");
  const headers = {
    apikey: config.supabaseAnonKey || config.supabaseKey,
    Authorization: `Bearer ${config.supabaseKey}`,
    "Content-Type": "application/json",
    Prefer: prefer
      || (method === "PATCH" || isRpc ? "return=representation" : "return=minimal"),
  };
  const res = await fetch(url, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const expired = res.status === 401 || /jwt expired|PGRST303/i.test(text);
    if (expired && !_retried) {
      await refreshDriveManagerSessionIfNeeded({ force: true });
      return rest(pathname, { method, body, _retried: true });
    }
    throw new Error(`Supabase ${method} ${pathname}: ${res.status} ${text.slice(0, 400)}`);
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function unwrap(row) {
  if (!row) return null;
  const data = row.data && typeof row.data === "object" ? row.data : {};
  return { ...data, id: row.id, _userId: row.user_id };
}

/** Χωρίς base64 φωτογραφίες μαθητών — λιγότερο egress στο Gov Sync. */
function stripStudentPhoto(row) {
  if (!row || typeof row !== "object") return row;
  if (!("photo" in row)) return row;
  return { ...row, photo: "" };
}

async function loadStudentsLite(uid) {
  try {
    const rows = await rest("rpc/get_my_students_lite", { method: "POST", body: {} });
    if (Array.isArray(rows)) {
      return rows.map((r) => stripStudentPhoto(unwrap(r)));
    }
  } catch {
    /* fallback κάτω */
  }
  const students = await rest(`students?user_id=eq.${uid}&select=id,user_id,data&order=created_at.asc`);
  return (students || []).map((r) => stripStudentPhoto(unwrap(r)));
}

/** Φορτώνει exams / enrollments / students για τη σχολή. */
export async function loadSchoolState() {
  const uid = encodeURIComponent(config.schoolUserId);
  const [exams, enrollments, students] = await Promise.all([
    rest(`exams?user_id=eq.${uid}&select=id,user_id,data&order=created_at.asc`),
    rest(`enrollments?user_id=eq.${uid}&select=id,user_id,data&order=created_at.asc`),
    loadStudentsLite(uid),
  ]);
  return {
    exams: (exams || []).map(unwrap),
    enrollments: (enrollments || []).map(unwrap),
    students,
  };
}

export async function patchExamResult(examId, nextData) {
  const { id: _drop, _userId, ...data } = nextData;
  return rest(`exams?id=eq.${encodeURIComponent(examId)}`, {
    method: "PATCH",
    body: { data },
  });
}
