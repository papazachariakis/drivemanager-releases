import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { config } from "./config.mjs";
import { PROFILE_SCRIPT, SCRAPE_TABLE_SCRIPT, buildAfmSearchScript, buildOpenDetailScript } from "./browserScripts.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function withBrowser(fn) {
  fs.mkdirSync(path.dirname(config.storageStatePath), { recursive: true });
  // Προτίμηση εγκατεστημένου Chrome — το bundled Chromium παίρνει 403 από gov.gr
  let browser;
  const launchOpts = {
    headless: config.headless,
    args: [
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
    ],
  };
  try {
    browser = await chromium.launch({ ...launchOpts, channel: "chrome" });
    console.log("[gov] browser=system Chrome");
  } catch {
    browser = await chromium.launch(launchOpts);
    console.log("[gov] browser=playwright chromium (fallback)");
  }
  const contextOpts = {
    viewport: { width: 1360, height: 900 },
    locale: "el-GR",
    timezoneId: "Europe/Athens",
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    extraHTTPHeaders: {
      "Accept-Language": "el-GR,el;q=0.9,en-US;q=0.8,en;q=0.7",
    },
  };
  if (fs.existsSync(config.storageStatePath)) {
    contextOpts.storageState = config.storageStatePath;
  }
  const context = await browser.newContext(contextOpts);
  await context.addInitScript(() => {
    try {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    } catch { /* ignore */ }
  });
  const page = await context.newPage();
  try {
    return await fn({ browser, context, page });
  } finally {
    try {
      await context.storageState({ path: config.storageStatePath });
    } catch { /* ignore */ }
    await browser.close();
  }
}

async function pageLooksLoggedIn(page) {
  const u = page.url();
  if (/oauth2\.gsis\.gr/i.test(u)) return false;
  if (/driving-school-login/i.test(u)) return false;
  if (/\/login(\?|$)/i.test(u) && !/driving-school/i.test(u)) return false;
  if (/drivers-vehicles\.services\.gov\.gr\/driving-school/i.test(u)) return true;
  return page.evaluate(() => !!document.querySelector("table tbody tr")).catch(() => false);
}

/** Συμπλήρωση Taxisnet όπως Desktop — native value setter + events (όχι απλό Playwright fill). */
async function fillTaxisnet(page) {
  const user = config.govUsername;
  const pass = config.govPassword;
  if (!user || !pass) {
    return { filled: false, reason: "missing-credentials" };
  }
  await page.waitForSelector('input[type="password"]', { timeout: 45000 });
  const result = await page.evaluate(({ username, password }) => {
    function fold(s) {
      return String(s || "").toLowerCase().normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
    }
    function setVal(el, v) {
      if (!el) return false;
      el.focus();
      el.removeAttribute("readonly");
      el.removeAttribute("disabled");
      const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
      if (proto?.set) proto.set.call(el, v);
      else el.value = v;
      try {
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: v, inputType: "insertText" }));
      } catch {
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    function clickBtn(el) {
      if (!el) return false;
      try {
        el.removeAttribute("disabled");
        el.disabled = false;
        el.focus();
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
        el.click();
        return true;
      } catch {
        return false;
      }
    }
    const passEl = document.querySelector('input[type="password"]');
    if (!passEl) return { filled: false, reason: "no-password-field" };
    const userEl =
      document.querySelector('input[name="username"], input#username, input[name="j_username"], input[autocomplete="username"]')
      || Array.from(document.querySelectorAll('input[type="text"], input[type="email"], input:not([type])'))
        .find((el) => /user|login|όνομα|ονομα|email|αφμ|χρηστ/i.test(
          `${el.name || ""} ${el.id || ""} ${el.placeholder || ""} ${el.getAttribute("aria-label") || ""}`,
        ))
      || document.querySelector('input[type="text"], input[type="email"]');
    const uOk = setVal(userEl, username);
    const pOk = setVal(passEl, password);
    let submitted = false;
    let how = "";
    let btnLabel = "";
    if (uOk && pOk) {
      const candidates = Array.from(document.querySelectorAll(
        'button, input[type="submit"], input[type="button"], a.btn, .btn, [role="button"]',
      ));
      const btn = candidates.find((el) => {
        const t = fold(el.innerText || el.value || el.getAttribute("aria-label") || el.title || "");
        if (!t || t.length > 40) return false;
        return /^(συνδεση|login|sign.?in|εισοδος)$/.test(t)
          || (/συνδεσ|login|εισοδ|sign.?in|submit/.test(t) && !/αποστολ|send|taxisnet|σχολ/.test(t));
      }) || candidates.find((el) => el.type === "submit");
      if (btn && clickBtn(btn)) {
        submitted = true;
        btnLabel = String(btn.innerText || btn.value || "");
        how = "button";
      }
      if (!submitted && passEl.form) {
        try {
          if (typeof passEl.form.requestSubmit === "function") passEl.form.requestSubmit();
          else passEl.form.submit();
          submitted = true;
          how = "form";
        } catch { /* ignore */ }
      }
      if (!submitted) {
        try {
          passEl.focus();
          passEl.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 }));
          passEl.dispatchEvent(new KeyboardEvent("keypress", { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 }));
          passEl.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 }));
          submitted = true;
          how = "enter";
        } catch { /* ignore */ }
      }
    }
    return {
      filled: uOk && pOk,
      submitted,
      how,
      btnLabel,
      userLen: String(userEl?.value || "").length,
      passLen: String(passEl?.value || "").length,
    };
  }, { username: user, password: pass });
  return result;
}

