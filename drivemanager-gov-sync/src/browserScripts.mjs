/** Scripts που τρέχουν μέσα στη σελίδα Gov (ίδια λογική με electron/govBridge.cjs). */

export const PROFILE_SCRIPT = `(() => {
  function norm(s) { return String(s || "").replace(/\\s+/g, " ").trim(); }
  const pairs = [];
  const seen = new Set();
  function add(label, value) {
    const l = norm(label).replace(/[*:：\\s]+$/, "");
    const v = norm(value);
    if (!l || !v || l.length > 80 || v.length > 240) return;
    if (l === v) return;
    const key = l.toLowerCase() + "|" + v.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ label: l, value: v });
  }
  document.querySelectorAll("dt").forEach((dt) => {
    const dd = dt.nextElementSibling;
    if (dd && /^(DD|DIV|SPAN|P)$/.test(dd.tagName)) add(dt.innerText, dd.innerText);
  });
  document.querySelectorAll("tr").forEach((tr) => {
    const cells = Array.from(tr.querySelectorAll("th, td"));
    if (cells.length >= 2) add(cells[0].innerText, cells[1].innerText);
  });
  document.querySelectorAll("input, textarea, select").forEach((el) => {
    const type = String(el.type || "").toLowerCase();
    if (type === "hidden" || type === "checkbox" || type === "radio" || type === "password" || type === "file" || type === "submit" || type === "button") return;
    const val = el.tagName === "SELECT"
      ? (el.options?.[el.selectedIndex]?.text || el.value || "")
      : (el.value || "");
    if (!norm(val)) return;
    let lbl = "";
    if (el.id) {
      try {
        const forLbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (forLbl) lbl = forLbl.innerText || forLbl.textContent || "";
      } catch {}
    }
    if (!norm(lbl)) {
      const wrap = el.closest(".MuiFormControl-root, .MuiTextField-root, .form-group, label");
      if (wrap) {
        const lEl = wrap.querySelector("label, legend, [class*='InputLabel']");
        if (lEl) lbl = lEl.innerText || lEl.textContent || "";
      }
    }
    if (!norm(lbl)) lbl = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || "";
    if (norm(lbl)) add(lbl, val);
    const vTrim = norm(val);
    if (/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(vTrim)) add("Email", vTrim);
    const vDigits = vTrim.replace(/\\D/g, "");
    if (/^(?:30)?69\\d{8}$/.test(vDigits)) add("Κινητό", vTrim);
  });
  const practicalExams = [];
  function fold(s) {
    return norm(s).toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g, "");
  }
  function isResultText(s) {
    const f = fold(s);
    if (!f || f === "-" || f === "—" || f === "–") return false;
    if (/εγκριθ|ενεργος|ενεργή|υποβολη|προβολη|θεωρητικ/.test(f)) return false;
    return /επετυχ|απετυχ|ανεπιτυχ|αποτυχ|επιτυχια|αποτυχια|επιτυχης/.test(f);
  }
  function extractResult(blob) {
    const m = String(blob || "").match(/Επέτυχ\\w*|Απέτυχ\\w*|Επιτυχία|Αποτυχία|Ανεπιτυχ\\w*/i);
    return m ? m[0] : "";
  }
  function extractExamDateTime(blob) {
    const all = [...String(blob || "").matchAll(/(\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4})(?:\\s+(\\d{1,2}[:.]\\d{2}))?/g)];
    if (!all.length) return { date: "", time: "" };
    const withTime = [...all].reverse().find((d) => d[2]) || all[all.length - 1];
    return { date: withTime[1], time: withTime[2] ? withTime[2].replace(".", ":") : "" };
  }
  function extractCategory(blob) {
    const m = String(blob || "").match(/\\b(B121|B17|BE|CE|DE|C1|D1|A1|A2|AM|A|B|C|D)\\b/i);
    return m ? m[1].toUpperCase() : "";
  }
  function pushFromBlob(blob) {
    if (!isResultText(blob)) return;
    const f = fold(blob);
    if (/θεωρητικ/.test(f) && !/πρακτικ/.test(f)) return;
    const { date, time } = extractExamDateTime(blob);
    const result = extractResult(blob);
    if (!date || !result) return;
    const key = date + "|" + time + "|" + extractCategory(blob) + "|" + fold(result);
    if (practicalExams.some((r) => (r.date + "|" + (r.startTime || "") + "|" + (r.category || "") + "|" + fold(r.result)) === key)) return;
    practicalExams.push({ date, startTime: time, category: extractCategory(blob), result, status: "" });
  }
  function headerKey(h) {
    const s = fold(h);
    if (/κατηγορ/.test(s)) return "category";
    if (/αποτελεσμα/.test(s)) return "examResult";
    if (/(ημ|ημερομην)/.test(s) && /εξετ/.test(s)) return "examDateTime";
    return "";
  }
  function pushExam(obj) {
    const dt = String(obj.examDateTime || "");
    const dm = dt.match(/(\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4})/);
    const tm = dt.match(/(\\d{1,2}[:.]\\d{2})/);
    const res = String(obj.examResult || "").trim();
    if (!dm || !res || res === "-" || !isResultText(res)) {
      if (obj.cells && obj.cells.length) pushFromBlob(obj.cells.join(" "));
      return;
    }
    practicalExams.push({
      date: dm[1],
      startTime: tm ? tm[1].replace(".", ":") : "",
      category: obj.category || "",
      result: res,
      status: "",
    });
  }
  const allTables = Array.from(document.querySelectorAll("table, .p-datatable-table, [role='table'], .p-datatable, mat-table"));
  for (const table of allTables) {
    const near = fold((table.closest("section, .card, .panel, mat-card, div") || table.parentElement)?.innerText || "").slice(0, 400);
    const headers = Array.from(table.querySelectorAll("thead th, tr th, [role='columnheader'], .mat-header-cell, .p-column-title")).map((c) => norm(c.innerText)).filter(Boolean);
    const keys = headers.map(headerKey);
    const looksPractical = /πρακτικ/.test(near) || keys.includes("examResult") || keys.includes("examDateTime");
    if (!looksPractical && headers.length) continue;
    const bodyRows = Array.from(table.querySelectorAll("tbody tr, [role='row'], .p-datatable-row, mat-row, .mat-row")).filter((tr) => tr.querySelector("td, [role='cell'], .mat-cell, mat-cell"));
    const trs = bodyRows.length ? bodyRows : Array.from(table.querySelectorAll("tr")).slice(1);
    for (const tr of trs) {
      const cells = Array.from(tr.querySelectorAll("td, [role='cell'], .mat-cell, mat-cell")).map((c) => norm(c.innerText));
      if (!cells.length) continue;
      const obj = { cells };
      keys.forEach((k, idx) => { if (k && cells[idx] != null) obj[k] = cells[idx]; });
      if (!obj.examDateTime) {
        const dt = cells.find((c) => /\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4}/.test(c) && /\\d{1,2}[:.]\\d{2}/.test(c));
        if (dt) obj.examDateTime = dt;
      }
      if (!obj.examDateTime && !obj.examDate) {
        const sub = String(obj.submissionDate || "").trim();
        const dateOnly = cells.find((c) => {
          const t = String(c || "").trim();
          if (!/^\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4}$/.test(t)) return false;
          if (sub && t === sub) return false;
          return true;
        });
        if (dateOnly) obj.examDate = dateOnly;
      }
      if (!obj.category) {
        const cat = cells.find((c) => /^(A1|A2|AM|B121|B17|BE|CE|DE|C1|D1|A|B|C|D)$/i.test(c));
        if (cat) obj.category = cat;
      }
      if (!obj.examResult || !isResultText(obj.examResult)) {
        const res = cells.find((c) => isResultText(c)) || extractResult(cells.join(" "));
        if (res) obj.examResult = res;
      }
      pushExam(obj);
    }
  }
  document.querySelectorAll("tr, [role='row'], .p-datatable-row, mat-row, .mat-row").forEach((tr) => {
    const blob = norm(tr.innerText || "");
    if (blob.length < 8 || blob.length > 500) return;
    pushFromBlob(blob);
  });
  return {
    ok: true,
    pairs,
    practicalExams,
    text: norm(document.body?.innerText || "").slice(0, 12000),
    url: location.href,
  };
})()`;

