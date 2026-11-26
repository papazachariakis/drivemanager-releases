import { randomUUID } from "node:crypto";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { config } from "./config.mjs";

let client = null;

function getClient() {
  if (client) return client;
  const accountId = process.env.R2_ACCOUNT_ID || "";
  const accessKey = process.env.R2_ACCESS_KEY_ID || "";
  const secretKey = process.env.R2_SECRET_ACCESS_KEY || "";
  if (!accountId || !accessKey || !secretKey) {
    throw new Error("Λείπουν R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY για ανέβασμα ΔΕΕ/μνημονίων");
  }
  client = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
  });
  return client;
}

function bucket() {
  return process.env.R2_SCHOOL_DOCS_BUCKET || process.env.R2_BUCKET || "";
}

function hasDirectR2() {
  return Boolean(
    process.env.R2_ACCOUNT_ID
      && process.env.R2_ACCESS_KEY_ID
      && process.env.R2_SECRET_ACCESS_KEY
      && bucket(),
  );
}

function schoolDocsApiUrl(query = "") {
  const base = String(
    process.env.DM_API_ORIGIN
      || process.env.VITE_API_ORIGIN
      || "https://app.drivemanager.gr",
  ).replace(/\/$/, "");
  return `${base}/api/school-docs${query ? `?${query}` : ""}`;
}

async function callSchoolDocsApi({ method = "POST", query = "", body = null } = {}) {
  const token = String(config.supabaseKey || "").trim();
  if (!token) {
    throw new Error("Λείπει το token σύνδεσης DriveManager για ανέβασμα ΔΕΕ/μνημονίων");
  }
  const headers = { Authorization: `Bearer ${token}` };
  if (body != null) headers["Content-Type"] = "application/json";
  const res = await fetch(schoolDocsApiUrl(query), {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `school-docs API HTTP ${res.status}`);
  }
  return data;
}

function isMissingKeyError(err) {
  if (!err) return false;
  const name = String(err.name || err.Code || err.code || "");
  if (name === "NoSuchKey" || name === "NotFound" || name === "NoSuchBucket") return true;
  if (err.$metadata?.httpStatusCode === 404) return true;
  return /NoSuchKey|The specified key does not exist/i.test(String(err.message || ""));
}

/**
 * true αν υπάρχει, false αν 404, throw σε σφάλμα δικτύου/auth.
 * ΜΗΝ κάνεις .catch(() => false) πριν από heal — σβήνει σωστά PDF.
 */
export async function schoolDocExists(path) {
  const key = String(path || "").replace(/^\/+/, "");
  if (!key) return false;
  if (config.dryRun) return true; // dry-run: μην θεωρήσεις orphan
  if (!hasDirectR2()) {
    const data = await callSchoolDocsApi({ method: "POST", body: { action: "exists", path: key } });
    return Boolean(data?.exists);
  }
  const b = bucket();
  if (!b) throw new Error("Λείπει R2_SCHOOL_DOCS_BUCKET / R2_BUCKET");
  try {
    await getClient().send(new HeadObjectCommand({ Bucket: b, Key: key }));
    return true;
  } catch (err) {
    if (isMissingKeyError(err)) return false;
    throw err;
  }
}

/**
 * Επανασύνδεση μετά από λάθος heal: βρίσκει το πιο πρόσφατο PDF στο prefix
 * school-docs/{userId}/{kind}/{entityId}/
 * @returns {null | { path, storage, fileName, mimeType, size, uploadedAt, kind }}
 */
export async function findLatestSchoolDoc(kind, entityId) {
  const safeKind = String(kind || "doc").replace(/[^\w-]+/g, "_");
  const safeEntity = String(entityId || "").replace(/[^\w-]+/g, "_");
  if (!safeEntity || !config.schoolUserId) return null;
  if (config.dryRun) return null;
  if (!hasDirectR2()) {
    const data = await callSchoolDocsApi({
      method: "POST",
      body: { action: "find-latest", kind: safeKind, entityId: safeEntity },
    });
    if (!data?.path) return null;
    return {
      path: data.path,
      storage: "r2",
      fileName: data.fileName || data.path.split("/").pop() || `${safeKind}.pdf`,
      mimeType: "application/pdf",
      size: Number(data.size) || 0,
      uploadedAt: data.uploadedAt || new Date().toISOString(),
      kind: safeKind,
    };
  }
  const prefix = `school-docs/${config.schoolUserId}/${safeKind}/${safeEntity}/`;
  const b = bucket();
  if (!b) throw new Error("Λείπει R2_SCHOOL_DOCS_BUCKET / R2_BUCKET");

  const listed = await getClient().send(new ListObjectsV2Command({
    Bucket: b,
    Prefix: prefix,
    MaxKeys: 50,
  }));
  const contents = (listed.Contents || [])
    .filter((o) => o?.Key && /\.pdf$/i.test(o.Key))
    .sort((a, b2) => {
      const ta = a.LastModified ? new Date(a.LastModified).getTime() : 0;
      const tb = b2.LastModified ? new Date(b2.LastModified).getTime() : 0;
      return tb - ta;
    });
  const hit = contents[0];
  if (!hit?.Key) return null;
  return {
    path: hit.Key,
    storage: "r2",
    fileName: hit.Key.split("/").pop() || `${safeKind}.pdf`,
    mimeType: "application/pdf",
    size: Number(hit.Size) || 0,
    uploadedAt: hit.LastModified
      ? new Date(hit.LastModified).toISOString()
      : new Date().toISOString(),
    kind: safeKind,
  };
}