function taxisnetPageError(bodyText) {
  const t = String(bodyText || "");
  if (/captcha|ασφαλ|επιβεβαιωσ.*κωδικ|δεν ειμαι ρομποτ|recaptcha/i.test(t)) {
    return "CAPTCHA / επιβεβαίωση ασφαλείας στο Taxisnet — άνοιξε το Gov Sync με ορατό παράθυρο (HEADLESS=false) και ολοκλήρωσέ το μία φορά.";
  }
  if (/λανθασμεν|μη εγκυρ|invalid|wrong|αποτυχ.*συνδεσ|incorrect|δεν αντιστοιχ/i.test(t)) {
    return "Λάθος χρήστης/κωδικός Taxisnet στις ρυθμίσεις Gov Sync.";
  }
  if (/κλειδω|lock|πολλεσ προσπαθει/i.test(t)) {
    return "Ο λογαριασμός Taxisnet φαίνεται κλειδωμένος μετά από πολλές προσπάθειες.";
  }
  return "";
}

/** Consent OAuth μετά το login (Συνέχεια + Αποστολή). */
async function clickOauthConsent(page) {
  const result = await page.evaluate(() => {
    function fold(s) {
      return String(s || "").toLowerCase().normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
    }
    function clickEl(el) {
      if (!el) return false;
      try {
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
        el.click();
        return true;
      } catch {
        return false;
      }
    }
    const href = String(location.href || "");
    const body = fold(document.body?.innerText || "");
    if (!/oauth2\.gsis\.gr/i.test(href)) return { ok: false, reason: "not-oauth" };
    if (document.querySelector('input[type="password"]')) return { ok: false, reason: "still-login" };

    const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
    let continueRadio = radios.find((el) => {
      const lab = fold(el.labels?.[0]?.innerText || el.value || el.id || "");
      if (/επιστροφ|return|deny|cancel|ακυρ/.test(lab)) return false;
      return /συνεχεια|continue|yes|accept|approve/.test(lab);
    });
    if (continueRadio) {
      continueRadio.checked = true;
      clickEl(continueRadio);
      continueRadio.dispatchEvent(new Event("change", { bubbles: true }));
    }

    const nodes = Array.from(document.querySelectorAll(
      'button, input[type="submit"], input[type="button"], a.btn, .btn, [role="button"]',
    ));
    const send = nodes.find((el) => {
      const t = fold(el.innerText || el.value || el.getAttribute("aria-label") || "");
      if (!t || t.length > 40) return false;
      return /^(send|αποστολη|υποβολη|confirm|επιβεβαιωση|συνεχεια|continue)$/.test(t)
        || (/send|αποστολ|υποβολ|συνεχεια|continue/.test(t) && !/login|συνδεσ|taxisnet|επιστροφ/.test(t));
    }) || nodes.find((el) => el.type === "submit");
    if (!send) return { ok: false, reason: "no-send", hasContinue: !!continueRadio };
    clickEl(send);
    if (send.form) {
      try {
        if (typeof send.form.requestSubmit === "function") send.form.requestSubmit(send);
        else send.form.submit();
      } catch { /* ignore */ }
    }
    return { ok: true, label: fold(send.innerText || send.value || "") };
  });
  return result;
}

