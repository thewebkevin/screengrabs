#!/usr/bin/env node
/**
 * webpages-to-pdf.js
 *
 * Usage:
 *   node webpages-to-pdf.js urls.txt compiled.pdf
 *
 * urls.txt: one URL per line (blank lines and # comments allowed)
 */

const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");
const { PDFDocument } = require("pdf-lib");

// Number of browser pages to run in parallel
const CONCURRENCY = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readUrls(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

/* ------------------------------
   CLEANUP: banners, stickies, popups
------------------------------ */
async function cleanupOverlays(page) {
  // Try clicking common consent buttons (best-effort)
  const clickSelectors = [
    "#onetrust-accept-btn-handler",
    "button#onetrust-accept-btn-handler",
    "#onetrust-reject-all-handler",
    "button[aria-label='Close']",
    "button[title='Close']",
  ];

  for (const sel of clickSelectors) {
    const el = await page.$(sel);
    if (el) {
      try {
        await el.click({ delay: 30 });
        await sleep(200);
        break;
      } catch (_) {}
    }
  }

  // Remove common overlays/sticky UI for clean printing
  await page.addStyleTag({
    content: `
      /* cookie/consent frameworks */
      [id*="cookie" i], [class*="cookie" i],
      [id*="consent" i], [class*="consent" i],
      [id*="onetrust" i], [class*="onetrust" i],
      .ot-sdk-container, .ot-sdk-row,
      .onetrust-pc-dark-filter, .onetrust-pc-sdk,
      #onetrust-banner-sdk, #onetrust-consent-sdk, #onetrust-pc-sdk, #ot-sdk-btn-floating,

      /* generic modals/drawers/overlays */
      [role="dialog"], [aria-modal="true"],
      .modal, .overlay, .drawer,

      /* sticky headers/footers that love to duplicate */
      header, nav,
      [style*="position:fixed" i],
      [style*="position: sticky" i]
      {
        display: none !important;
        visibility: hidden !important;
        opacity: 0 !important;
        pointer-events: none !important;
      }

      html, body { scroll-behavior: auto !important; }
      body { padding-bottom: 0 !important; }
    `,
  });

  // Stop layout jitter / animations
  await page.addStyleTag({
    content: `* { animation: none !important; transition: none !important; }`,
  });

  await sleep(150);
}

/* ------------------------------
   LAZY LOAD: scroll + force data-src/srcset
------------------------------ */
async function ensureContentLoaded(page) {
  // Scroll slowly to trigger IntersectionObserver lazy loaders
  await page.evaluate(async () => {
    const sleepInPage = (ms) => new Promise((r) => setTimeout(r, ms));
    window.scrollTo(0, 0);
    await sleepInPage(300);

    const distance = 900;
    const maxScrolls = 240;
    for (let i = 0; i < maxScrolls; i++) {
      window.scrollBy(0, distance);
      await sleepInPage(200);
      const { scrollTop, scrollHeight, clientHeight } = document.documentElement;
      if (scrollTop + clientHeight >= scrollHeight - 5) break;
    }

    await sleepInPage(800);
    window.scrollTo(0, 0);
    await sleepInPage(300);
  });

  // Force common lazy patterns
  await page.evaluate(() => {
    document.querySelectorAll("img").forEach((img) => {
      const ds =
        img.getAttribute("data-src") ||
        img.getAttribute("data-lazy-src") ||
        img.getAttribute("data-original");

      if (ds && (!img.getAttribute("src") || img.getAttribute("src") === "")) {
        img.setAttribute("src", ds);
      }

      const dss =
        img.getAttribute("data-srcset") ||
        img.getAttribute("data-lazy-srcset");

      if (dss && (!img.getAttribute("srcset") || img.getAttribute("srcset") === "")) {
        img.setAttribute("srcset", dss);
      }

      if (img.getAttribute("loading") === "lazy") {
        img.setAttribute("loading", "eager");
      }
    });
  });

  // Give requests time to start + images time to decode
  await sleep(600);

  await page.evaluate(async () => {
    const imgs = Array.from(document.images || []);
    await Promise.allSettled(
      imgs.map(async (img) => {
        try {
          if (img.decode) await img.decode();
        } catch (_) {}
      })
    );
  });

  await sleep(200);
}

/* ------------------------------
   Render one URL to a PDF via page.pdf()
------------------------------ */
async function urlToPdf(page, url, outPath) {
  await page.goto(url, { waitUntil: "networkidle2", timeout: 120000 });

  // Set a stable viewport for consistent layout
  await page.setViewport({ width: 1400, height: 900, deviceScaleFactor: 2 });

  await cleanupOverlays(page);
  await ensureContentLoaded(page);

  // Print mode: often cleaner. If it looks worse on your site, switch to "screen".
  if (page.emulateMediaType) {
    await page.emulateMediaType("screen");
  }

  // IMPORTANT: printBackground so images/colors render
  const pdfBuffer = await page.pdf({
    format: "Letter",            // change to "A4" if you prefer
    printBackground: true,
    margin: {
      top: "0.5in",
      right: "0.5in",
      bottom: "0.6in",
      left: "0.5in",
    },
    preferCSSPageSize: true,
  });

  fs.writeFileSync(outPath, pdfBuffer);
}

/* ------------------------------
   Merge PDFs
------------------------------ */
async function mergePdfs(pdfPaths, outPath) {
  const merged = await PDFDocument.create();

  for (const p of pdfPaths) {
    const bytes = fs.readFileSync(p);
    const doc = await PDFDocument.load(bytes);
    const copied = await merged.copyPages(doc, doc.getPageIndices());
    copied.forEach((pg) => merged.addPage(pg));
  }

  fs.writeFileSync(outPath, await merged.save());
}

/* ------------------------------
   MAIN
------------------------------ */
async function main() {
  const urlsFile = process.argv[2];
  const outFinalPdf = process.argv[3] || "compiled.pdf";

  if (!urlsFile) {
    console.error("Usage: node webpages-to-pdf.js urls.txt compiled.pdf");
    process.exit(1);
  }

  const urls = readUrls(urlsFile);
  if (!urls.length) {
    console.error("No URLs found.");
    process.exit(1);
  }

  const workDir = path.join(process.cwd(), "out");
  fs.mkdirSync(workDir, { recursive: true });

  // Pre-populate results array; skip URLs that already have a PDF
  const perUrlPdfs = new Array(urls.length).fill(null);
  const queue = [];

  for (let i = 0; i < urls.length; i++) {
    const p = path.join(workDir, `doc_${String(i + 1).padStart(3, "0")}.pdf`);
    if (fs.existsSync(p)) {
      perUrlPdfs[i] = p;
      console.log(`[${i + 1}/${urls.length}] Skipping (exists): ${urls[i]}`);
    } else {
      queue.push({ url: urls[i], i });
    }
  }

  const browser = await puppeteer.launch({ headless: true });

  async function worker() {
    let page = await browser.newPage();
    try {
      while (queue.length) {
        const { url, i } = queue.shift();
        const perPdf = path.join(workDir, `doc_${String(i + 1).padStart(3, "0")}.pdf`);
        console.log(`[${i + 1}/${urls.length}] PDF: ${url}`);
        try {
          await urlToPdf(page, url, perPdf);
          perUrlPdfs[i] = perPdf;
        } catch (err) {
          console.error(`  ERROR [${i + 1}]: ${err.message}`);
          // Reset page after failure so subsequent URLs aren't affected
          try { await page.close(); } catch (_) {}
          page = await browser.newPage();
        }
      }
    } finally {
      try { await page.close(); } catch (_) {}
    }
  }

  try {
    const concurrency = Math.min(CONCURRENCY, queue.length || 1);
    await Promise.all(Array.from({ length: concurrency }, worker));
  } finally {
    await browser.close();
  }

  const successPdfs = perUrlPdfs.filter(Boolean);
  if (!successPdfs.length) {
    console.error("No PDFs generated.");
    process.exit(1);
  }

  console.log(`\nMerging ${successPdfs.length} PDFs...`);
  await mergePdfs(successPdfs, outFinalPdf);

  console.log("Done.");
  console.log(`Output: ${path.resolve(outFinalPdf)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
