// Run with: node tests/capture-options.cjs [path/to/playwright]
// Requires Playwright and its Chromium browser; no extension build is needed.
//
// Exercises the FDCapture.freezeDryPage options the extension itself never
// passes, which Allume relies on (LIBRARY.md): the FreezeDryer class given
// directly, prepareClone, processSubresource (a link the hook skips is never
// fetched), a fetchResource that returns a Blob, null, or a promise that never
// settles (bounded by resourceTimeoutMs), a deadlineMs of Infinity (which
// setTimeout cannot honor, so the default applies), a timeoutMs of Infinity
// (which freeze-dry receives as is: no crawl budget), metaName: null, an async caller
// dryResource (awaited, for sheets and the root), url (the meta's URL and
// freeze-dry's docUrl), and the freezeDry() function fallback, which refuses
// the class-only hooks. The live page must stay untouched.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require(process.argv[2] || "playwright");

const EXTENSION_DIR = path.join(__dirname, "../extension");
// The library files the popup injects ahead of the capture script (popup.js).
const CAPTURE_LIBS = [
  "src/lib/viewport-units.js",
  "src/lib/viewport-freeze.js",
  "src/lib/capture-core.js"
];
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>';
const PAGE = `<!doctype html><html><head><title>Capture options</title>
<link rel="stylesheet" href="/a.css"><link rel="stylesheet" href="/b.css"></head>
<body><div class="hero">Hero</div><img src="/img.svg" alt="i"><img src="/hang.svg" alt="h">
<img src="/null.svg" alt="n"></body></html>`;

async function captureWithOptions({ libs, base }) {
  for (const lib of libs) {
    (0, eval)(lib);
  }
  const module = await import(base + "/freeze-dry.js");
  const log = { prepareClone: null, processed: [], dryCalls: [], fetched: [], crawlBudget: null };
  // Records the crawl budget freeze-dry received (its constructor reads
  // config.timeout in initAbortController).
  class RecordingFreezeDryer extends module.default.FreezeDryer {
    initAbortController() {
      log.crawlBudget = String(this.config.timeout);
      return super.initAbortController();
    }
  }
  const capture = await FDCapture.freezeDryPage(document, {
    freezeDry: RecordingFreezeDryer,
    url: base + "/sub/original",
    metaName: null,
    resourceTimeoutMs: 1000,
    // setTimeout would fire Infinity at once; the library uses the default.
    deadlineMs: Infinity,
    // freeze-dry's own "no crawl budget", passed through as is.
    timeoutMs: Infinity,
    fetchResource: async (url) => {
      log.fetched.push(url);
      if (url.endsWith("/hang.svg")) {
        return new Promise(() => {});
      }
      if (url.endsWith("/null.svg")) {
        return null;
      }
      return (await fetch(url)).blob();
    },
    prepareClone: (clone) => {
      log.prepareClone = clone.doc.querySelectorAll("img").length;
      clone.doc.body.setAttribute("data-prepared", "yes");
    },
    processSubresource: (link, recurse, next) => {
      log.processed.push(link.target);
      return /\/b\.css$/.test(link.target) ? undefined : next(link, recurse);
    },
    dryResource: async (resource, isRoot) => {
      log.dryCalls.push(isRoot ? "root" : "sub-resource");
      if (isRoot) {
        await Promise.resolve();
        const meta = resource.doc.createElement("meta");
        meta.setAttribute("name", "caller-capture");
        resource.doc.head.appendChild(meta);
      }
    }
  });
  let functionPathError = null;
  try {
    await FDCapture.freezeDryPage(document, {
      freezeDry: module.freezeDry, fetchResource: () => null, prepareClone: () => {}
    });
  } catch (error) {
    functionPathError = error.message;
  }
  const functionPath = await FDCapture.freezeDryPage(document, {
    freezeDry: module.freezeDry, fetchResource: () => null
  });
  return { html: capture.html, metadata: capture.metadata, log, functionPathError, functionPathHtml: functionPath.html };
}

(async () => {
  const server = http.createServer(async (request, response) => {
    const url = request.url;
    if (url === "/a.css" || url === "/b.css") {
      response.setHeader("Content-Type", "text/css");
      response.end(url === "/a.css" ? ".hero{height:50vh;background:url(/img.svg)}" : ".b{color:red}");
    } else if (url.endsWith(".svg")) {
      response.setHeader("Content-Type", "image/svg+xml");
      response.end(SVG);
    } else if (url === "/freeze-dry.js") {
      response.setHeader("Content-Type", "text/javascript");
      response.end(await fs.readFile(path.join(EXTENSION_DIR, "src/vendor/freeze-dry.js")));
    } else {
      response.setHeader("Content-Type", "text/html");
      response.end(PAGE);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const base = `http://127.0.0.1:${server.address().port}`;
    const libs = await Promise.all(CAPTURE_LIBS.map((lib) =>
      fs.readFile(path.join(EXTENSION_DIR, lib), "utf8")));
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await page.goto(base + "/");
    const before = await page.evaluate(() => document.documentElement.outerHTML);
    const outcome = await page.evaluate(captureWithOptions, { libs, base });
    assert.equal(await page.evaluate(() => document.documentElement.outerHTML), before,
      "the capture leaves the live markup untouched");

    const { html, log } = outcome;
    assert.equal(log.crawlBudget, "Infinity", "timeoutMs: Infinity reaches freeze-dry as no crawl budget");
    assert.equal(log.prepareClone, 3, "prepareClone gets the clone before the crawl");
    assert.ok(html.includes('data-prepared="yes"'), "a prepareClone edit reaches the archive");
    assert.ok(!html.includes("freezedry-webpage-capture"), "metaName: null leaves the capture meta out");
    assert.ok(html.includes('name="caller-capture"'), "the async caller dryResource ran and was awaited");
    assert.deepEqual(log.dryCalls.filter((call) => call === "root"), ["root"]);
    assert.ok(log.dryCalls.includes("sub-resource"), "the caller dryResource runs for sub-resources too");
    assert.equal(outcome.metadata.url, base + "/sub/original", "url is the meta's URL");
    assert.ok(html.includes(`<link rel="original" href="${base}/sub/original">`), "url is freeze-dry's docUrl");
    assert.ok(log.processed.some((target) => /\/b\.css$/.test(target)), "processSubresource sees every link");
    assert.ok(!log.fetched.some((url) => url.endsWith("/b.css")), "a link the hook skips is never fetched");
    assert.ok(html.includes("--freezedry-vh"), "the viewport-height freeze ran");
    assert.ok(html.includes("data:image/svg+xml"), "a Blob from fetchResource is inlined");
    assert.ok(html.includes(base + "/hang.svg") && html.includes(base + "/null.svg"),
      "a hung or null fetch keeps that resource's URL, and the capture finishes");
    assert.equal(outcome.functionPathError,
      "prepareClone and processSubresource need freeze-dry's FreezeDryer class.");
    assert.ok(outcome.functionPathHtml.includes("freezedry-webpage-capture"),
      "the freezeDry() function fallback captures");
    console.log("PASS: FreezeDryer class, prepareClone, processSubresource, Blob/null/hung fetches, " +
      "metaName, async dryResource, url, and the freezeDry() fallback");
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