async function clickIfVisible(page, patterns, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const hit = await page.evaluate((pats) => {
      function fold(s) {
        return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
      }
      const nodes = Array.from(document.querySelectorAll("a, button, [role='button'], input[type='submit'], input[type='button']"));
      for (const el of nodes) {
        const t = fold(el.innerText || el.value || el.getAttribute("aria-label") || "");
        if (pats.some((p) => new RegExp(p, "i").test(t))) {
          el.click();
          return t.slice(0, 60);
        }
      }
      return null;
    }, patterns);
    if (hit) return hit;
    await sleep(400);
  }
  return null;
}

async function clickTaxisnetSchool(page) {
  // Playwright locators (Angular συχνά αργεί)
  const candidates = [
    page.getByRole("button", { name: /taxisnet/i }),
    page.getByRole("link", { name: /taxisnet/i }),
    page.locator("a, button").filter({ hasText: /taxisnet/i }),
    page.locator("a[href*='oauth'], a[href*='gsis'], a[href*='taxis']"),
  ];
  for (const loc of candidates) {
    try {
      const first = loc.first();
      if (await first.count()) {
        await first.click({ timeout: 5000 });
        return true;
      }
    } catch { /* try next */ }
  }
  const viaEval = await clickIfVisible(page, ["taxisnet", "συνδεσ.*taxis", "taxis.*συνδεσ"], 3000);
  return !!viaEval;
}

