// Run with: node tests/markdown-export.cjs [path/to/playwright] [fixture,fixture…]
// Requires Playwright and its Chromium browser; no extension build is needed.
//
// Runs the real Markdown export (plus the vendored libraries, the image
// optimizer, and the Markdown core, in the order the popup injects them) on each .html page in
// tests/markdown-fixtures/ (or only the named ones), captures the .md it would
// download, and checks it against the fixture's markers:
//
// - <html data-md-mode="article|page">: the export must take that path;
// - [data-md-expect="present"]: the element's text must appear in the Markdown;
// - [data-md-expect="absent"]: the element's text must not appear.
//
// Text is compared after whitespace is collapsed, and the Markdown is reduced
// to its text first (link and image syntax, escapes, and the data: reference
// definitions are dropped). List bullets, line breaks, emphasis, and hidden
// text would never match an element's textContent (and an "absent" check would
// then pass silently), so a marker must be one block of plain text: text
// alone, or a shown element whose only child elements are shown links and
// spans (see isPlain). Any other marker fails. An "absent"
// check still proves only that the marker's whole text is missing: Readability
// can drop a single span by its class name or id (a "comment-count", say).
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require(process.argv[2] || "playwright");

const VIEWPORT = { width: 1280, height: 900 };
const FIXTURE_DIR = path.join(__dirname, "markdown-fixtures");
const EXTENSION_DIR = path.join(__dirname, "../extension");
// The popup's injection order for the Markdown action (popup.js).
const SCRIPTS = [
  "src/vendor/readability.js",
  "src/vendor/turndown.js",
  "src/vendor/turndown-plugin-gfm.js",
  "src/lib/image-optimizer.js",
  "src/lib/markdown-core.js",
  "src/content/export-markdown.js"
];
const CONTENT_TYPES = {
  ".html": "text/html",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png"
};

function normalize(text) {
  return text.replace(/\s+/g, " ").trim();
}

// Markdown → comparable text: drop the data: reference definitions, image
// syntax, and link destinations, then undo Turndown's backslash escapes. Link
// text and destinations may hold escaped brackets and parentheses (Turndown
// writes a /wiki/Foo_(bar) link with \( and \)), so the patterns skip any
// backslash pair. A backslash pair outside a link is matched as its own token
// and kept, so a link can only start at an unescaped "[" (prose like
// "He \[the senator\] said" must not open one).
function markdownText(markdown) {
  return normalize(markdown
    .replace(/^\[img\d+\]: .*$/gm, "")
    .replace(/!\[(?:\\.|[^\\\]])*\]\[img\d+\]/g, " ")
    .replace(/!\[(?:\\.|[^\\\]])*\]\((?:\\.|[^\\)])*\)/g, " ")
    .replace(/\\.|\[((?:\\.|[^\\\]])*)\]\((?:\\.|[^\\)])*\)/g,
      (match, text) => (text === undefined ? match : text))
    .replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, "$1"));
}

function readMarkers() {
  // A marker of text alone is kept or dropped whole by both export paths. One
  // with child elements is sound only when the export cannot drop a child and
  // keep the rest: the two paths drop different things (Readability reads
  // attributes and inline style on a style-less clone; the page path reads
  // layout and computed style, and drops a visibility:hidden element only
  // when it has no children). So the marker and each child with text must be
  // plainly shown: laid out, visible, and without a hidden, aria-hidden, or
  // role attribute (any role, to keep this simple). An author link (rel or
  // itemprop "author") is out too: Readability moves the byline into the
  // "Author:" line and keeps the rest of the paragraph.
  function isShown(element) {
    return !element.matches('[hidden], [aria-hidden="true"], [role], ' +
      '[rel~="author"], [itemprop*="author"]') &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === "visible";
  }
  function isPlain(element) {
    if (element.querySelector(":not(a):not(span)") !== null) {
      return false;
    }
    const children = Array.from(element.querySelectorAll("*"))
      .filter((child) => child.textContent.trim() !== "");
    return children.length === 0 ||
      (isShown(element) && children.every(isShown));
  }
  return {
    mode: document.documentElement.getAttribute("data-md-mode"),
    markers: Array.from(document.querySelectorAll("[data-md-expect]"), (element) => ({
      expect: element.getAttribute("data-md-expect"),
      text: element.textContent,
      plain: isPlain(element)
    }))
  };
}