export function buildOpenDetailScript({ afm, fullName, fullNameLatin, allowExtension = false }) {
  return `(() => {
    function fold(s) {
      return String(s || "").replace(/\\s+/g, " ").trim().toLowerCase()
        .normalize("NFD").replace(/[\\u0300-\\u036f]/g, "");
    }
    const afm = ${JSON.stringify(String(afm || "").replace(/\\D/g, ""))};
    const names = ${JSON.stringify([fullName, fullNameLatin].filter(Boolean).map(String))}
      .map((s) => fold(s)).filter((s) => s.length >= 4);
    const tables = Array.from(document.querySelectorAll("table, .p-datatable-table, [role='table'], .p-datatable"));
    const hits = [];
    for (const table of tables) {
      const bodyRows = Array.from(table.querySelectorAll("tbody tr, [role='row']")).filter((tr) => tr.querySelector("td, [role='cell']"));
      const trs = bodyRows.length ? bodyRows : Array.from(table.querySelectorAll("tr")).slice(1);
      for (let i = 0; i < trs.length; i++) {
        const tr = trs[i];
        const text = tr.innerText || "";
        const ftext = fold(text);
        const matchAfm = afm && text.replace(/\\D/g, "").includes(afm);
        const matchName = names.some((n) => ftext.includes(n.slice(0, Math.min(12, n.length))));
        if (!matchAfm && !matchName) continue;
        const isExtension = /επεκτασ/.test(ftext) && /αδει|ισχυουσ/.test(ftext);
        let score = 0;
        if (matchAfm) score += 50;
        if (matchName) score += 20;
        if (isExtension) score -= 80;
        if (/αρχικ|νεα\\s*αδει|κατηγορ/.test(ftext)) score += 15;
        hits.push({ tr, score, isExtension, i });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    const preferred = hits.find((h) => !h.isExtension) || hits[0];
    const target = preferred?.tr || null;
    if (!target) return { ok: false, error: "Δεν βρέθηκε η γραμμή υποψηφίου στη λίστα" };
    if (preferred?.isExtension && !${JSON.stringify(!!allowExtension)}) {
      return { ok: false, error: "Μόνο καρτέλα επέκτασης άδειας", skipExtension: true };
    }
    function hrefOf(a) { return String(a.getAttribute("href") || a.href || ""); }
    function isCreate(h) { return /\\/create(\\?|$|\\/)/i.test(h); }
    function isView(h) { return /\\/view(\\?|$|\\/)/i.test(h) && !isCreate(h); }
    function toViewHref(h) {
      const raw = String(h || "");
      if (!raw || /^javascript:/i.test(raw)) return "";
      const abs = raw.startsWith("http") ? raw : (location.origin + (raw.startsWith("/") ? raw : "/" + raw));
      if (isView(abs)) return abs;
      let m = abs.match(/^(https?:\\/\\/[^/]+)(\\/driving-school\\/candidates\\/[^/?#]+\\/\\d+)\\/create(?:\\?.*)?$/i);
      if (m) return m[1] + m[2] + "/view";
      m = abs.match(/^(https?:\\/\\/[^/]+)(\\/driving-school\\/candidates\\/[^/?#]+\\/\\d+)\\/?(?:\\?.*)?$/i);
      if (m && !/\\/(create|view)(\\?|$|\\/)/i.test(abs)) return m[1] + m[2] + "/view";
      return "";
    }
    const anchors = Array.from(target.querySelectorAll("a[href], a"));
    const viewLink = anchors.find((a) => isView(hrefOf(a)));
    if (viewLink) { try { viewLink.click(); } catch (e) { return { ok: false, error: String(e) }; } return { ok: true, via: "click-view", href: hrefOf(viewLink) }; }
    const nameLink = anchors.find((a) => {
      const h = hrefOf(a);
      if (!h || isCreate(h)) return false;
      const t = fold(a.innerText || "");
      return t.length >= 3 && (names.some((n) => t.includes(n.slice(0, 6))) || /[a-zα-ω]/i.test(t));
    });
    if (nameLink) { try { nameLink.click(); } catch (e) { return { ok: false, error: String(e) }; } return { ok: true, via: "click-name", href: hrefOf(nameLink) }; }
    const createLink = anchors.find((a) => isCreate(hrefOf(a)));
    if (createLink) { try { createLink.click(); } catch (e) { return { ok: false, error: String(e) }; } return { ok: true, via: "click-create", href: hrefOf(createLink) }; }
    let navigate = "";
    for (const a of anchors) {
      const v = toViewHref(hrefOf(a));
      if (v) { navigate = v; break; }
    }
    if (!navigate) return { ok: false, error: "Δεν βρέθηκε σύνδεσμος /view" };
    location.assign(navigate);
    return { ok: true, via: "assign-view", navigate };
  })()`;
}

