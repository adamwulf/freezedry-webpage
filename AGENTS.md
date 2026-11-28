# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Chrome extension (Manifest V3) that saves the current page in four formats: a self-contained freeze-dried `.html`, a Markdown `.md`, a single-page `.pdf`, and a full-page `.png`. Chrome-only. The feature set moved here from the Better Canvas (Rice) extension so that one can stay Canvas-only.

## Development

There is no build step and no lint. All files are plain JavaScript. The root `package.json` has no dependencies or scripts: it only lists the library files (and `LIBRARY.md`) for callers that install this repository as a git dependency. The vendored libraries are committed as-is in `extension/src/vendor/`. The optional regression tests (browser tests for form capture, the viewport-height freeze, the Markdown export, and the capture library's options, plus a Node test of the library files under linkedom) are documented in README.md.

To test a change:

1. First time only: open `chrome://extensions`, turn on Developer mode, click **Load unpacked**, and select the `extension/` folder.
2. After each edit, click the reload button for the extension on `chrome://extensions`.
3. Click the toolbar button on a real page and run the affected action. The popup status line shows the result or the error.

Debug output: the service worker logs with the `[FreezeDry]` prefix (open its console from the "service worker" link on `chrome://extensions`). Content-script errors appear in the page's own DevTools console. Caution: the PDF and PNG exports fail while DevTools is attached to the tab — close DevTools before you run them.

## Architecture

One entry point: the popup (`extension/src/popup/popup.js`) checks the active tab, then sends each of the four actions down one of two paths.

**Content-script path (freeze-dry HTML, Markdown).** The popup injects file groups in sequence with `chrome.scripting.executeScript` into the tab's isolated world: helper classic scripts first (they define the globals `FDImageOptimizer`, `FDViewportUnits`, `FDViewportFreeze`, `FDCapture`, `FDMarkdown`, `Readability`, `TurndownService`, `turndownPluginGfm`), then the action script (`content/capture-page.js` or `content/export-markdown.js`). Each action script is one self-invoking async IIFE; its completion value is the result object the popup awaits.

Capture core (`extension/src/lib/capture-core.js`): `FDCapture.freezeDryPage(doc, options)` runs the whole capture — CSSOM and form-value snapshots, the viewport-height freeze, the capture meta tag, and the hard deadline — with the freeze-dry module and a `fetchResource` the caller passes in. It builds freeze-dry's `FreezeDryer` class itself (falling back to `freezeDry()` when only the function is there) so Allume can reach the clone before the crawl. `capture-page.js` is only the extension adapter: the bundle import, the worker fetch with the WebP pass, the filename, and the download.

Markdown core (`extension/src/lib/markdown-core.js`): all of the Markdown export's extraction, image inlining, conversion, and header live here, behind `FDMarkdown.pageToMarkdown(doc, options)` and `FDMarkdown.composeDocument(result, options)`. `export-markdown.js` is only the extension adapter: the `fetchImage` hook (through the worker), the `optimizeImage` hook (`FDImageOptimizer`), the filename, and the download. websnap loads the core and the three vendored Markdown libraries by path from a pinned commit, through an indirect eval, and calls `pageToMarkdown(document)` with no options, reading `{ body, title, byline, mode, articleTextLength }`. So keep the core free of `chrome.*`, `fetch`, download code, and other library files, assign its global through `globalThis`, keep those paths stable, and keep the no-options call byte-identical: nothing measured, scanned, or fetched, and no timer (websnap runs pages with JavaScript disabled, where timer callbacks never fire).

**Service-worker path (PDF, PNG).** The popup sends `FD_EXPORT_PDF` / `FD_EXPORT_PNG` to `extension/src/background/serviceworker.js`. Only the worker can use `chrome.debugger`, which `Page.printToPDF` and `Page.captureScreenshot` require. The two exports share the measurement, pre-scroll, delivery, and saver helpers (the "shared export delivery" section of the worker).

Rules that hold across all four actions:

- The download always starts in the page (an injected saver plus a blob URL) — never in the popup or the worker. This keeps an export alive after the popup closes and avoids the `downloads` permission. Do not move download logic out of the page.
- Every action resolves with `{ ok, filename, bytes, mode?, warning?, error? }`. The popup renders that object. Keep new results in this shape.
- Content scripts cannot read cross-origin sub-resources (CORS). They message the worker (`FD_FETCH_RESOURCE`), which fetches with the `<all_urls>` host permission and returns base64 bytes. The worker's SSRF guard is deliberately lexical (name-based); this limit is accepted — keep the guard as-is.

Worker message protocol (`chrome.runtime.onMessage`): `FD_FETCH_RESOURCE`, `FD_EXPORT_PDF`, `FD_EXPORT_PNG`, and `FD_COLOR_SCHEME`. The last one comes from the offscreen document (`extension/src/offscreen/`), which watches `prefers-color-scheme` because service workers have no `matchMedia`; the worker swaps the toolbar icon to match the light or dark toolbar.

Vendored libraries (`extension/src/vendor/` — read its README before you touch them):

- `freeze-dry.js` is an ES module loaded with `import(chrome.runtime.getURL("src/vendor/freeze-dry.js"))`. The path is hard-coded in `capture-page.js` and must stay listed under `web_accessible_resources` in `manifest.json` — change both together or neither. Its first lines are a required `process` shim; re-prepend the shim if you replace the bundle.
- `readability.js`, `turndown.js`, and `turndown-plugin-gfm.js` are classic scripts (plain globals) that the popup injects; they need no `web_accessible_resources` entry.

Image optimization (`extension/src/lib/image-optimizer.js`): the shared `FDImageOptimizer` global mirrors the Allume extension's pipeline (jpeg/png re-encode to webp at 0.82, kept only when it saves enough bytes). One deliberate divergence: the Markdown export may downscale an image to its rendered size; freeze-dry must never resize, because intrinsic raster size participates in layout when the archived page reloads.

Viewport-height freeze (`extension/src/lib/viewport-units.js`, the CSS rewriter, plus `extension/src/lib/viewport-freeze.js`, the `FDViewportFreeze.create(doc)` object whose `census`, `beforeDry`, `rewriteStylesheet`, `afterDry`, and `dispose` steps the capture calls): also ported from Allume. The archive renders as if its viewport height were always the capture height, while the width stays live. Allume renders at the capture width, so two parts deliberately diverge from it: the width-axis variables hold `1vw`, not capture-time px; and the initial-containing-block pins freeze a box's vertical frame (a percentage top as px, the bottom edge of a bottom inset that matches the layout, percentage heights and min-/max-heights as px, a fill-keyword height at its used height), never a used height that content, an image's aspect ratio or width-based padding could change. An `anchor()` bottom inset fails the layout check and stays as authored. The order of steps matters:

1. The censuses (`census`) run immediately before freeze-dry clones the document, so the element paths they record match the clone.
2. During the crawl, each linked or `@imported` sheet's own `dryResource` call rewrites its units through `resource.string` (`rewriteStylesheet`). This happens before the root document dries.
3. In the root's `dryResource`, the two path-based applies (initial-containing-block pins, writing-mode axes; `beforeDry`) run first, before `materializeFormValues` and `resource.dry()` change the tree.
4. After `dry()` and `materializeCssom` (`afterDry`): the CSS rewrites (`<style>`, inline styles, linked-sheet media, media attributes), then the root-height bake, which uses no paths.

These steps depend on freeze-dry internals; see `LIBRARY.md` ("freeze-dry 1.0.0 internals relied on") before you replace the bundle.

Library contract (`LIBRARY.md`): the four files in `package.json`'s `"files"` (`markdown-core.js`, `viewport-units.js`, `viewport-freeze.js`, `capture-core.js`) are imported by Allume's extension (Chrome and Safari) by path at a pinned commit and run in its node tests under linkedom, so keep those paths stable too. Each file is one IIFE that assigns one global on `globalThis`, with no `import`/`export` and nothing run at load; it makes no `chrome.*` call, download, or request of its own, and reads only the document it is given and its `defaultView`. When you change a library function's options, results, or order of steps, update `LIBRARY.md` in the same commit, and run `tests/library-node.cjs` and `tests/capture-options.cjs`.

## Conventions

- Operational limits are named constants at the top of each file or section (`MAX_EXPORT_BYTES`, `MAX_CAPTURE_PX`, `EXPORT_DEADLINE_MS`, `MIN_ARTICLE_CHARS`, …). Change the constant, not scattered literals.
- `README.md` is the primary documentation, and its "Known limits" section is the authoritative list of accepted limitations. When a change adds or removes a feature, a permission, or a limit, update the README in the same commit.
- File-top comments explain why each design decision holds (for example, why downloads start in the page). Keep them accurate when behavior changes.