/** Σύνδεση σχολής → Taxisnet → consent. Αποθηκεύει cookies στο storage state. */
export async function ensureGovLogin(page) {
  if (await pageLooksLoggedIn(page)) {
    console.log("[gov] ήδη συνδεδεμένος (storage)");
    return { ok: true, reused: true };
  }

  if (!config.govUsername || !config.govPassword) {
    return { ok: false, error: "Λείπουν Taxisnet χρήστης/κωδικός στις ρυθμίσεις Gov Sync." };
  }

  await page.goto(config.urls.schoolLogin, { waitUntil: "networkidle", timeout: 90000 }).catch(async () => {
    await page.goto(config.urls.schoolLogin, { waitUntil: "domcontentloaded", timeout: 60000 });
  });
  await sleep(1500);

  if (/\/login(\?|$)/i.test(page.url()) && !/driving-school-login/i.test(page.url())) {
    await page.goto(config.urls.schoolLogin, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(1000);
  }

  let taxisAttempts = 0;
  for (let i = 0; i < 28; i += 1) {
    if (await pageLooksLoggedIn(page)) {
      console.log("[gov] login OK");
      return { ok: true };
    }
    const u = page.url();
    console.log(`[gov] step ${i + 1} url=${u.slice(0, 90)}`);

    const body = await page.evaluate(() => String(document.body?.innerText || "").slice(0, 800));
    const pageErr = taxisnetPageError(body);
    if (pageErr && /oauth2\.gsis\.gr/i.test(u)) {
      console.error("[gov]", pageErr);
      return { ok: false, error: pageErr };
    }
    if (/captcha|ασφαλ|επιβεβαιω/i.test(body) && !config.headless) {
      console.warn("[gov] Πιθανό CAPTCHA — ολοκλήρωσέ το στο παράθυρο (90s)…");
      await sleep(90000);
      continue;
    }

    if (/oauth2\.gsis\.gr/i.test(u) && (await page.locator('input[type="password"]').count())) {
      taxisAttempts += 1;
      if (taxisAttempts > 4) {
        return {
          ok: false,
          error: "Το Taxisnet δεν αποδέχεται τη σύνδεση μετά από 4 προσπάθειες. Έλεγξε χρήστη/κωδικό ή δοκίμασε με ορατό παράθυρο (HEADLESS=false).",
        };
      }
      console.log(`[gov] Taxisnet κωδικοί… (προσπάθεια ${taxisAttempts})`);
      const filled = await fillTaxisnet(page);
      console.log("[gov] fill:", JSON.stringify(filled));
      if (!filled?.filled) {
        return { ok: false, error: `Αδυναμία συμπλήρωσης Taxisnet (${filled?.reason || "unknown"})` };
      }
      // Περίμενε πλοήγηση μακριά από login.jsp
      await Promise.race([
        page.waitForURL((url) => !/login\.jsp/i.test(String(url)), { timeout: 12000 }).catch(() => null),
        sleep(3500),
      ]);
      continue;
    }
    if (/oauth2\.gsis\.gr/i.test(u)) {
      const consent = await clickOauthConsent(page);
      if (consent?.ok) {
        console.log("[gov] consent:", consent.label || "ok");
        await sleep(2000);
        continue;
      }
      const clicked = await clickIfVisible(page, ["συνεχεια", "continue", "αποστολ", "send"], 4000);
      if (clicked) {
        console.log("[gov] consent click:", clicked);
        await sleep(1500);
        continue;
      }
    }
    if (/driving-school-login/i.test(u) || /drivers-vehicles\.services\.gov\.gr/i.test(u)) {
      const okClick = await clickTaxisnetSchool(page);
      if (okClick) {
        console.log("[gov] κλικ Taxisnet");
        await sleep(2000);
        continue;
      }
      const dump = await page.evaluate(() => {
        return Array.from(document.querySelectorAll("a, button, [role='button']"))
          .map((el) => String(el.innerText || el.getAttribute("aria-label") || "").trim())
          .filter(Boolean)
          .slice(0, 20);
      });
      console.log("[gov] κουμπιά σελίδας:", dump.join(" | "));
    }
    await sleep(1000);
  }

  if (await pageLooksLoggedIn(page)) return { ok: true };
  return { ok: false, error: `Αποτυχία login · url=${page.url()}` };
}

async function gotoCandidates(page) {
  await page.goto(config.urls.candidates, { waitUntil: "domcontentloaded", timeout: 60000 });
  await sleep(1000);
  for (let i = 0; i < 12; i += 1) {
    const ready = await page.evaluate(() => {
      const t = String(document.body?.innerText || "").toLowerCase();
      return document.querySelectorAll("input").length > 0 || /αναζητ|αφμ|υποψηφ/.test(t);
    });
    if (ready) break;
    await sleep(500);
  }
}

export async function scrapeCurrentPage(page) {
  await sleep(500);
  const result = await page.evaluate(SCRAPE_TABLE_SCRIPT);
  return { ok: true, ...result };
}

/** Πληροφορίες paginator (PrimeNG / Material / γενικό). */
export async function readPaginatorState(page) {
  return page.evaluate(() => {
    function fold(s) {
      return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
    }
    const root = document.querySelector(".p-paginator, .mat-paginator, [class*='paginator'], nav[aria-label*='pagination' i]");
    const next = document.querySelector(
      ".p-paginator-next:not(.p-disabled):not([disabled]), "
      + "button.p-paginator-next:not([disabled]), "
      + ".mat-paginator-navigation-next:not([disabled]), "
      + "button[aria-label*='Next' i]:not([disabled]), "
      + "button[aria-label*='Επόμεν' i]:not([disabled]), "
      + "a[rel='next'], "
      + ".pagination .next:not(.disabled) a, "
      + "li.page-item:not(.disabled) a.page-link",
    );
    // Αποφυγή λάθους «πρώτη σελίδα» ως next: προτίμησε ρητό next
    let nextBtn = document.querySelector(".p-paginator-next:not(.p-disabled):not([disabled])")
      || document.querySelector(".mat-mdc-paginator-navigation-next:not([disabled]), .mat-paginator-navigation-next:not([disabled])");
    if (!nextBtn) {
      const candidates = Array.from(document.querySelectorAll("button, a, [role='button']"));
      nextBtn = candidates.find((el) => {
        const t = fold(el.innerText || el.getAttribute("aria-label") || el.title || "");
        if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        if (/p-disabled|disabled/.test(el.className || "")) return false;
        return /^(επομεν|next|>|›|»)$/.test(t) || t === "επομενη" || /^επομεν/.test(t);
      }) || null;
    }
    const pageReport = String(
      document.querySelector(".p-paginator-current, .mat-paginator-range-label, .p-paginator-pages")?.innerText || "",
    ).trim();
    return {
      hasRoot: !!root,
      hasNext: !!(nextBtn && !nextBtn.disabled),
      pageReport: pageReport.slice(0, 80),
    };
  });
}

/** Μεγιστοποίηση γραμμών/σελίδα αν υπάρχει dropdown. */
export async function maximizeRowsPerPage(page) {
  const changed = await page.evaluate(() => {
    const sel = document.querySelector(
      ".p-paginator .p-dropdown, .p-paginator select, .mat-paginator-page-size select, select.p-inputtext",
    );
    if (!sel) {
      // PrimeNG dropdown trigger
      const trigger = document.querySelector(".p-paginator .p-dropdown, .p-paginator-rpp-options");
      if (!trigger) return { ok: false };
      trigger.click();
      return { ok: true, opened: true };
    }
    if (sel.tagName === "SELECT") {
      const opts = Array.from(sel.options);
      let best = null;
      let bestN = -1;
      for (const o of opts) {
        const n = Number(String(o.value || o.text).replace(/\D/g, ""));
        if (Number.isFinite(n) && n > bestN) { bestN = n; best = o; }
      }
      if (!best || String(sel.value) === String(best.value)) return { ok: false, reason: "already-max" };
      sel.value = best.value;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, rows: bestN };
    }
    return { ok: false };
  });
  if (changed?.opened) {
    await sleep(400);
    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll(".p-dropdown-item, [role='option'], li"));
      let best = null;
      let bestN = -1;
      for (const el of items) {
        const n = Number(String(el.innerText || "").replace(/\D/g, ""));
        if (Number.isFinite(n) && n > bestN) { bestN = n; best = el; }
      }
      if (best) best.click();
    });
    await sleep(1200);
    return { ok: true };
  }
  if (changed?.ok) await sleep(1200);
  return changed || { ok: false };
}

