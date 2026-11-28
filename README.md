# Freeze-Dry Webpage

A Chrome extension (Manifest V3) that saves the current web page in four
formats:

- **Freeze-dry this page** — one self-contained `.html` file. All images,
  styles, and fonts are inlined as `data:` URIs and scripts are stripped, so
  the file shows the page as it was at capture time, offline, in any browser.
  Current input and textarea values, checkbox/radio states, and single/multiple
  select choices are saved, including controls outside a `<form>` and in
  readable same-origin frames loaded via `src`. A password field, and a
  field whose `autocomplete` marks it as a password, a one-time code, or a
  card's number, security code, or expiry, is never saved: it is blank in
  the file. Other fields are saved as typed (see Known limits). The viewport height is frozen
  at its capture-time value: `vh`-family units, height media queries, a root
  `height: 100%`, and boxes sized against the viewport keep the layout they
  had at capture, in a window of any height. The width stays live.
- **Export as Markdown** — one readable `.md` file. The extension extracts the
  article content (Readability) and converts it to GitHub-flavored Markdown
  (Turndown). The site-wide `<header>` and `<footer>` are left out before
  Readability runs, so the site footer's paragraph cannot pass for the
  article. A page that is not
  an article (a dashboard, a list) is converted
  whole, with hidden elements and interactive chrome removed. Images are
  inlined as `data:` URIs in reference-style definitions at the bottom of the
  file.
- **Export as PDF** — one `.pdf` file with a SINGLE page that has the full
  page dimensions, not the Letter/A4 pagination that print-to-PDF forces. The
  service worker drives the tab over the `chrome.debugger` API: it measures
  the page, emulates `screen` media (so print stylesheets do not change the
  layout), and calls `Page.printToPDF` with the paper size set to the page
  size. The output is vector — text stays selectable and searchable.
- **Export as PNG** — one `.png` image of the full page, top to bottom, not
  just the visible viewport. Same `chrome.debugger` pipeline as the PDF
  export, with `Page.captureScreenshot` (`captureBeyondViewport` plus a clip
  covering the whole document) in place of `Page.printToPDF`. The device
  scale factor is pinned to 1 during the capture, so one CSS px is one image
  px regardless of the display's DPI. The output is raster — use the PDF
  export when text must stay selectable.

This feature set moved here from the Better Canvas (Rice) extension, so that
extension can stay focused on Canvas LMS tweaks only.

## Install (load unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder of this repo.
4. Pin the toolbar button. Click it on any page to open the menu.

There is no build step. All files are plain files, and the vendored libraries
are committed as-is (see `extension/src/vendor/README.md`).

## Layout

- `extension/manifest.json` — MV3 manifest.
- `extension/src/popup/` — the toolbar-button menu (entry point). It checks
  the active tab and injects the content scripts with
  `chrome.scripting.executeScript`.
- `extension/src/content/capture-page.js` — the freeze-dry action. It loads
  the vendored freeze-dry bundle with a dynamic `import()`, runs the capture
  library with a `fetchResource` that goes through the service worker (and
  re-encodes eligible images as webp), and downloads the `.html` from the
  page.
- `extension/src/lib/capture-core.js` — the `FDCapture` global, the capture
  itself: it snapshots the live CSSOM and form values, runs freeze-dry (which
  the caller passes in) to inline every sub-resource, freezes the viewport
  height through `FDViewportFreeze`, and stamps the capture meta tag. It makes
  no extension calls, so Allume's extension can import it.
- `extension/src/lib/markdown-core.js` — the `FDMarkdown` global, the
  Markdown export's extraction and conversion (the article-vs-page choice,
  Readability or the full-page cleanup, image inlining through caller hooks,
  Turndown, and the file header). It makes no extension calls, so other tools
  can load it unmodified (websnap pins this repository and loads it by path,
  with the three vendored Markdown libraries).
- `extension/src/content/export-markdown.js` — the Markdown action: it runs
  the core with the extension's image fetch and optimizer hooks and starts
  the download.
- `extension/src/lib/image-optimizer.js` — the shared `FDImageOptimizer`
  global. Both actions use it to re-encode jpeg/png images as webp when that
  saves enough bytes.
- `extension/src/lib/viewport-units.js` — the `FDViewportUnits` global, the
  CSS rewriter for the freeze-dry action's viewport-height freeze. It rewrites
  `vh`, `vmin`, `vmax`, `vb`, and `vi` lengths (and their `d`/`s`/`l` forms)
  to `var()` lengths and freezes height media features. Ported from the
  Allume extension.
