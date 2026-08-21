# Freezedry Webpage

A browser extension that saves the current web page in two formats:

- **Freeze-dried HTML** — one self-contained HTML file. All images, styles, and fonts are inlined, so the file shows the page as it was at capture time.
- **Readable markdown** — a clean markdown file. The extension extracts the article content (Readability) and converts it to markdown.

## Status

This extension is under construction. The export features move here from the
[better-canvas](../better-canvas) extension, so that better-canvas can stay
focused on Canvas LMS tweaks only.

## Layout

- `extension/` — the browser extension source (manifest, background, content scripts, UI)