export function buildAfmSearchScript(afm) {
  const digits = String(afm || "").replace(/\D/g, "");
  return `(() => {
    const afm = ${JSON.stringify(digits)};
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    const inputs = Array.from(document.querySelectorAll("input")).filter((i) => {
      const t = (i.type || "text").toLowerCase();
      if (t === "hidden" || t === "password" || t === "checkbox" || t === "radio" || t === "file" || t === "submit") return false;
      return !i.disabled;
    });
    const scored = inputs.map((i) => {
      const meta = [i.placeholder, i.getAttribute("aria-label"), i.name, i.id, i.className].join(" ");
      let score = 0;
      if (/αφμ|afm|φορολ|tax/i.test(meta)) score += 10;
      if (/αναζητ|search|φιλτρ|filter/i.test(meta)) score += 5;
      return { i, score };
    }).sort((a, b) => b.score - a.score);
    const box = (scored[0] && scored[0].score > 0 ? scored[0].i : null) || inputs[0];
    if (!box || !proto?.set) return { ok: false, reason: "no-input", n: inputs.length };
    box.focus();
    proto.set.call(box, "");
    box.dispatchEvent(new Event("input", { bubbles: true }));
    proto.set.call(box, afm);
    try { box.dispatchEvent(new InputEvent("input", { bubbles: true, data: afm, inputType: "insertText" })); }
    catch (e) { box.dispatchEvent(new Event("input", { bubbles: true })); }
    box.dispatchEvent(new Event("change", { bubbles: true }));
    const btn = Array.from(document.querySelectorAll("button, a.btn, [type='submit'], .p-button"))
      .find((b) => /αναζητ|search|φιλτρ/i.test(b.innerText || b.value || b.getAttribute("aria-label") || ""));
    if (btn) try { btn.click(); } catch (e) {}
    else {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    }
    return { ok: true, value: box.value };
  })()`;
}