export async function deleteSchoolDoc(path) {
  const key = String(path || "").replace(/^\/+/, "");
  if (!key || config.dryRun) return;
  if (!hasDirectR2()) {
    await callSchoolDocsApi({ method: "DELETE", query: `path=${encodeURIComponent(key)}` }).catch(() => {});
    return;
  }
  const b = bucket();
  if (!b) return;
  try {
    await getClient().send(new DeleteObjectCommand({ Bucket: b, Key: key }));
  } catch (err) {
    if (!isMissingKeyError(err)) throw err;
  }
}

/**
 * @returns {{ path, storage, fileName, mimeType, size, uploadedAt, kind }}
 */
function normalizePdfBufferSource(value) {
  if (value == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === "string") {
    const s = String(value).replace(/^data:[^;]+;base64,/, "");
    if (!s) return Buffer.alloc(0);
    return Buffer.from(s, "base64");
  }
  return Buffer.alloc(0);
}

export async function uploadPdfBase64({ base64, kind, entityId, fileName }) {
  const buf = normalizePdfBufferSource(base64);
  if (!buf.length) throw new Error("Κενό PDF");
  if (buf.length > 3_500_000) throw new Error("PDF πολύ μεγάλο (>3.5MB)");

  const safeKind = String(kind || "doc").replace(/[^\w-]+/g, "_");
  const safeEntity = String(entityId || "x").replace(/[^\w-]+/g, "_");
  const key = `school-docs/${config.schoolUserId}/${safeKind}/${safeEntity}/${randomUUID()}.pdf`;

  if (config.dryRun) {
    console.log(`[dry-run] R2 put ${key} (${buf.length} bytes)`);
    return {
      path: key,
      storage: "r2",
      fileName: fileName || `${safeKind}.pdf`,
      mimeType: "application/pdf",
      size: buf.length,
      uploadedAt: new Date().toISOString(),
      kind: safeKind,
    };
  }

  if (!hasDirectR2()) {
    const data = await callSchoolDocsApi({
      method: "POST",
      body: {
        action: "upload",
        kind: safeKind,
        entityId: safeEntity,
        ext: "pdf",
        contentType: "application/pdf",
        base64: buf.toString("base64"),
      },
    });
    return {
      path: data.path,
      storage: "r2",
      fileName: fileName || `${safeKind}.pdf`,
      mimeType: "application/pdf",
      size: Number(data.size) || buf.length,
      uploadedAt: new Date().toISOString(),
      kind: safeKind,
    };
  }

  const b = bucket();
  if (!b) throw new Error("Λείπει R2_SCHOOL_DOCS_BUCKET");
  await getClient().send(new PutObjectCommand({
    Bucket: b,
    Key: key,
    Body: buf,
    ContentType: "application/pdf",
  }));

  return {
    path: key,
    storage: "r2",
    fileName: fileName || `${safeKind}.pdf`,
    mimeType: "application/pdf",
    size: buf.length,
    uploadedAt: new Date().toISOString(),
    kind: safeKind,
  };
}

/**
 * Ανέβασμα εικόνας (φωτογραφία μαθητή από ΔΕΕ) στο R2.
 * @returns {{ path, storage, fileName, mimeType, size, uploadedAt, kind }}
 */
