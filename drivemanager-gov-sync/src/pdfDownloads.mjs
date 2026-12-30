import {
  capturePdfAfter,
  navigateGov,
  clickGovTab,
  scrapeCandidateProfile,
  maximizeRowsPerPage,
  readPaginatorState,
  clickPaginatorNext,
} from "./govBrowser.mjs";
import { readPdfTextFromBuffer } from "./signedDeeImport.mjs";

async function rejectIfBlankMnemonicPdf(res) {
  if (!res?.ok || !res.base64) return res;
  try {
    const buf = Buffer.from(res.base64, "base64");
    const text = await readPdfTextFromBuffer(buf).catch(() => "");
    if (String(text || "").trim().length < 25 && buf.length < 25000) {
      return { ok: false, error: "Κενό PDF μνημονίου από gov.gr — θα ξαναπροσπαθήσει στο επόμενο sync" };
    }
  } catch { /* ignore check error */ }
  return res;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PRACTICE_URL = "https://drivers-vehicles.services.gov.gr/driving-school/candidates/practice";

async function gotoPractice(page) {
  await navigateGov(page, PRACTICE_URL);
  await sleep(1000);
  await clickGovTab(page, "Πρακτικές").catch(() => null);
  await sleep(800);
}

/** Εύρεση / κλικ «Προβολή» στη λίστα πρακτικών (όπως Desktop). */
async function clickMnemonicOnPracticeList(page, { afm, examDate, category, fullName, rowIndex, click = true } = {}) {
  return page.evaluate(({ a, d, c, n, idx, doClick }) => {
    function fold(s) {
      return String(s || "").replace(/\s+/g, " ").trim().toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    }
    function parseRowDate(text) {
      const withTime = text.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})\s+[\d]{1,2}[:.][\d]{2}/);
      const m = withTime || text.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
      if (!m) return "";
      let y = Number(m[3]);
      if (y < 100) y += 2000;
      return `${y}-${String(Number(m[2])).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}`;
    }
    function toGreekDate(iso) {
      const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!m) return "";
      return `${Number(m[3])}/${Number(m[2])}/${m[1]}`;
    }
    function absHref(el) {
      if (!el) return "";
      const aEl = (el.tagName === "A" ? el : null) || el.querySelector?.("a[href]") || el;
      let raw = String(
        (aEl !== el ? aEl.href || aEl.getAttribute?.("href") : "")
        || el.getAttribute?.("href")
        || el.getAttribute?.("ng-reflect-router-link")
        || el.getAttribute?.("data-href")
        || "",
      ).trim();
      if (!raw || raw === "#" || /^javascript:/i.test(raw)) return "";
      try { return new URL(raw, location.href).href; } catch { return raw; }
    }
    function findProv(tr, mnCol) {
      const cells = Array.from(tr.querySelectorAll("td, [role='cell']"));
      let el = null;
      if (mnCol >= 0 && cells[mnCol]) {
        el = cells[mnCol].querySelector("a, button, [role='button'], .p-button");
        if (!el && /προβολη|μνημον/i.test(fold(cells[mnCol].innerText || ""))) el = cells[mnCol];
        if (!el && cells[mnCol].querySelector("i, svg, [class*='icon']")) {
          el = cells[mnCol].querySelector("i, svg, [class*='icon']").closest("button, a") || cells[mnCol];
        }
      }
      if (!el) {
        el = Array.from(tr.querySelectorAll("a, button, [role='button'], .p-button")).find((e) =>
          /προβολη|μνημον|memorand/i.test(fold(e.innerText || e.getAttribute("aria-label") || e.title || "")),
        );
      }
      return el;
    }
    function clickElement(el) {
      if (!el) return;
      try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}
      try {
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
        el.click();
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      } catch {
        el.click();
      }
    }

    const wantAfm = String(a || "").replace(/\D/g, "");
    const wantIso = String(d || "").slice(0, 10);
    const wantDate = toGreekDate(wantIso);
    const wantCat = fold(c);
    const wantName = fold(n);
    const wantTokens = wantName.split(/[\s,.-]+/).filter((t) => t.length >= 3);
    const wantIdx = Number.isFinite(Number(idx)) ? Number(idx) : -1;

    const tables = Array.from(document.querySelectorAll("table, .p-datatable-table, [role='table']"));
    const candidates = [];
    for (const table of tables) {
      const headers = Array.from(table.querySelectorAll("thead th, tr th, [role='columnheader']"))
        .map((h) => fold(h.innerText));
      const mnCol = headers.findIndex((h) => /μνημον|memorand/.test(h));
      const bodyRows = Array.from(table.querySelectorAll("tbody tr, [role='row']"))
        .filter((tr) => tr.querySelector("td, [role='cell']"));
      bodyRows.forEach((tr, i) => {
        const text = tr.innerText || "";
        const digits = text.replace(/\D/g, "");
        const ftext = fold(text);
        const el = findProv(tr, mnCol);
        if (!el) return;
        const rowIso = parseRowDate(text);
        const matchAfm = wantAfm && digits.includes(wantAfm);
        const matchTokens = wantTokens.length >= 2 && wantTokens.every((t) => ftext.includes(t));
        const matchName = matchTokens
          || (wantName.length >= 4 && ftext.includes(wantName.slice(0, Math.min(12, wantName.length))))
          || (wantTokens.length > 0 && wantTokens.some((t) => t.length >= 4 && ftext.includes(t)));
        const matchIdx = wantIdx >= 0 && i === wantIdx;
        const exactDate = (wantDate && text.includes(wantDate))
          || (wantIso && (text.includes(wantIso) || rowIso === wantIso));
        const catOk = !wantCat || ftext.includes(wantCat);
        if (!matchAfm && !matchName && !matchIdx) return;
        candidates.push({
          el, idx: i, rowIso, exactDate, catOk, matchAfm, matchTokens, matchName,
          href: absHref(el),
        });
      });
    }
    if (!candidates.length) {
      return { ok: false, error: "Δεν βρέθηκε γραμμή με «Προβολή» στη λίστα πρακτικών" };
    }
    candidates.sort((x, y) => {
      if (x.matchAfm !== y.matchAfm) return x.matchAfm ? -1 : 1;
      if (x.matchTokens !== y.matchTokens) return x.matchTokens ? -1 : 1;
      if (x.exactDate !== y.exactDate) return x.exactDate ? -1 : 1;
      if (x.catOk !== y.catOk) return x.catOk ? -1 : 1;
      return y.idx - x.idx;
    });
    const pick = candidates[0];
    if (doClick) {
      try { clickElement(pick.el); } catch (e) { return { ok: false, error: e?.message || String(e) }; }
    }
    return {
      ok: true,
      via: "practice-list",
      href: pick.href || "",
      matchedDate: pick.rowIso || "",
      exact: !!pick.exactDate,
    };
  }, {
    a: afm,
    d: examDate,
    c: category,
    n: fullName,
    idx: rowIndex,
    doClick: click,
  });
}

