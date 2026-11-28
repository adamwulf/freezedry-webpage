// Run with: node tests/viewport-height.cjs [path/to/playwright] [fixture,fixture…]
// Requires Playwright and its Chromium browser; no extension build is needed.
//
// Captures each .html page in tests/viewport-fixtures/ (or only the named ones)
// with the real capture script (plus the library files the popup injects)
// at the CAPTURE viewport, reopens the archive, and measures every
// [data-viewport-check] box. Per marker:
//
// - the archive at the capture viewport and at every RENDER_HEIGHTS height must
//   equal the live page at the capture viewport (the height is frozen);
// - the archive at each LIVE_WIDTHS width x the capture height must equal the
//   live page at that same viewport (the width stays live). A fixture whose
//   <html> carries data-viewport-orientation-frozen sizes boxes by orientation
//   or aspect-ratio queries, which keep their capture-time answer (a
//   documented limit) and move every box below them, so it is checked only at
//   widths that keep the capture's landscape orientation.
//
// A marker the live page never moves across the render heights exercises
// nothing in this engine: without drift it is reported INERT, unless it carries
// data-viewport-guard (it protects a stable box from a wrong fix). A fixture
// whose <html> carries data-viewport-resize-during-capture has its window
// resized to that height as its first sub-resource is fetched: after the
// census, before anything is dried.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require(process.argv[2] || "playwright");

const CAPTURE = { width: 1000, height: 800 };
const RENDER_HEIGHTS = [600, 1200, 1408, 2400];
// One wider than the capture, and one narrower than the capture HEIGHT, where
// vmin follows the width and the live page turns portrait.
const LIVE_WIDTHS = [1300, 700];
const TOLERANCE_PX = 0.5;
const FIXTURE_DIR = path.join(__dirname, "viewport-fixtures");
const EXTENSION_DIR = path.join(__dirname, "../extension");
// The library files the popup injects ahead of the capture script (popup.js).
const CAPTURE_LIBS = [
  "src/lib/viewport-units.js",
  "src/lib/viewport-freeze.js",
  "src/lib/capture-core.js"
];
const CONTENT_TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };

function describeMarkers() {
  return Array.from(document.querySelectorAll("[data-viewport-check]"), (element) => ({
    id: element.id,
    description: element.getAttribute("data-viewport-check"),
    guard: element.hasAttribute("data-viewport-guard")
  }));
}

function measure() {
  const boxes = {};
  for (const element of document.querySelectorAll("[data-viewport-check]")) {
    const rect = element.getBoundingClientRect();
    boxes[element.id] = {
      top: rect.top + window.scrollY,
      left: rect.left + window.scrollX,
      width: rect.width,
      height: rect.height
    };
  }
  return boxes;
}

async function measureAt(page, viewport) {
  await page.setViewportSize(viewport);
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
  const size = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
  assert.deepEqual(size, [viewport.width, viewport.height], "the window took the requested viewport");
  return page.evaluate(measure);
}

function sameBox(a, b) {
  return Boolean(a && b) && ["top", "left", "width", "height"].every((key) =>
    Math.abs(a[key] - b[key]) <= TOLERANCE_PX);
}

function describeDelta(a, b) {
  if (!b) {
    return "missing";
  }
  return ["top", "left", "width", "height"]
    .filter((key) => Math.abs(a[key] - b[key]) > TOLERANCE_PX)
    .map((key) => `${key} ${round(a[key])}→${round(b[key])}`)
    .join(", ");
}

function round(value) {
  return Math.round(value * 100) / 100;
}

// Runs in the fixture page: the extension's content-script surface as far as
// the capture uses it, then the libs and the capture, as the popup injects them.
async function captureInPage({ libs, source, base }) {
  window.chrome = { runtime: {
    getURL: (resource) => base + "/extension/" + resource,
    sendMessage: async ({ command, url }) => {
      if (command !== "FD_FETCH_RESOURCE") {
        return undefined;
      }
      await window.resizeDuringCapture();
      const response = await fetch(url);
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = "";
      for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
      }
      return { ok: response.ok, base64: btoa(binary), contentType: response.headers.get("Content-Type"), url };
    }
  } };
  URL.createObjectURL = (blob) => { window.capturedBlob = blob; return "blob:viewport-height"; };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  for (const lib of libs) {
    (0, eval)(lib);
  }
  const result = await (0, eval)(source);
  return { result, html: await window.capturedBlob?.text() };
}