- `extension/src/lib/viewport-freeze.js` — the `FDViewportFreeze` global, the
  rest of the viewport-height freeze: the censuses of the live page, the
  initial-containing-block pins, the writing-mode axes, the root-height bake,
  and the in-place CSS rewrites of the clone, run from freeze-dry's
  `dryResource` hook.
- `extension/src/background/serviceworker.js` — four jobs. First, the
  cross-origin fetch proxy: content scripts cannot read cross-origin
  sub-resources (CORS), so the worker fetches them with the extension's host
  permission and returns base64 bytes (`command: "FD_FETCH_RESOURCE"`, with an
  SSRF guard that refuses internal / loopback / link-local hosts). Second, the
  whole PDF export (`command: "FD_EXPORT_PDF"`): only the worker can use
  `chrome.debugger`, so it pre-scrolls the page for lazy content, attaches,
  prints, streams the bytes out, and injects a small saver that starts the
  download in the page. Third, the PNG export (`command: "FD_EXPORT_PNG"`):
  the same pipeline with `Page.captureScreenshot` in place of
  `Page.printToPDF`; the two exports share the delivery/saver helpers. Fourth,
  the toolbar-icon switcher (`command: "FD_COLOR_SCHEME"`): swap the action
  icon to match the light or dark toolbar.
- `extension/src/offscreen/` — a minimal offscreen document that watches
  `prefers-color-scheme` and reports changes to the service worker. Service
  workers have no `matchMedia`, and stable Chrome cannot declare per-theme
  action icons in the manifest, so this document is the supported workaround.
- `extension/src/vendor/` — vendored freeze-dry, Readability, Turndown, and
  turndown-plugin-gfm bundles.
- `extension/icons/` — toolbar icons. Two sets from the same box glyph:
  black (`iconNN.png`, for the light toolbar) and white
  (`iconNN-white.png`, for the dark toolbar), each in 16/32/48/128.

### Hard-coded path

`capture-page.js` runs `import(chrome.runtime.getURL("src/vendor/freeze-dry.js"))`.
Keep `src/vendor/freeze-dry.js` at that exact path AND listed in
`web_accessible_resources` in the manifest, or change the string and the
manifest together.

websnap also loads files from this repository by path, at a pinned commit:
`extension/src/lib/markdown-core.js` and the three vendored Markdown libraries
(`extension/src/vendor/readability.js`, `turndown.js`, and
`turndown-plugin-gfm.js`). Moving or renaming any of them breaks websnap's
next pin update.

Allume's extension loads the four library files by path from its pinned
commit: `extension/src/lib/markdown-core.js`, `viewport-units.js`,
`viewport-freeze.js`, and `capture-core.js`. Moving or renaming any of them
(or changing `package.json`'s `"files"`) breaks Allume's next pin update.

## Using the capture and Markdown code as a library

The four files in `package.json`'s `"files"` (`markdown-core.js`,
`viewport-units.js`, `viewport-freeze.js`, and `capture-core.js`, all in
`extension/src/lib/`) make no extension calls. Other tools can load them
unchanged: websnap pins this repository and injects the Markdown core, and
Allume's browser extension installs it as a git dependency
(`"freezedry-webpage": "github:adamwulf/freezedry-webpage#<commit-sha>"`).
`LIBRARY.md` is the contract: each function's options and results, the order
of the capture's steps, what the viewport-height freeze covers, the
freeze-dry internals it relies on, and the engines it has been run in.

## Form capture regression test

`tests/form-values.cjs` exercises the capture script and vendored freeze-dry
bundle in Chromium, then reopens the archive with JavaScript disabled and
external requests blocked. It checks edited/cleared controls, same-origin frames,
capture-time values, that password, one-time-code, and card fields reach the
archive blank, and that the live page remains untouched.

With Playwright and its Chromium browser installed, run
`node tests/form-values.cjs`. If Playwright is installed outside this repository,
pass its module directory as the first argument:
`node tests/form-values.cjs /path/to/node_modules/playwright`.

## Viewport-height regression test