// Runs in the fixture page: the extension's content-script surface as far as
// the export uses it, then the scripts in injection order.
async function exportInPage({ sources }) {
  window.chrome = { runtime: {
    sendMessage: async ({ command, url }) => {
      if (command !== "FD_FETCH_RESOURCE") {
        return undefined;
      }
      const response = await fetch(url);
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = "";
      for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
      }
      return { ok: response.ok, base64: btoa(binary), contentType: response.headers.get("Content-Type"), url };
    }
  } };
  URL.createObjectURL = (blob) => { window.capturedBlob = blob; return "blob:markdown-export"; };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  let result;
  for (const source of sources) {
    result = await (0, eval)(source);
  }
  return { result, markdown: await window.capturedBlob?.text() };
}

async function runFixture(browser, base, name, sources) {
  const page = await browser.newPage({ viewport: VIEWPORT });
  try {
    await page.goto(`${base}/${name}.html`);
    const { mode, markers } = await page.evaluate(readMarkers);
    if (!mode && markers.length === 0) {
      return { name, failures: ["the fixture has no data-md-mode or [data-md-expect] markers (is the name right?)"] };
    }
    const exported = await page.evaluate(exportInPage, { sources });
    if (!exported.result?.ok || !exported.markdown) {
      return { name, failures: ["the export did not complete — " + JSON.stringify(exported.result)] };
    }
    const text = markdownText(exported.markdown);
    const failures = [];
    if (mode && exported.result.mode !== mode) {
      failures.push(`mode: expected ${mode}, got ${exported.result.mode}`);
    }
    for (const marker of markers) {
      const wanted = normalize(marker.text);
      const found = text.includes(wanted);
      if (!wanted || !marker.plain) {
        failures.push(`bad marker (it must be text alone, or a shown element holding only shown links and spans): "${wanted}"`);
      } else if (marker.expect === "present" && !found) {
        failures.push(`missing: "${wanted}"`);
      } else if (marker.expect === "absent" && found) {
        failures.push(`unexpected: "${wanted}"`);
      } else if (marker.expect !== "present" && marker.expect !== "absent") {
        failures.push(`unknown data-md-expect value "${marker.expect}"`);
      }
    }
    return {
      name,
      mode: exported.result.mode,
      checks: markers.length + (mode ? 1 : 0),
      failures,
      body: exported.markdown.replace(/^\[img\d+\]: .*$/gm, "").trim()
    };
  } finally {
    await page.close();
  }
}

(async () => {
  // Every .html file in the fixture folder is a fixture; anything else is a
  // sub-resource of one.
  const selected = process.argv[3]
    ? process.argv[3].split(",")
    : (await fs.readdir(FIXTURE_DIR))
      .filter((file) => file.endsWith(".html"))
      .map((file) => file.slice(0, -".html".length))
      .sort();
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    try {
      const file = path.join(FIXTURE_DIR, path.normalize(url.pathname));
      const body = await fs.readFile(file);
      response.setHeader("Content-Type", CONTENT_TYPES[path.extname(file)] || "application/octet-stream");
      response.end(body);
    } catch (error) {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const base = `http://127.0.0.1:${server.address().port}`;
    const sources = [];
    for (const script of SCRIPTS) {
      sources.push(await fs.readFile(path.join(EXTENSION_DIR, script), "utf8"));
    }
    let failed = 0;
    for (const name of selected) {
      const fixture = await runFixture(browser, base, name, sources);
      if (fixture.failures.length) {
        failed += 1;
        console.log(`FAIL  ${name}` + (fixture.mode ? ` (${fixture.mode} mode)` : ""));
        for (const failure of fixture.failures) {
          console.log(`        ${failure}`);
        }
        if (fixture.body) {
          console.log("      Markdown body:\n" + fixture.body.replace(/^/gm, "        | "));
        }
      } else {
        console.log(`PASS  ${name} (${fixture.mode} mode, ${fixture.checks} checks)`);
      }
    }
    assert.ok(selected.length > 0, "no fixtures to run");
    console.log(`\n${failed ? "FAIL" : "PASS"}: ${selected.length - failed}/${selected.length} fixtures`);
    if (failed) {
      process.exitCode = 1;
    }
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