export async function clickPaginatorNext(page) {
  const clicked = await page.evaluate(() => {
    function fold(s) {
      return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
    }
    const next = document.querySelector(".p-paginator-next:not(.p-disabled):not([disabled])")
      || document.querySelector(".mat-mdc-paginator-navigation-next:not([disabled]), .mat-paginator-navigation-next:not([disabled])");
    if (next) {
      next.click();
      return { ok: true, via: "paginator-next" };
    }
    const el = Array.from(document.querySelectorAll("button, a, [role='button']")).find((n) => {
      const t = fold(n.innerText || n.getAttribute("aria-label") || n.title || "");
      if (n.disabled || n.getAttribute("aria-disabled") === "true") return false;
      if (/p-disabled|disabled/.test(n.className || "")) return false;
      return /επομεν|next/.test(t) && !/πρωτ|prev|προηγ/.test(t);
    });
    if (!el) return { ok: false };
    el.click();
    return { ok: true, via: "label" };
  });
  if (clicked?.ok) await sleep(1400);
  return clicked;
}

function rowFingerprint(row) {
  const afm = String(row?.afm || "").replace(/\D/g, "");
  const name = String(row?.fullName || "").trim().toLowerCase();
  const date = String(row?.examDateTime || row?.deeIssued || row?.status || "").trim();
  const cat = String(row?.category || "").trim();
  return `${afm}|${name}|${date}|${cat}`;
}

/**
 * Σάρωση όλων των σελίδων του πίνακα Gov.
 * @returns {{ ok, rows, count, pages, kind, ... }}
 */
export async function scrapeAllPages(page, { maxPages = 40 } = {}) {
  await maximizeRowsPerPage(page).catch(() => null);
  await sleep(800);

  const all = [];
  const seen = new Set();
  let kind = "unknown";
  let pages = 0;
  let lastFp = "";

  for (let p = 0; p < maxPages; p += 1) {
    const scraped = await scrapeCurrentPage(page);
    pages += 1;
    if (scraped?.kind) kind = scraped.kind;
    const rows = scraped?.rows || [];
    const pageFp = rows.map(rowFingerprint).join(";;");
    if (p > 0 && pageFp && pageFp === lastFp) {
      console.log(`[gov] scrape: ίδια σελίδα — stop (σελ. ${pages})`);
      break;
    }
    lastFp = pageFp;

    let added = 0;
    for (const row of rows) {
      const fp = rowFingerprint(row);
      if (!fp || seen.has(fp)) continue;
      seen.add(fp);
      all.push(row);
      added += 1;
    }
    console.log(`[gov] scrape σελ. ${pages}: +${added} (σύνολο ${all.length})`);

    const state = await readPaginatorState(page);
    if (!state?.hasNext) break;
    const next = await clickPaginatorNext(page);
    if (!next?.ok) break;
    // περίμενε αλλαγή περιεχομένου
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) {
      await sleep(400);
      const probe = await scrapeCurrentPage(page);
      const fp2 = (probe?.rows || []).map(rowFingerprint).join(";;");
      if (fp2 && fp2 !== lastFp) break;
    }
  }

  return {
    ok: true,
    kind,
    pages,
    count: all.length,
    rows: all,
  };
}

