// Run with: node tests/markdown-export.cjs [path/to/playwright] [fixture,fixture…]
// Requires Playwright and its Chromium browser; no extension build is needed.
//
// Runs the real Markdown export (plus the vendored libraries and the image
// optimizer, in the order the popup injects them) on each .html page in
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
// then pass silently), so a marker must be one block of plain text: an element
// with text whose only child elements are visible links and spans. Any other
// marker fails.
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
// syntax, and link destinations, then undo Turndown's backslash escapes.
function markdownText(markdown) {
  return normalize(markdown
    .replace(/^\[img\d+\]: .*$/gm, "")
    .replace(/!\[[^\]]*\]\[img\d+\]/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, "$1"));
}

function readMarkers() {
  // A child the export drops (hidden, or an ARIA widget the page path strips)
  // still counts in textContent, so the marker could never match either.
  function isDropped(child) {
    return child.textContent.trim() !== "" &&
      (child.matches('[hidden], [aria-hidden="true"], [role]') ||
        child.getClientRects().length === 0);
  }
  return {
    mode: document.documentElement.getAttribute("data-md-mode"),
    markers: Array.from(document.querySelectorAll("[data-md-expect]"), (element) => ({
      expect: element.getAttribute("data-md-expect"),
      text: element.textContent,
      plain: element.querySelector(":not(a):not(span)") === null &&
        !Array.from(element.querySelectorAll("*")).some(isDropped)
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
        failures.push(`bad marker (it must be one block of plain text; only visible links and spans inside): "${wanted}"`);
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
