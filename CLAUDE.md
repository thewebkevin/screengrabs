# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A Node.js CLI utility that batch-converts web pages to PDF and merges them into a single document. The main script is `webpages-to-pdf.js`.

## Running

```bash
node webpages-to-pdf.js urls.txt compiled.pdf
```

- First argument: path to a text file with one URL per line (blank lines and `#` comments are ignored)
- Second argument: output PDF filename (defaults to `compiled.pdf`)
- Intermediate per-page PDFs are written to `out/` before being merged

Install dependencies with:
```bash
npm install
```

## Architecture

Everything lives in `webpages-to-pdf.js` as a single-file script with four cooperating functions:

1. **`readUrls(filePath)`** — parses the URL list file
2. **`cleanupOverlays(page)`** — dismisses cookie banners (OneTrust), hides modals/overlays/sticky headers via injected CSS, and disables animations so the printed layout is clean
3. **`ensureContentLoaded(page)`** — slowly scrolls the page to fire IntersectionObserver lazy loaders, then force-promotes `data-src`/`data-srcset` attributes to live `src`/`srcset`, and waits for images to decode
4. **`urlToPdf(page, url, outPath)`** — navigates with Puppeteer (`networkidle2`, 120 s timeout), calls the above two helpers, then renders to PDF (Letter format, 0.5 in margins, `printBackground: true`)
5. **`mergePdfs(pdfPaths, outPath)`** — uses pdf-lib to concatenate all per-page PDFs in order

`main()` wires these together: reads URLs → creates `out/` → opens a single Puppeteer browser/page → iterates URLs sequentially → closes browser → merges → writes final PDF.

## Key Configuration Points

All tunable values are inline constants in `webpages-to-pdf.js`:

| Concern | Location | Default |
|---|---|---|
| Parallel pages | `CONCURRENCY` constant (top of file) | `3` |
| Page format | `page.pdf({ format })` | `"Letter"` |
| Margins | `page.pdf({ margin })` | 0.5 in / 0.6 in bottom |
| Viewport | `page.setViewport(...)` | 1400 × 900, scale 2× |
| Navigation timeout | `page.goto(..., { timeout })` | 120 000 ms |
| Media type | `page.emulateMediaType(...)` | `"screen"` |

## Dependencies

- **puppeteer** — headless Chrome for page rendering
- **pdf-lib** — PDF merging
- **sharp** — installed but not currently used in the script