export const SCRAPE_TABLE_SCRIPT = `(() => {
  function norm(s) {
    return String(s || "").replace(/\\s+/g, " ").trim();
  }
  function fold(s) {
    return norm(s).toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g, "");
  }
  function headerKey(h) {
    const s = fold(h);
    if (/α\\.?φ\\.?μ|afm|vat/.test(s)) return "afm";
    if (/ονομ|επωνυμ/.test(s) && !/ημ/.test(s)) return "fullName";
    if (/κατηγορ/.test(s)) return "category";
    if (/διαδικασ/.test(s)) return "procedure";
    if (/ερωτηματολ|questionnaire/.test(s)) return "questionnaire";
    if (/υποβολ/.test(s)) return "submissionDate";
    if (/ληξ/.test(s) && (/δελτ|εκπαιδ/.test(s) || /ημ/.test(s))) return "deeExpiry";
    if (/εκδοσ/.test(s) && (/δελτ|εκπαιδ/.test(s) || /ημ/.test(s))) return "deeIssued";
    // Αποτέλεσμα ΠΡΙΝ το εξετασ — αλλιώς «Αποτέλεσμα εξέτασης» γίνεται λάθος examDateTime
    if (/αποτελεσμα/.test(s)) return "examResult";
    if (/μνημον|memorand/.test(s)) return "mnemonicHeader";
    if (/καταστασ|status/.test(s)) return "status";
    if (/\\bωρα\\b|start.?time|exam.?time/.test(s)) return "examTime";
    if (/(ημ|ημερομην)/.test(s) && /εξετ/.test(s)) return "examDateTime";
    return "";
  }
  function detectKind(title, tabText, headers) {
    const blob = fold(title + " " + tabText + " " + headers.join(" "));
    if (/εξουσιοδοτ|authorization/.test(blob)) return "authorizations";
    if (/θεωρητικ/.test(blob) || /ερωτηματολ/.test(blob)) return "theory";
    if (/πρακτικ/.test(blob)) return "practical";
    if (/υποψηφι/.test(blob)) return "candidates";
    if (headers.includes("questionnaire")) return "theory";
    if (headers.includes("category") && headers.includes("examDateTime")) return "practical";
    return "unknown";
  }
  const activeTab = norm(
    document.querySelector('[role="tab"][aria-selected="true"], .nav-link.active, .mat-tab-label-active, button[aria-selected="true"]')?.innerText || ""
  );
  // table + Angular material / CDK rows
  const tables = Array.from(document.querySelectorAll("table, .p-datatable-table, [role='table']"));
  let best = { rows: [], headers: [], kind: "unknown" };
  for (const table of tables) {
    const headerCells = Array.from(table.querySelectorAll("thead th, tr th, [role='columnheader']")).map((c) => norm(c.innerText));
    let keys = headerCells.map(headerKey);
    if (!keys.includes("afm") && !keys.includes("fullName")) {
      const first = table.querySelector("tr, [role='row']");
      if (first) {
        const cells = Array.from(first.querySelectorAll("th, td, [role='columnheader'], [role='cell']")).map((c) => norm(c.innerText));
        const k2 = cells.map(headerKey);
        if (k2.includes("afm") || k2.includes("fullName")) {
          headerCells.splice(0, headerCells.length, ...cells);
          keys = k2;
        }
      }
    }
    const kind = detectKind(document.title || "", activeTab, keys.filter(Boolean));
    const bodyRows = Array.from(table.querySelectorAll("tbody tr, [role='row']"));
    const trs = bodyRows.length
      ? bodyRows.filter((tr) => tr.querySelector("td, [role='cell']"))
      : Array.from(table.querySelectorAll("tr")).slice(1);
    const rows = [];
    for (let i = 0; i < trs.length; i++) {
      const tr = trs[i];
      const cellEls = Array.from(tr.querySelectorAll("td, [role='cell']"));
      const cells = cellEls.map((c) => norm(c.innerText));
      if (!cells.length) continue;
      const obj = { rowIndex: i, cells, buttons: [] };
      keys.forEach((k, idx) => {
        if (k && cells[idx] != null) obj[k] = cells[idx];
      });
      const blob = norm(tr.innerText || cells.join(" | "));
      if (!obj.afm) {
        const m = blob.match(/\\b(\\d{9})\\b/);
        if (m) obj.afm = m[1];
      }
      if (!obj.fullName) {
        for (const c of cells) {
          if (/\\d{9}/.test(c)) continue;
          if (/^\\d{1,2}[./-]\\d{1,2}/.test(c)) continue;
          if (/προγραμματισ|νεο|απορριφ/i.test(c) && c.length < 40) continue;
          if (c.length >= 4 && /[A-Za-zΑ-ΩΆ-ώ]/.test(c)) { obj.fullName = c; break; }
        }
      }
      obj.buttons = Array.from(tr.querySelectorAll("button, a, [role='button'], .p-tag, .badge, mat-chip, .status"))
        .map((el) => norm(el.innerText || el.getAttribute("aria-label") || el.title || ""))
        .filter(Boolean);
      // Μνημόνιο δοκιμασίας → «Προβολή»
      obj.mnemonicUrl = "";
      obj.hasMnemonicView = false;
      function setMnemonicHref(el) {
        if (!el) return;
        const href = String(el.href || el.getAttribute("href") || "").trim();
        if (href && href !== "#" && !/^javascript:/i.test(href)) {
          try { obj.mnemonicUrl = new URL(href, location.href).href; } catch { obj.mnemonicUrl = href; }
        }
      }
      const mnIdx = keys.indexOf("mnemonicHeader");
      if (mnIdx >= 0 && cellEls[mnIdx]) {
        const cell = cellEls[mnIdx];
        const link = cell.querySelector("a, button, [role='button']");
        if (link || /προβολη|μνημον/i.test(fold(cell.innerText || ""))) {
          obj.hasMnemonicView = true;
          setMnemonicHref(link);
        }
      }
      if (!obj.hasMnemonicView) {
        for (const el of tr.querySelectorAll("a, button, [role='button']")) {
          const t = fold(el.innerText || el.getAttribute("aria-label") || el.title || "");
          const href = String(el.href || el.getAttribute("href") || "").trim();
          if (/προβολη|μνημονιο|memorand|δοκιμασ/.test(t) || /μνημον|memorand/i.test(href)) {
            obj.hasMnemonicView = true;
            setMnemonicHref(el);
            break;
          }
        }
      }
      // αποτέλεσμα εξέτασης (στήλη / κελί / title / aria)
      if (!obj.examResult) {
        for (const c of cells) {
          if (/απετυχ|ανεπιτυχ|αποτυχ|επετυχ|επιτυχης|επιτυχια/i.test(fold(c))) {
            obj.examResult = c;
            break;
          }
        }
      }
      if (!obj.examResult) {
        for (const el of tr.querySelectorAll("[title], [aria-label], img[alt]")) {
          const t = fold(el.getAttribute("title") || el.getAttribute("aria-label") || el.getAttribute("alt") || "");
          if (/απετυχ|ανεπιτυχ|αποτυχ|επετυχ|επιτυχης/i.test(t)) {
            obj.examResult = el.getAttribute("title") || el.getAttribute("aria-label") || el.getAttribute("alt") || t;
            break;
          }
        }
      }
      if (!obj.examResult && /αποτελεσματα\\s*πρακτικ/i.test(fold(blob))) {
        if (/απετυχ|ανεπιτυχ|αποτυχ/i.test(fold(blob))) obj.examResult = "Απέτυχε";
        else if (/επετυχ/i.test(fold(blob))) obj.examResult = "Επέτυχε";
      }
      if (!obj.status) {
        const fromBtn = obj.buttons.find((b) =>
          /προγραμματισ|νεο|απορριφ|ακυρ|ολοκληρ|εγκριθ|εγκεκριμ|χωρις\s*δελτι|δελτιου εκπαιδευσ/i.test(b),
        );
        if (fromBtn) obj.status = fromBtn;
      }
      if (!obj.status) {
        for (const c of cells) {
          if (/προγραμματισ|νεο|απορριφ|σε ισχυ|αναμον|αποδοχ|ενεργ|εγκεκριμ|χωρις\s*δελτι/i.test(fold(c))) {
            obj.status = c; break;
          }
        }
      }
      if (!obj.examDateTime) {
        const dt = cells.find((c) => /\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4}/.test(c) && /\\d{1,2}[:.]\\d{2}/.test(c));
        if (dt) obj.examDateTime = dt;
      }
      if (!obj.examDateTime && !obj.examDate) {
        const sub = String(obj.submissionDate || "").trim();
        const dateOnly = cells.find((c) => {
          const t = String(c || "").trim();
          if (!/^\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4}$/.test(t)) return false;
          if (sub && t === sub) return false;
          return true;
        });
        if (dateOnly) obj.examDate = dateOnly;
      }
      obj.canAccept = obj.buttons.some((b) => /αποδοχ/i.test(b));
      obj.rowText = blob;
      if (!obj.afm && !obj.fullName) continue;
      rows.push(obj);
    }
    if (rows.length > best.rows.length) {
      best = { rows, headers: headerCells, kind, keys };
    }
  }
  return {
    url: location.href,
    title: document.title,
    activeTab,
    kind: best.kind,
    count: best.rows.length,
    headers: best.headers,
    rows: best.rows,
  };
})()`;