export async function uploadImageBase64({
  base64,
  kind = "student_photo",
  entityId,
  fileName,
  contentType = "image/jpeg",
  ext = "jpg",
}) {
  const buf = Buffer.from(String(base64 || "").replace(/^data:[^;]+;base64,/, ""), "base64");
  if (!buf.length) throw new Error("Κενή εικόνα");
  if (buf.length > 1_500_000) throw new Error("Εικόνα πολύ μεγάλη (>1.5MB)");

  const safeKind = String(kind || "student_photo").replace(/[^\w-]+/g, "_");
  const safeEntity = String(entityId || "x").replace(/[^\w-]+/g, "_");
  const safeExt = String(ext || "jpg").replace(/[^\w]+/g, "") || "jpg";
  const key = `school-docs/${config.schoolUserId}/${safeKind}/${safeEntity}/${randomUUID()}.${safeExt}`;

  if (config.dryRun) {
    console.log(`[dry-run] R2 put ${key} (${buf.length} bytes)`);
    return {
      path: key,
      storage: "r2",
      fileName: fileName || `${safeKind}.${safeExt}`,
      mimeType: contentType,
      size: buf.length,
      uploadedAt: new Date().toISOString(),
      kind: safeKind,
    };
  }

  if (!hasDirectR2()) {
    const data = await callSchoolDocsApi({
      method: "POST",
      body: {
        action: "upload",
        kind: safeKind,
        entityId: safeEntity,
        ext: safeExt,
        contentType,
        base64: buf.toString("base64"),
      },
    });
    return {
      path: data.path,
      storage: "r2",
      fileName: fileName || `${safeKind}.${safeExt}`,
      mimeType: contentType,
      size: Number(data.size) || buf.length,
      uploadedAt: new Date().toISOString(),
      kind: safeKind,
    };
  }

  const b = bucket();
  if (!b) throw new Error("Λείπει R2_SCHOOL_DOCS_BUCKET");
  await getClient().send(new PutObjectCommand({
    Bucket: b,
    Key: key,
    Body: buf,
    ContentType: contentType,
  }));

  return {
    path: key,
    storage: "r2",
    fileName: fileName || `${safeKind}.${safeExt}`,
    mimeType: contentType,
    size: buf.length,
    uploadedAt: new Date().toISOString(),
    kind: safeKind,
  };
}

/** Κατέβασμα object από R2 ως Buffer. */
export async function downloadSchoolDocBuffer(path) {
  const key = String(path || "").replace(/^\/+/, "");
  if (!key) return null;
  if (config.dryRun) return null;
  if (!hasDirectR2()) {
    const data = await callSchoolDocsApi({ method: "GET", query: `path=${encodeURIComponent(key)}` });
    if (!data?.url) return null;
    const res = await fetch(data.url);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  }
  const b = bucket();
  if (!b) throw new Error("Λείπει R2_SCHOOL_DOCS_BUCKET / R2_BUCKET");
  try {
    const out = await getClient().send(new GetObjectCommand({ Bucket: b, Key: key }));
    return Buffer.from(await out.Body.transformToByteArray());
  } catch (err) {
    if (isMissingKeyError(err)) return null;
    throw err;
  }
}

export function withSchoolDoc(entity, kind, meta) {
  const docs = { ...(entity?.schoolDocs || {}) };
  if (meta) docs[kind] = meta;
  else delete docs[kind];
  const next = { ...entity, schoolDocs: docs };
  if (!Object.keys(docs).length) delete next.schoolDocs;
  return next;
}

export function getSchoolDoc(entity, kind) {
  return entity?.schoolDocs?.[kind] || null;
}

/** Προηγούμενο PDF ΔΕΕ (αποδεικτικό μετά από αλλαγή). */
export const SCHOOL_DOC_DEE_PREVIOUS = "dee_previous";

/**
 * Κράτα το τρέχον PDF ΔΕΕ ως dee_previous πριν ανέβει νέο (αλλαγή κατηγορίας).
 * Δεν διαγράφει το αρχείο από το R2.
 */
export function archiveEnrollmentDeePdf(enrollment, extra = {}) {
  if (!enrollment) return enrollment;
  const cur = getSchoolDoc(enrollment, "dee");
  if (!cur?.path) return enrollment;
  const archiveMeta = {
    ...cur,
    archivedAt: new Date().toISOString(),
    category: enrollment.category || "",
    deeNumber: enrollment.dee?.number || "",
    deeIssueDate: enrollment.dee?.issueDate || "",
    deeCreatedAt: enrollment.dee?.createdAt || "",
    reason: extra.reason || "dee-change",
    ...extra,
  };
  let next = withSchoolDoc(enrollment, SCHOOL_DOC_DEE_PREVIOUS, archiveMeta);
  const proofs = Array.isArray(next.schoolDocs?.dee_proofs) ? [...next.schoolDocs.dee_proofs] : [];
  const prevPrev = getSchoolDoc(enrollment, SCHOOL_DOC_DEE_PREVIOUS);
  if (prevPrev?.path && prevPrev.path !== cur.path) proofs.push({ ...prevPrev });
  proofs.push(archiveMeta);
  next = {
    ...next,
    schoolDocs: {
      ...(next.schoolDocs || {}),
      dee_proofs: proofs.slice(-8),
    },
  };
  return next;
}

export function protectedDeeArchivePaths(enrollment) {
  const out = new Set();
  const prev = getSchoolDoc(enrollment, SCHOOL_DOC_DEE_PREVIOUS);
  if (prev?.path) out.add(prev.path);
  for (const p of enrollment?.schoolDocs?.dee_proofs || []) {
    if (p?.path) out.add(p.path);
  }
  return out;
}

export function studentHasStoredPhoto(student) {
  if (!student) return false;
  if (student.photoPath) return true;
  return !!getSchoolDoc(student, "student_photo")?.path;
}