export async function navigateGov(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await sleep(800);
}

export async function clickGovTab(page, label) {
  const want = String(label || "").trim();
  const hit = await page.evaluate((lab) => {
    function fold(s) {
      return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
    }
    const target = fold(lab);
    const nodes = Array.from(document.querySelectorAll('[role="tab"], a, button, .nav-link, .mat-tab-label, .p-tabview-nav-link'));
    const el = nodes.find((n) => {
      const t = fold(n.innerText || n.getAttribute("aria-label") || "");
      return t && (t === target || t.includes(target) || target.includes(t));
    });
    if (!el) return { ok: false };
    el.click();
    return { ok: true, text: String(el.innerText || "").slice(0, 40) };
  }, want);
  if (hit?.ok) await sleep(1200);
  return hit;
}

function looksLikePdfBuffer(body) {
  return !!(body?.length > 500 && body[0] === 0x25 && body[1] === 0x50);
}

async function bufferFromResponse(res) {
  try {
    const ct = String(res.headers()["content-type"] || "").toLowerCase();
    const u = res.url();
    if (!/pdf|octet-stream|application\/octet/i.test(ct) && !/\.pdf(\?|$)/i.test(u) && !/document|download|file/i.test(u)) {
      // ακόμα κι έτσι: διάβασε μικρό body για magic %PDF
      if (!/drivers-vehicles|gov\.gr/i.test(u)) return null;
    }
    const body = await res.body();
    if (looksLikePdfBuffer(body)) return body;
    if (body?.length > 1000 && /pdf/i.test(ct)) return body;
  } catch { /* ignore */ }
  return null;
}

async function fetchPdfViaRequest(page, url) {
  if (!url || !/^https?:/i.test(url)) return null;
  try {
    const res = await page.request.get(url, { timeout: 15000 });
    const body = Buffer.from(await res.body());
    if (looksLikePdfBuffer(body)) return body;
  } catch { /* ignore */ }
  return null;
}

async function installPdfSniffer(page) {
  try {
    await page.evaluate(() => {
      if (window.__dmPdfHook) return true;
      window.__dmPdfHook = true;
      window.__dmPdfB64 = "";
      function store(buf) {
        try {
          const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
          if (!bytes || bytes.length < 800) return;
          if (bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46) return;
          let bin = "";
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
          }
          window.__dmPdfB64 = btoa(bin);
        } catch { /* ignore */ }
      }
      function storeFromText(t) {
        if (typeof t !== "string" || t.length < 800 || t.slice(0, 5) !== "%PDF-") return;
        const bytes = new Uint8Array(t.length);
        for (let i = 0; i < t.length; i += 1) bytes[i] = t.charCodeAt(i) & 255;
        store(bytes);
      }
      const origFetch = window.fetch;
      if (typeof origFetch === "function") {
        window.fetch = function (...args) {
          return Promise.resolve(origFetch.apply(this, args)).then((res) => {
            try { res.clone().arrayBuffer().then(store).catch(() => {}); } catch { /* ignore */ }
            return res;
          });
        };
      }
      const xp = XMLHttpRequest.prototype;
      const origOpen = xp.open;
      const origSend = xp.send;
      xp.open = function (method, url) {
        this.__dmUrl = url;
        return origOpen.apply(this, arguments);
      };
      xp.send = function () {
        this.addEventListener("load", () => {
          try {
            const rt = this.responseType || "";
            if (rt === "arraybuffer" && this.response) store(this.response);
            else if ((rt === "blob" || this.response instanceof Blob) && this.response?.arrayBuffer) {
              this.response.arrayBuffer().then(store).catch(() => {});
            } else storeFromText(this.responseText);
          } catch { /* ignore */ }
        });
        return origSend.apply(this, arguments);
      };
      const origCO = URL.createObjectURL;
      URL.createObjectURL = function (obj) {
        try {
          if (obj && typeof obj.arrayBuffer === "function") obj.arrayBuffer().then(store).catch(() => {});
        } catch { /* ignore */ }
        return origCO.apply(URL, arguments);
      };
      return true;
    });
  } catch { /* ignore */ }
}