`tests/viewport-height.cjs` captures each `.html` page in
`tests/viewport-fixtures/` in Chromium at 1000×800, reopens the archive, and
measures every marked box (`data-viewport-check`).
The archive must match the live page at the capture viewport, keep that
geometry at window heights 600/1200/1408/2400, and match the live page at
1300×800 and 700×800 (the width stays live). A fixture whose `<html>` carries
`data-viewport-orientation-frozen` uses orientation or aspect-ratio queries,
which keep their capture-time answer, so it skips the 700-wide (portrait)
check. Run it the same way as the form test:
`node tests/viewport-height.cjs [/path/to/node_modules/playwright]`. Add a
comma-separated list of fixture names as a second argument to run a subset.
A marker that the live page never moves across the window heights tests
nothing about the height freeze in Chromium. If its archive does not drift at
any height or width either, it is reported `INERT` (neither pass nor fail),
unless it carries `data-viewport-guard`, which makes it a `PASS`.

## Markdown export regression test

`tests/markdown-export.cjs` runs the Markdown export (with the vendored
libraries, the image optimizer, and the Markdown core, injected in the popup's order) on each
`.html` page in `tests/markdown-fixtures/` in Chromium and checks the `.md` it
would download. A fixture marks the text it expects: `data-md-expect="present"`
or `"absent"` on an element, and optionally `data-md-mode="article"` or
`"page"` on `<html>` for the path the export must take. A marker must be one
block of plain text: a heading or a paragraph of text alone, or one that is
shown and holds only shown links and spans (laid out, visible, and without
a `hidden`, `aria-hidden`, or `role` attribute, and not a `rel` or
`itemprop` "author" link, which Readability moves to the byline). A list, a
whole footer, a
hidden element with links inside, an element with hidden or ARIA-role text
inside, or an element with no text fails as a bad marker, because its text
could never match the Markdown.
An `"absent"` check proves only that the marker's whole text is missing. Run it the same way as
the form test: `node tests/markdown-export.cjs [/path/to/node_modules/playwright]`,
with a comma-separated list of fixture names as an optional second argument.

## Library tests

`tests/capture-options.cjs` runs `FDCapture.freezeDryPage` in Chromium with
the options the extension itself never passes: the `FreezeDryer` class,
`prepareClone`, `processSubresource`, a `fetchResource` that returns a Blob,
`null`, or a promise that never settles, `metaName: null`, an async caller
`dryResource`, `url`, and the `freezeDry()` fallback. Run it the same way as
the form test: `node tests/capture-options.cjs [/path/to/node_modules/playwright]`.

`tests/library-node.cjs` needs no browser, only linkedom
(`npm install linkedom` anywhere). It checks that each library file loads as
a strict ES module and as a classic script, and that
`FDMarkdown.pageToMarkdown` and the capture snapshots run on a document with
no layout. Run `node tests/library-node.cjs [/path/to/node_modules/linkedom]`.

## Permissions

- `action` with `default_popup` — the menu.
- `background.service_worker` — the fetch proxy, the PDF and PNG exports, and
  the toolbar-icon switcher.
- `permissions: ["activeTab", "scripting"]` — inject the content scripts from
  the popup.
- `permissions: ["offscreen"]` — create the color-scheme watcher document
  that keeps the toolbar icon visible on light and dark toolbars.
- `permissions: ["debugger"]` — the PDF and PNG exports only. `Page.printToPDF`
  with a custom paper size and `Page.captureScreenshot` beyond the viewport
  are DevTools-protocol commands; no other extension API can make an
  unpaginated PDF or a full-page screenshot in one piece. Chrome shows its
  "started debugging this browser" bar while an export runs; the bar goes away
  when the export ends.
- `host_permissions: ["<all_urls>"]` — the worker fetches sub-resources on any
  host to inline them.
- `web_accessible_resources` for `src/vendor/freeze-dry.js` only — the one
  file loaded with `chrome.runtime.getURL()` + `import()`.

## Known limits

- `chrome://` pages, the Chrome Web Store, and `view-source:` pages cannot be
  scripted; the menu shows a short "can't be saved" message for them.
- `file://` pages work only when the "Allow access to file URLs" toggle for
  the extension is on.
- Freeze-dry has a hard 90 s deadline, so one dead sub-resource cannot hang a
  capture forever.
- Freeze-dried HTML includes entered form values, hidden fields included, but
  never a password field or a field whose `autocomplete` marks a password,
  a one-time code, or a card's number, security code, or expiry
  (`current-password`, `new-password`, `one-time-code`, `cc-number`,
  `cc-csc`, `cc-exp`, `cc-exp-month`, `cc-exp-year`). The check reads only
  the field's type and `autocomplete`. So an unmarked one-time-code or card
  field, or a password a "show password" toggle turned into `type=text`
  without one of those tokens, is saved like any other text. A `<select>`
  (such as a card expiry month) keeps its choice, and hidden, checkbox,
  radio, and button inputs are saved as usual. Only form controls are
  cleared: text the page shows elsewhere, such as a card preview that
  mirrors the number as it is typed, is saved as shown. Markup that freeze-dry keeps
  as text is saved as the page wrote it: the `srcdoc` of a frame the page
  cannot read, of a frame inside a fetched (cross-origin or sandboxed)
  frame, or of a frame inside an inline frame that freeze-dry does not
  process on its own (most of them), and a frame's original
  `data:` URL. Typing does not change that text, but a page script
  that copies typed text into it puts that text in the file. The PDF and PNG exports show
  the page as it looks, card numbers included (a password shows as dots).
  File picker selections and uploaded file contents are not preserved.
  Checkboxes retain their checked state, but the script-only indeterminate
  appearance is not preserved. A single-select dropdown with no selection is saved with
  an empty hidden option to keep it blank. Live form state in cross-origin
  frames and shadow DOM is not captured. Inline (`srcdoc`) and `about:blank`
  frames have a pre-existing freeze-dry serialization limitation: quoted
  attributes are double-escaped, so their content is not reliably preserved.
- The viewport-height freeze covers the top document only. A frame keeps
  resolving its own CSS against its own frame box, which the archive holds at
  its captured size. Media queries on `orientation` and `aspect-ratio` keep
  their capture-time answer, also when the archive opens at a different width.
  Height media are frozen in stylesheets and in `<style media>` / `<link
  media>` attributes only; a `<picture><source media>` keeps its own query.
  Fixed-position elements still attach to the window (a bottom bar sits at
  the bottom of whatever window opens the file). The freeze reads the computed
  style of every element, so very large pages take longer to capture.
- Some boxes are frozen with inline `!important` values: absolute boxes
  positioned against the viewport keep the `top`, `bottom` and heights that
  applied at the capture width, and so do the root's and body's heights. A
  width media query that changes those values no longer applies to these
  boxes when the archive opens at another width. A fill keyword
  (`-webkit-fill-available`, `stretch`) on the `min-height` or `max-height`
  of an absolute box positioned against the viewport is not frozen, and
  `::before` / `::after` boxes positioned against the viewport are not frozen
  at all.
- The Markdown export decides "article vs. full page" with a 500-character
  threshold (`MIN_ARTICLE_CHARS` in `markdown-core.js`).
- In article mode, nothing in the site-wide `<header>` or `<footer>` (one that
  is not inside an `article`, `aside`, `main`, `nav`, or `section`, or an
  element with the matching ARIA role) or in any element with
  `role="banner"` or `role="contentinfo"` reaches the Markdown.
  A byline placed only there is lost unless the page's metadata names the
  author.
- The PDF and PNG exports fail while DevTools (or another debugger) is
  attached to the tab; close DevTools and try again.
- The PDF and PNG exports size the page from the ROOT document
  (`Page.getLayoutMetrics`). A page that scrolls inside an inner element
  (app-style layouts such as Gmail) keeps that inner clipping, so only the
  visible part of the inner pane is in the export.
- Adobe Acrobat refuses PDF pages taller than 200 in (~19,200 CSS px). The
  export still saves such a page — with a note in the popup — and Chrome,
  Firefox, and macOS Preview open it fine.
- The PNG export renders the page into one surface, and Chromium caps a
  surface dimension at the GPU's maximum texture size (16,384 px on common
  hardware — `MAX_CAPTURE_PX`). A page larger than that can come back cut
  short or with blank regions; the popup shows a warning, precise when the
  PNG header proves the image is smaller than the page. Use the PDF export
  for very tall pages.
- The pre-scroll pass for lazy-loaded content is capped at 40 viewport steps
  (constants at the top of the PDF section in `serviceworker.js`); on very
  tall pages, content below the cap may still show lazy-load placeholders.
- A PDF or PNG larger than 128 MB (`MAX_EXPORT_BYTES`) is refused rather than
  risking an out-of-memory tab.
- Some Markdown renderers (GitHub) refuse `data:` images; Obsidian, VS Code,
  and Typora show them.
- The SSRF guard in the service worker is lexical (name-based); a public DNS
  name that resolves to an internal IP can pass the name check. This limit is
  accepted; keep the guard as-is.
- The toolbar icon follows `prefers-color-scheme` (the OS / browser
  appearance setting). A custom Chrome theme whose toolbar color disagrees
  with that setting can still get the low-contrast icon variant. The
  `chrome://extensions` page always shows the manifest icons.