/** Εύρεση / κλικ «Προβολή» στην καρτέλα μαθητή. */
async function clickMnemonicOnDetailPage(page, { examDate, category, click = true } = {}) {
  return page.evaluate(({ d, c, doClick }) => {
    function fold(s) {
      return String(s || "").replace(/\s+/g, " ").trim().toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    }
    function parseRowDate(text) {
      const withTime = text.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})\s+[\d]{1,2}[:.][\d]{2}/);
      const m = withTime || text.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
      if (!m) return "";
      let y = Number(m[3]);
      if (y < 100) y += 2000;
      return `${y}-${String(Number(m[2])).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}`;
    }
    function toGreekDate(iso) {
      const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!m) return "";
      return `${Number(m[3])}/${Number(m[2])}/${m[1]}`;
    }
    function findProv(tr, mnCol) {
      const cells = Array.from(tr.querySelectorAll("td, [role='cell']"));
      let el = null;
      if (mnCol >= 0 && cells[mnCol]) {
        el = cells[mnCol].querySelector("a, button, [role='button'], .p-button");
        if (!el && /προβολη|μνημον/i.test(fold(cells[mnCol].innerText || ""))) el = cells[mnCol];
        if (!el && cells[mnCol].querySelector("i, svg, [class*='icon']")) {
          el = cells[mnCol].querySelector("i, svg, [class*='icon']").closest("button, a") || cells[mnCol];
        }
      }
      if (!el) {
        el = Array.from(tr.querySelectorAll("a, button, [role='button'], .p-button")).find((e) =>
          /προβολη|μνημον|memorand/i.test(fold(e.innerText || e.getAttribute("aria-label") || e.title || "")),
        );
      }
      return el;
    }
    function clickElement(el) {
      if (!el) return;
      try { el.scrollIntoView({ block: "center", inline: "center" }); } catch {}
      try {
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
        el.click();
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      } catch {
        el.click();
      }
    }
    function absHref(el) {
      if (!el) return "";
      const aEl = (el.tagName === "A" ? el : null) || el.querySelector?.("a[href]") || el;
      let raw = String(
        (aEl !== el ? aEl.href || aEl.getAttribute?.("href") : "")
        || el.getAttribute?.("href")
        || el.getAttribute?.("data-href")
        || "",
      ).trim();
      if (!raw || raw === "#" || /^javascript:/i.test(raw)) return "";
      try { return new URL(raw, location.href).href; } catch { return raw; }
    }

    const wantIso = String(d || "").slice(0, 10);
    const wantDate = toGreekDate(wantIso);
    const wantCat = fold(c);
    const tables = Array.from(document.querySelectorAll("table, .p-datatable-table, [role='table']"));
    const candidates = [];
    for (const table of tables) {
      const headers = Array.from(table.querySelectorAll("thead th, tr th, [role='columnheader']"))
        .map((h) => fold(h.innerText));
      const blobH = headers.join(" ");
      const sectionText = fold(table.closest("section, .card, .p-card, div")?.innerText?.slice(0, 200) || "");
      if (!/μνημον|memorand/.test(blobH) && !/πρακτικ/.test(`${blobH} ${sectionText}`)) continue;
      const mnCol = headers.findIndex((h) => /μνημον|memorand/.test(h));
      const bodyRows = Array.from(table.querySelectorAll("tbody tr, [role='row']"))
        .filter((tr) => tr.querySelector("td, [role='cell']"));
      bodyRows.forEach((tr, idx) => {
        const text = tr.innerText || "";
        const ftext = fold(text);
        const el = findProv(tr, mnCol);
        const rowIso = parseRowDate(text);
        const exactDate = (wantDate && text.includes(wantDate))
          || (wantIso && (text.includes(wantIso) || rowIso === wantIso));
        const catOk = !wantCat || ftext.includes(wantCat);
        candidates.push({ el, idx, rowIso, exactDate, catOk, hasProv: !!el, href: absHref(el) });
      });
    }
    if (!candidates.length) {
      return { ok: false, error: "Δεν βρέθηκε πίνακας πρακτικών στην καρτέλα μαθητή" };
    }
    let best = candidates.filter((x) => x.exactDate && x.hasProv);
    if (!best.length) {
      const exactNoProv = candidates.filter((x) => x.exactDate);
      if (exactNoProv.length) {
        return { ok: false, error: `Στην καρτέλα υπάρχει η εξέταση ${wantDate || wantIso} αλλά χωρίς «Προβολή» μνημονίου` };
      }
    }
    if (!best.length && wantCat) best = candidates.filter((x) => x.hasProv && x.catOk);
    if (!best.length) best = candidates.filter((x) => x.hasProv);
    if (!best.length) {
      return { ok: false, error: "Δεν υπάρχει καμία «Προβολή» μνημονίου στην καρτέλα μαθητή" };
    }
    best.sort((x, y) => {
      if (x.exactDate !== y.exactDate) return x.exactDate ? -1 : 1;
      if (x.catOk !== y.catOk) return x.catOk ? -1 : 1;
      return y.idx - x.idx;
    });
    const pick = best[0];
    if (doClick) {
      try { clickElement(pick.el); } catch (e) { return { ok: false, error: e?.message || String(e) }; }
    }
    return { ok: true, via: "detail", href: pick.href || "", matchedDate: pick.rowIso || "" };
  }, { d: examDate, c: category, doClick: click });
}