async function runFixture(browser, base, name, scripts, archives) {
  const page = await browser.newPage({ viewport: CAPTURE });
  try {
    await page.goto(`${base}/fixtures/${name}.html`);
    const markers = await page.evaluate(describeMarkers);
    if (markers.length === 0) {
      return { name, error: "the fixture has no [data-viewport-check] markers (is the name right?)", markers };
    }
    const expected = await measureAt(page, CAPTURE);
    const originalMarkup = await page.evaluate(() => document.documentElement.outerHTML);
    const resizeTo = await page.evaluate(() => Number(
      document.documentElement.getAttribute("data-viewport-resize-during-capture")) || 0);
    const orientationFrozen = await page.evaluate(() =>
      document.documentElement.hasAttribute("data-viewport-orientation-frozen"));
    const liveWidths = LIVE_WIDTHS.filter((width) => !orientationFrozen || width >= CAPTURE.height);
    let resized = false;
    await page.exposeFunction("resizeDuringCapture", async () => {
      if (resizeTo && !resized) {
        resized = true;
        await page.setViewportSize({ width: CAPTURE.width, height: resizeTo });
      }
    });
    const capture = await page.evaluate(captureInPage, { ...scripts, base });
    if (!capture.result?.ok || !capture.html) {
      return {
        name,
        error: "the capture did not complete — " + (JSON.stringify(capture.result) || "no capture result"),
        markers: []
      };
    }
    assert.equal(await page.evaluate(() => document.documentElement.outerHTML), originalMarkup,
      `${name}: the capture leaves the live markup untouched`);

    const live = {};
    for (const height of RENDER_HEIGHTS) {
      live[height] = await measureAt(page, { width: CAPTURE.width, height });
    }
    const liveAtWidth = {};
    for (const width of liveWidths) {
      liveAtWidth[width] = await measureAt(page, { width, height: CAPTURE.height });
    }

    archives.set(name, capture.html);
    await page.setViewportSize(CAPTURE);
    await page.goto(`${base}/archive/${name}`);
    const archive = { [CAPTURE.height]: await measureAt(page, CAPTURE) };
    for (const height of RENDER_HEIGHTS) {
      archive[height] = await measureAt(page, { width: CAPTURE.width, height });
    }
    const archiveAtWidth = {};
    for (const width of liveWidths) {
      archiveAtWidth[width] = await measureAt(page, { width, height: CAPTURE.height });
    }

    return {
      name,
      markers: markers.map((marker) => {
        const atCapture = expected[marker.id];
        const drifts = [];
        let moved = false;
        for (const height of [CAPTURE.height].concat(RENDER_HEIGHTS)) {
          if (!sameBox(atCapture, archive[height][marker.id])) {
            drifts.push(`height ${height}: ${describeDelta(atCapture, archive[height][marker.id])}`);
          }
          if (height !== CAPTURE.height) {
            moved = moved || !sameBox(atCapture, live[height][marker.id]);
          }
        }
        for (const width of liveWidths) {
          const liveBox = liveAtWidth[width][marker.id];
          const archivedBox = archiveAtWidth[width][marker.id];
          if (!sameBox(liveBox, archivedBox)) {
            drifts.push(`width ${width}: ${describeDelta(liveBox, archivedBox)}`);
          }
        }
        const status = drifts.length ? "FAIL" : (moved || marker.guard ? "PASS" : "INERT");
        return { ...marker, status, drifts };
      })
    };
  } finally {
    await page.close();
  }
}

(async () => {
  // Every .html file in the fixture folder is a fixture; the .css files are
  // their sub-resources.
  const selected = process.argv[3]
    ? process.argv[3].split(",")
    : (await fs.readdir(FIXTURE_DIR))
      .filter((file) => file.endsWith(".html"))
      .map((file) => file.slice(0, -".html".length))
      .sort();
  const archives = new Map();
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    try {
      if (url.pathname.startsWith("/archive/")) {
        response.setHeader("Content-Type", "text/html");
        response.end(archives.get(url.pathname.slice("/archive/".length)));
        return;
      }
      const [root, prefix] = url.pathname.startsWith("/extension/")
        ? [EXTENSION_DIR, "/extension/"]
        : [FIXTURE_DIR, "/fixtures/"];
      const file = path.join(root, path.normalize(url.pathname.slice(prefix.length)));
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
    const scripts = {
      libs: await Promise.all(CAPTURE_LIBS.map((lib) =>
        fs.readFile(path.join(EXTENSION_DIR, lib), "utf8"))),
      source: await fs.readFile(path.join(EXTENSION_DIR, "src/content/capture-page.js"), "utf8")
    };
    const summary = { PASS: 0, FAIL: 0, INERT: 0, fixtureErrors: 0 };
    for (const name of selected) {
      const fixture = await runFixture(browser, base, name, scripts, archives);
      console.log("");
      if (fixture.error) {
        summary.fixtureErrors += 1;
        console.log(`FAIL  ${name}: ${fixture.error}`);
        continue;
      }
      console.log(name);
      for (const marker of fixture.markers) {
        summary[marker.status] += 1;
        console.log(`${marker.status.padEnd(6)}#${marker.id} — ${marker.description}` +
          (marker.guard ? " (guard)" : "") +
          marker.drifts.map((drift) => "\n        " + drift).join(""));
      }
    }
    const ok = summary.FAIL === 0 && summary.fixtureErrors === 0;
    console.log(`\n${ok ? "PASS" : "FAIL"}: pass=${summary.PASS} fail=${summary.FAIL} ` +
      `inert=${summary.INERT} fixtureErrors=${summary.fixtureErrors}`);
    if (!ok) {
      process.exitCode = 1;
    }
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
