# Freeze-Dry Webpage

A Chrome extension (Manifest V3) that saves the current web page in two formats:

- **Freeze-dry this page** — one self-contained `.html` file. All images,
  styles, and fonts are inlined as `data:` URIs and scripts are stripped, so
  the file shows the page as it was at capture time, offline, in any browser.
- **Export as Markdown** — one readable `.md` file. The extension extracts the
  article content (Readability) and converts it to GitHub-flavored Markdown
  (Turndown). A page that is not an article (a dashboard, a list) is converted
  whole, with hidden elements and interactive chrome removed. Images are
  inlined as `data:` URIs in reference-style definitions at the bottom of the
  file.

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
  the vendored freeze-dry bundle with a dynamic `import()`, snapshots the live
  CSSOM, inlines every sub-resource, and downloads the `.html` from the page.
- `extension/src/content/export-markdown.js` — the Markdown action
  (Readability → Turndown, image inlining, download).
- `extension/src/lib/image-optimizer.js` — the shared `FDImageOptimizer`
  global. Both actions use it to re-encode jpeg/png images as webp when that
  saves enough bytes.
- `extension/src/background/serviceworker.js` — the cross-origin fetch proxy
  and the toolbar-icon switcher. Content scripts cannot read cross-origin
  sub-resources (CORS), so the worker fetches them with the extension's host
  permission and returns base64 bytes. It answers two messages:
  `command: "FD_FETCH_RESOURCE"` (with an SSRF guard that refuses internal /
  loopback / link-local hosts) and `command: "FD_COLOR_SCHEME"` (swap the
  action icon).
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

## Permissions

- `action` with `default_popup` — the menu.
- `background.service_worker` — the fetch proxy.
- `permissions: ["activeTab", "scripting"]` — inject the content scripts from
  the popup.
- `permissions: ["offscreen"]` — create the color-scheme watcher document
  that keeps the toolbar icon visible on light and dark toolbars.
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
- The Markdown export decides "article vs. full page" with a 500-character
  threshold (`MIN_ARTICLE_CHARS` in `export-markdown.js`).
- Some Markdown renderers (GitHub) refuse `data:` images; Obsidian, VS Code,
  and Typora show them.
- The SSRF guard in the service worker is lexical (name-based); a public DNS
  name that resolves to an internal IP can pass the name check. This limit is
  accepted; keep the guard as-is.
- The toolbar icon follows `prefers-color-scheme` (the OS / browser
  appearance setting). A custom Chrome theme whose toolbar color disagrees
  with that setting can still get the low-contrast icon variant. The
  `chrome://extensions` page always shows the manifest icons.