/** Λήψη μνημονίου PDF από λίστα πρακτικών ή καρτέλα (Προβολή). */
export async function downloadMnemonicPdf(page, item) {
  const afm = String(item.afm || "").replace(/\D/g, "");
  const examDate = String(item.examDate || item.exam?.date || "").slice(0, 10);
  const category = String(item.category || item.exam?.category || "");
  const fullName = String(item.fullName || "").trim();
  const rowIndex = item.rowIndex;

  if (item.mnemonicUrl && /^https?:/i.test(item.mnemonicUrl) && /\.pdf/i.test(item.mnemonicUrl)) {
    try {
      const res = await page.request.get(item.mnemonicUrl);
      const buf = Buffer.from(await res.body());
      if (buf.length > 500 && buf[0] === 0x25) {
        return { ok: true, base64: buf.toString("base64"), filename: "mnimonio.pdf" };
      }
    } catch { /* fall through */ }
  }

  await gotoPractice(page);
  await maximizeRowsPerPage(page).catch(() => null);
  await sleep(1000);

  let lastListError = "";
  const MAX_PRACTICE_PAGES = 10;
  for (let p = 0; p < MAX_PRACTICE_PAGES; p += 1) {
    const foundList = await clickMnemonicOnPracticeList(page, {
      afm, examDate, category, fullName, rowIndex: p === 0 ? rowIndex : -1, click: false,
    });
    if (foundList?.ok) {
      if (foundList.href && /\.pdf(\?|$)/i.test(foundList.href)) {
        try {
          const res = await page.request.get(foundList.href);
          const buf = Buffer.from(await res.body());
          if (buf.length > 500 && buf[0] === 0x25) {
            return { ok: true, base64: buf.toString("base64"), filename: "mnimonio.pdf", via: "href" };
          }
        } catch { /* fall through to click */ }
      }

      const clicked = await capturePdfAfter(page, async () => {
        const r = await clickMnemonicOnPracticeList(page, {
          afm, examDate, category, fullName, rowIndex: p === 0 ? rowIndex : -1, click: true,
        });
        if (!r?.ok) throw new Error(r?.error || "mnemonic list click failed");
      }, 22000);
      if (clicked.ok) {
        clicked.filename = "mnimonio.pdf";
        return rejectIfBlankMnemonicPdf(clicked);
      }
    } else {
      lastListError = foundList?.error || lastListError;
    }

    const pState = await readPaginatorState(page).catch(() => null);
    if (!pState?.hasNext) break;
    const nextRes = await clickPaginatorNext(page).catch(() => null);
    if (!nextRes?.ok) break;
    await sleep(1200);
  }

  // Fallback: καρτέλα μαθητή → Προβολή
  const opened = await scrapeCandidateProfile(page, {
    afm,
    fullName,
    fullNameLatin: fullName,
    stayOnProfile: true,
    allowExtension: true,
  });
  if (!opened?.ok) {
    return {
      ok: false,
      error: opened?.error || lastListError || "Δεν βρέθηκε Προβολή μνημονίου",
    };
  }

  const foundDetail = await clickMnemonicOnDetailPage(page, { examDate, category, click: false });
  if (foundDetail?.ok && foundDetail.href && /\.pdf(\?|$)/i.test(foundDetail.href)) {
    try {
      const res = await page.request.get(foundDetail.href);
      const buf = Buffer.from(await res.body());
      if (buf.length > 500 && buf[0] === 0x25) {
        return { ok: true, base64: buf.toString("base64"), filename: "mnimonio.pdf", via: "detail-href" };
      }
    } catch { /* click */ }
  }
  if (!foundDetail?.ok) {
    return { ok: false, error: foundDetail?.error || lastListError || "Δεν βρέθηκε Προβολή μνημονίου" };
  }

  const clicked = await capturePdfAfter(page, async () => {
    const r = await clickMnemonicOnDetailPage(page, { examDate, category, click: true });
    if (!r?.ok) throw new Error(r?.error || "mnemonic detail click failed");
  }, 22000);
  if (clicked.ok) clicked.filename = "mnimonio.pdf";
  return clicked.ok ? rejectIfBlankMnemonicPdf(clicked) : { ok: false, error: clicked.error || "Δεν συνελήφθη PDF μνημονίου" };
}