async function pullPdfFromPage(page) {
  try {
    const b64 = await page.evaluate(async () => {
      if (window.__dmPdfB64) return window.__dmPdfB64;
      const srcs = [];
      const href = String(location.href || "");
      if (href.startsWith("blob:")) srcs.push(href);
      for (const n of document.querySelectorAll("embed, object, iframe")) {
        const s = n.src || n.data || "";
        const typ = String(n.type || n.getAttribute("type") || "");
        if (s && (s.startsWith("blob:") || /pdf/i.test(s) || /pdf/i.test(typ))) srcs.push(s);
      }
      for (const s of srcs) {
        try {
          const res = await fetch(s);
          const buf = await res.arrayBuffer();
          const bytes = new Uint8Array(buf);
          if (bytes.length < 800) continue;
          if (bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46) continue;
          let bin = "";
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
          }
          return btoa(bin);
        } catch { /* ignore */ }
      }
      return "";
    });
    if (!b64 || typeof b64 !== "string" || b64.length < 100) return null;
    const buf = Buffer.from(b64, "base64");
    if (looksLikePdfBuffer(buf)) return buf;
  } catch { /* ignore */ }
  return null;
}

/** CDP: σύλληψη PDF body από Network (όπως Desktop). */
async function startCdpPdfCapture(page, timeoutMs) {
  const pending = new Map(); // requestId -> meta
  let session = null;
  let pdfBuf = null;
  try {
    session = await page.context().newCDPSession(page);
    await session.send("Network.enable").catch(() => null);
    session.on("Network.responseReceived", (ev) => {
      try {
        const { requestId, response } = ev || {};
        if (!requestId || !response) return;
        const ct = String(response.mimeType || response.headers?.["content-type"] || "").toLowerCase();
        const u = String(response.url || "");
        const maybe = /pdf/i.test(ct)
          || /\.pdf(\?|$)/i.test(u)
          || (/octet-stream/i.test(ct) && /gov\.gr|document|download|file/i.test(u));
        if (maybe) pending.set(requestId, { url: u, ct });
      } catch { /* ignore */ }
    });
    session.on("Network.loadingFinished", async (ev) => {
      if (pdfBuf || !ev?.requestId || !pending.has(ev.requestId)) return;
      try {
        const { body, base64Encoded } = await session.send("Network.getResponseBody", {
          requestId: ev.requestId,
        });
        const buf = Buffer.from(body || "", base64Encoded ? "base64" : "utf8");
        if (looksLikePdfBuffer(buf)) pdfBuf = buf;
      } catch { /* ignore */ }
    });
  } catch { /* no CDP */ }
  return {
    get buffer() { return pdfBuf; },
    async wait() {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (pdfBuf) return pdfBuf;
        await sleep(200);
      }
      return pdfBuf;
    },
    async dispose() {
      try { await session?.detach(); } catch { /* ignore */ }
    },
  };
}

