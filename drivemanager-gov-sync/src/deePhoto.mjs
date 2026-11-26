/**
 * Εξαγωγή πορτρέτου μαθητή από PDF ΔΕΕ (embedded JPEG/PNG) χωρίς pdf.js.
 * Τα ψηφιακά ΔΕΕ του Gov σχεδόν πάντα έχουν JPEG stream.
 */

function jpegDimensions(buf) {
  // SOF0/SOF2: FF C0 / FF C2
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const len = (buf[i + 2] << 8) | buf[i + 3];
    if (marker >= 0xc0 && marker <= 0xc3) {
      const h = (buf[i + 5] << 8) | buf[i + 6];
      const w = (buf[i + 7] << 8) | buf[i + 8];
      return { w, h };
    }
    if (len < 2) break;
    i += 2 + len;
  }
  return { w: 0, h: 0 };
}

function pngDimensions(buf) {
  // IHDR after 8-byte signature
  if (buf.length < 24) return { w: 0, h: 0 };
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  return { w, h };
}

function scoreImage(bytes, kind) {
  const dim = kind === "png" ? pngDimensions(bytes) : jpegDimensions(bytes);
  const w = dim.w || 0;
  const h = dim.h || 0;
  if (w < 40 || h < 50) return 0;
  const aspect = w / h;
  const portraitBonus = aspect >= 0.55 && aspect <= 1.25 ? 1.6 : 1;
  // Αποκλείει πολύ πλατιά (λογότυπα / γραμμές)
  if (aspect > 2.2 || aspect < 0.35) return w * h * 0.2;
  return w * h * portraitBonus;
}

function collectJpeg(buf) {
  const out = [];
  for (let i = 0; i < buf.length - 1; i += 1) {
    if (buf[i] !== 0xff || buf[i + 1] !== 0xd8) continue;
    for (let j = i + 2; j < buf.length - 1; j += 1) {
      if (buf[j] === 0xff && buf[j + 1] === 0xd9) {
        const slice = buf.subarray(i, j + 2);
        if (slice.length >= 2500) out.push({ kind: "jpeg", bytes: slice });
        i = j + 1;
        break;
      }
    }
  }
  return out;
}

function collectPng(buf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const out = [];
  let start = 0;
  while (start < buf.length) {
    const i = buf.indexOf(sig, start);
    if (i < 0) break;
    // scan IEND
    const iend = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    const end = buf.indexOf(iend, i + 8);
    if (end < 0) break;
    const slice = buf.subarray(i, end + 8);
    if (slice.length >= 2500) out.push({ kind: "png", bytes: slice });
    start = end + 8;
  }
  return out;
}

/**
 * @param {Buffer|Uint8Array} pdfBuf
 * @returns {null | { base64: string, contentType: string, ext: string, size: number, w: number, h: number }}
 */
export function extractStudentPhotoFromDeePdf(pdfBuf) {
  const buf = Buffer.isBuffer(pdfBuf) ? pdfBuf : Buffer.from(pdfBuf || []);
  if (buf.length < 1000) return null;

  const candidates = [...collectJpeg(buf), ...collectPng(buf)]
    .map((c) => {
      const dim = c.kind === "png" ? pngDimensions(c.bytes) : jpegDimensions(c.bytes);
      return {
        ...c,
        w: dim.w,
        h: dim.h,
        score: scoreImage(c.bytes, c.kind),
      };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score);

  const hit = candidates[0];
  if (!hit) return null;

  const contentType = hit.kind === "png" ? "image/png" : "image/jpeg";
  const ext = hit.kind === "png" ? "png" : "jpg";
  return {
    base64: hit.bytes.toString("base64"),
    contentType,
    ext,
    size: hit.bytes.length,
    w: hit.w,
    h: hit.h,
  };
}