/** Εύρεση κουμπιού ψηφιακού ΔΕΕ — χωρίς generic «pdf/λήψη» (αποφεύγει 25s hang). */
function deeButtonScript() {
  return () => {
    function fold(s) {
      return String(s || "").replace(/\s+/g, " ").trim().toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    }
    const nodes = Array.from(document.querySelectorAll("a, button, [role='button'], .p-button"));
    const scored = nodes.map((el) => {
      const t = fold(el.innerText || el.getAttribute("aria-label") || el.title || "");
      let score = 0;
      if (/ψηφιακ/.test(t) && /υπογεγρ|δελτι/.test(t)) score += 10;
      if (/δελτι/.test(t) && /εκπαιδ/.test(t) && /ληψη|προβολ|pdf|εκτυπ/.test(t)) score += 6;
      if (/υπογεγραμμεν/.test(t)) score += 5;
      if (/μνημον|πρακτικη εξετ/.test(t)) score -= 6;
      return { el, score, t };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
    if (!scored[0]) return { ok: false, error: "Δεν βρέθηκε κουμπί ψηφιακού ΔΕΕ" };
    const el = scored[0].el;
    const raw = String(el.href || el.getAttribute("href") || "").trim();
    let href = "";
    if (raw && raw !== "#" && !/^javascript:/i.test(raw)) {
      try { href = new URL(raw, location.href).href; } catch { href = raw; }
    }
    return { ok: true, text: scored[0].t, href };
  };
}

/** Σελίδα dilosi.services.gov.gr/show/… → Αποθήκευση PDF. */
async function downloadPdfFromDilosi(page, dilosiUrl) {
  const context = page.context();
  const dilosiPage = await context.newPage();
  try {
    await dilosiPage.goto(dilosiUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(1500);
    // Cookies banner
    await dilosiPage.evaluate(() => {
      function fold(s) {
        return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      }
      const btn = Array.from(document.querySelectorAll("button, a, [role='button']")).find((el) => {
        const t = fold(el.innerText || "");
        return /ενημερωθηκ|αποδεχ|συμφωνω|ok/.test(t);
      });
      if (btn) btn.click();
    }).catch(() => {});
    await sleep(800);

    const saveHref = await dilosiPage.evaluate(() => {
      function fold(s) {
        return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      }
      const nodes = Array.from(document.querySelectorAll("a, button, [role='button']"));
      for (const el of nodes) {
        const t = fold(el.innerText || el.getAttribute("aria-label") || "");
        const href = String(el.href || el.getAttribute("href") || "").trim();
        if (/αποθηκευσ|ληψη|download/.test(t) && /pdf-download|declaration-download|\.pdf/i.test(href)) {
          try { return new URL(href, location.href).href; } catch { return href; }
        }
        if (/pdf-download|declaration-downloads/i.test(href)) {
          try { return new URL(href, location.href).href; } catch { return href; }
        }
      }
      // fallback: οποιοδήποτε pdf-download στο DOM
      const a = Array.from(document.querySelectorAll("a[href]")).find((el) =>
        /pdf-download|declaration-downloads/i.test(el.getAttribute("href") || ""),
      );
      if (a) {
        try { return new URL(a.href, location.href).href; } catch { return a.href; }
      }
      return "";
    });

    if (saveHref) {
      const res = await dilosiPage.request.get(saveHref);
      const buf = Buffer.from(await res.body());
      if (buf.length > 500 && buf[0] === 0x25) {
        return { ok: true, base64: buf.toString("base64"), filename: "dee.pdf", via: "dilosi-api" };
      }
    }

    const pdf = await capturePdfAfter(dilosiPage, async () => {
      const r = await dilosiPage.evaluate(() => {
        function fold(s) {
          return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        }
        const el = Array.from(document.querySelectorAll("a, button, [role='button']")).find((n) => {
          const t = fold(n.innerText || n.getAttribute("aria-label") || "");
          return /αποθηκευσ|ληψη|download/.test(t);
        });
        if (!el) return { ok: false, error: "Δεν βρέθηκε Αποθήκευση στο dilosi" };
        el.click();
        return { ok: true };
      });
      if (!r?.ok) throw new Error(r?.error || "dilosi save failed");
    }, 20000);
    if (pdf.ok) {
      pdf.filename = "dee.pdf";
      pdf.via = "dilosi-click";
    }
    return pdf;
  } finally {
    await dilosiPage.close().catch(() => {});
  }
}

/** Λήψη ψηφιακού ΔΕΕ από καρτέλα υποψηφίου. */
export async function downloadSignedDeePdf(page, { afm, fullName }) {
  const opened = await scrapeCandidateProfile(page, {
    afm,
    fullName,
    fullNameLatin: fullName,
    stayOnProfile: true,
    allowExtension: true,
  });
  if (!opened?.ok) return opened;

  let found = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await sleep(attempt === 0 ? 600 : 350);
    found = await page.evaluate(deeButtonScript());
    if (found?.ok) break;
  }
  if (!found?.ok) return found;

  // Το ψηφιακό ΔΕΕ ανοίγει σε dilosi.services.gov.gr/show/… (HTML viewer + Αποθήκευση)
  if (found.href && /dilosi\.services\.gov\.gr/i.test(found.href)) {
    const viaDilosi = await downloadPdfFromDilosi(page, found.href);
    if (viaDilosi?.ok) return viaDilosi;
  }

  if (found.href && /^https?:/i.test(found.href) && !/\/view(\?|$|\/)/i.test(found.href)) {
    try {
      const res = await page.request.get(found.href);
      const buf = Buffer.from(await res.body());
      if (buf.length > 500 && buf[0] === 0x25) {
        return { ok: true, base64: buf.toString("base64"), filename: "dee.pdf", via: "href" };
      }
    } catch { /* click */ }
  }

  // Κλικ στο Gov · αν ανοίξει dilosi popup, πάρε PDF από εκεί
  const context = page.context();
  const popupP = context.waitForEvent("page", { timeout: 12000 }).catch(() => null);
  const pdf = await capturePdfAfter(page, async () => {
    const r = await page.evaluate(() => {
      function fold(s) {
        return String(s || "").replace(/\s+/g, " ").trim().toLowerCase()
          .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      }
      const nodes = Array.from(document.querySelectorAll("a, button, [role='button'], .p-button"));
      const el = nodes.find((n) => {
        const t = fold(n.innerText || n.getAttribute("aria-label") || n.title || "");
        return (/ψηφιακ/.test(t) && /υπογεγρ|δελτι/.test(t))
          || (/δελτι/.test(t) && /εκπαιδ/.test(t) && /ληψη|προβολ|pdf|εκτυπ/.test(t))
          || /υπογεγραμμεν/.test(t);
      });
      if (!el) return { ok: false, error: "Δεν βρέθηκε κουμπί ψηφιακού ΔΕΕ" };
      el.click();
      return { ok: true };
    });
    if (!r?.ok) throw new Error(r?.error || "dee click failed");
  }, 12000);

  if (pdf.ok) {
    pdf.filename = "dee.pdf";
    return pdf;
  }

  const popup = await popupP;
  if (popup) {
    try {
      await popup.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => {});
      const u = popup.url();
      if (/dilosi\.services\.gov\.gr/i.test(u)) {
        await popup.close().catch(() => {});
        return downloadPdfFromDilosi(page, u);
      }
    } catch { /* ignore */ }
    await popup.close().catch(() => {});
  }

  // Τελευταία προσπάθεια: άνοιγμα href σε dilosi αν υπάρχει
  if (found.href && /dilosi\.services\.gov\.gr/i.test(found.href)) {
    return downloadPdfFromDilosi(page, found.href);
  }
  return pdf.ok ? pdf : { ok: false, error: pdf.error || "Δεν συνελήφθη PDF" };
}