/** Κλικ στοιχείου + σύλληψη PDF από CDP/response/download/popup/blob (έως timeoutMs). */
export async function capturePdfAfter(page, triggerFn, timeoutMs = 22000) {
  let pdfBuf = null;
  const context = page.context();
  const tracked = new Set([page]);
  const cdp = await startCdpPdfCapture(page, timeoutMs);

  const take = (buf) => {
    if (!pdfBuf && looksLikePdfBuffer(buf)) pdfBuf = buf;
  };

  const onResponse = async (res) => {
    if (pdfBuf) return;
    const body = await bufferFromResponse(res);
    if (body) take(body);
  };
  const wirePage = async (p) => {
    tracked.add(p);
    p.on("response", onResponse);
    await installPdfSniffer(p);
  };
  const onPage = async (popup) => {
    try {
      await wirePage(popup);
      await popup.waitForLoadState("domcontentloaded", { timeout: Math.min(8000, timeoutMs) }).catch(() => {});
      const u = popup.url();
      if (/^https?:/i.test(u)) {
        const via = await fetchPdfViaRequest(page, u);
        if (via) take(via);
      }
      const pulled = await pullPdfFromPage(popup);
      if (pulled) take(pulled);
    } catch { /* ignore */ }
  };

  await installPdfSniffer(page);
  page.on("response", onResponse);
  context.on("page", onPage);
  const downloadP = page.waitForEvent("download", { timeout: timeoutMs }).catch(() => null);
  try {
    await triggerFn();
    const dl = await Promise.race([
      downloadP,
      cdp.wait(),
      (async () => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
          if (pdfBuf || cdp.buffer) {
            if (cdp.buffer) take(cdp.buffer);
            return null;
          }
          for (const p of [...tracked]) {
            if (p.isClosed?.()) continue;
            const pulled = await pullPdfFromPage(p);
            if (pulled) {
              take(pulled);
              return null;
            }
            try {
              const u = p.url();
              if (/^https?:/i.test(u) && (/\.pdf(\?|$)/i.test(u) || /pdf|document|download/i.test(u))) {
                const via = await fetchPdfViaRequest(page, u);
                if (via) {
                  take(via);
                  return null;
                }
              }
            } catch { /* ignore */ }
          }
          await sleep(300);
        }
        return null;
      })(),
    ]);
    if (cdp.buffer) take(cdp.buffer);
    if (dl && !pdfBuf) {
      const stream = await dl.createReadStream();
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      take(Buffer.concat(chunks));
    }
  } finally {
    page.off("response", onResponse);
    context.off("page", onPage);
    for (const p of tracked) {
      try { p.off("response", onResponse); } catch { /* ignore */ }
    }
    await cdp.dispose();
  }
  if (!pdfBuf?.length) return { ok: false, error: "Δεν συνελήφθη PDF" };
  return {
    ok: true,
    base64: Buffer.from(pdfBuf).toString("base64"),
    contentType: "application/pdf",
    filename: "document.pdf",
  };
}

export async function scrapeCandidateProfile(page, { afm, fullName, fullNameLatin, stayOnProfile = false, allowExtension = false } = {}) {
  const digits = String(afm || "").replace(/\D/g, "");
  await gotoCandidates(page);
  if (digits) {
    let searched = null;
    for (let a = 0; a < 8; a += 1) {
      searched = await page.evaluate(buildAfmSearchScript(digits));
      if (searched?.ok) break;
      await sleep(600);
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 12000) {
      const found = await page.evaluate((d) => (document.body?.innerText || "").replace(/\D/g, "").includes(d), digits);
      if (found) break;
      await sleep(400);
    }
  }

  const opened = await page.evaluate(buildOpenDetailScript({ afm: digits, fullName, fullNameLatin, allowExtension }));
  if (!opened?.ok) return opened;

  let createPairs = [];
  const tNav = Date.now();
  while (Date.now() - tNav < 18000) {
    if (/\/view(\?|$|\/)/i.test(page.url()) && !/\/create/i.test(page.url())) break;
    if (/\/create(\?|$|\/)/i.test(page.url())) {
      const tCreate = Date.now();
      while (Date.now() - tCreate < 6000) {
        try {
          const cp = await page.evaluate(PROFILE_SCRIPT);
          if (Array.isArray(cp?.pairs) && cp.pairs.length) {
            createPairs = cp.pairs;
            const hasContact = cp.pairs.some((p) => /email|κινητ|τηλεφων/i.test(String(p?.label || "")));
            if (hasContact) break;
          }
        } catch { /* ignore */ }
        await sleep(500);
      }
      const rewritten = page.url().replace(/\/create(?=\?|$|\/)/i, "/view");
      await page.goto(rewritten, { waitUntil: "domcontentloaded" }).catch(() => {});
    }
    await sleep(400);
  }

  await sleep(1000);
  for (let w = 0; w < 6; w += 1) {
    await page.evaluate((n) => window.scrollTo(0, Math.min(document.body.scrollHeight, 1200 + n * 400)), w);
    await sleep(400);
  }

  let profile = await page.evaluate(PROFILE_SCRIPT);
  for (let i = 0; i < 3; i += 1) {
    const n = Array.isArray(profile?.practicalExams) ? profile.practicalExams.length : 0;
    if (n > 0) break;
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(800);
    profile = await page.evaluate(PROFILE_SCRIPT);
  }

  if (createPairs.length) {
    profile = {
      ...(profile || {}),
      pairs: [...(Array.isArray(profile?.pairs) ? profile.pairs : []), ...createPairs],
    };
  }
  if (!stayOnProfile) await gotoCandidates(page).catch(() => {});
  return { ok: true, profile };
}
