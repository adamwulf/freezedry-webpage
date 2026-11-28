// Run with: node tests/library-node.cjs [path/to/node_modules/linkedom]
// Requires linkedom (npm install linkedom anywhere); no browser is needed.
//
// Checks what Allume's node tests depend on (LIBRARY.md):
//
// 1. Each library file in package.json's "files" loads as a strict ES module
//    (imported from a data: URL, which Node always parses as a module) and as
//    a classic script, and either way defines its global on globalThis.
// 2. FDMarkdown.pageToMarkdown runs on a linkedom document — no layout, no
//    getClientRects or getComputedStyle, no global DOMParser — with the
//    vendored Markdown libraries passed in as arguments: the article path,
//    the full-page path, the url option, image inlining through fetchImage
//    and optimizeImage, and composeDocument's two formats.
// 3. The capture steps that read the live page (FDCapture.snapshotCssom,
//    FDCapture.snapshotFormValues, FDViewportFreeze.create(doc).census) do not
//    throw without layout; the freeze turns itself off.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vm = require("node:vm");
const { parseHTML } = require(process.argv[2] || "linkedom");

const REPO_DIR = path.join(__dirname, "..");
const VENDOR_DIR = path.join(REPO_DIR, "extension/src/vendor");
const GLOBALS = {
  "extension/src/lib/markdown-core.js": ["FDMarkdown", ["pageToMarkdown", "composeDocument"]],
  "extension/src/lib/viewport-units.js": ["FDViewportUnits", ["rewrite", "hasViewportUnit"]],
  "extension/src/lib/viewport-freeze.js": ["FDViewportFreeze", ["create"]],
  "extension/src/lib/capture-core.js": ["FDCapture", [
    "freezeDryPage", "snapshotCssom", "materializeCssom",
    "snapshotFormValues", "materializeFormValues", "isSensitiveFormControl"
  ]]
};
const SOURCE_URL = "https://example.com/blog/post.html";

const ARTICLE = `<!doctype html><html><head><title>Library article</title></head><body>
<header><p>Site header paragraph that is not the article and must stay out of it.</p></header>
<article><h1>Library article</h1>
<p>The first paragraph is long enough to read as prose. It describes how the Markdown core runs
without a browser, on a document that has no layout at all, and keeps going with more words so the
readerable score clears its threshold easily on the first try.</p>
<p>A second paragraph links to <a href="other.html">a relative page</a> and to
<a href="#notes">a note</a>, and shows <img src="images/photo.png" alt="a photo"> and
<img src="missing.png" alt="gone">, with yet more words to keep Readability satisfied that this is
the article and not boilerplate around it.</p>
<p>A third paragraph, still prose, to push the article text past the five hundred characters the
core requires before it trusts Readability's pick over the full-page path.</p></article>
</body></html>`;

const PAGE = `<!doctype html><html><head><title>Library page</title></head><body>
<nav><a href="/home">Home</a></nav>
<ul><li><a href="row/1">Row one</a></li><li>Row two <img src="/icon.png" alt="icon"></li></ul>
<div hidden>Hidden text</div><button>Press</button>
</body></html>`;

async function readText(file) {
  return fs.readFile(path.join(REPO_DIR, file), "utf8");
}

async function checkLibraryLoading() {
  const manifest = JSON.parse(await readText("package.json"));
  const files = manifest.files.filter((file) => file.endsWith(".js"));
  assert.deepEqual(files.slice().sort(), Object.keys(GLOBALS).sort(),
    "every library file in package.json has a check here");
  for (const file of files) {
    const [name, methods] = GLOBALS[file];
    const source = await readText(file);
    delete globalThis[name];
    await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
    assert.equal(typeof globalThis[name], "object", `${file} defines ${name} as a module`);
    for (const method of methods) {
      assert.equal(typeof globalThis[name][method], "function", `${name}.${method}`);
    }
    const context = vm.createContext({ console });
    vm.runInContext(source, context, { filename: file });
    assert.equal(typeof context[name], "object", `${file} defines ${name} as a classic script`);
  }
  return files.length;
}

async function loadMarkdownLibraries() {
  const context = vm.createContext({ console });
  for (const file of ["readability.js", "turndown.js", "turndown-plugin-gfm.js"]) {
    vm.runInContext(await fs.readFile(path.join(VENDOR_DIR, file), "utf8"), context, { filename: file });
  }
  return {
    Readability: context.Readability,
    TurndownService: context.TurndownService,
    turndownPluginGfm: context.turndownPluginGfm
  };
}

async function checkMarkdown(libraries) {
  const { FDMarkdown } = globalThis;

  const article = parseHTML(ARTICLE).document;
  const before = article.toString();
  const fetched = [];
  const articleResult = await FDMarkdown.pageToMarkdown(article, {
    url: SOURCE_URL,
    now: new Date("2026-01-02T03:04:05Z"),
    libraries,
    // setTimeout would fire Infinity at once; the default bound applies.
    imageTimeoutMs: Infinity,
    fetchImage: async (url) => {
      fetched.push(url);
      return url.endsWith("missing.png") ? null : new Blob([new Uint8Array([1, 2, 3])], { type: "image/png; charset=binary" });
    },
    optimizeImage: async (blob, info) => {
      assert.equal(info.renderedSize, null, "no layout, so no rendered size");
      return null;
    }
  });
  assert.equal(article.toString(), before, "the document passed in is not changed");
  assert.equal(articleResult.mode, "article");
  assert.equal(articleResult.title, "Library article");
  assert.equal(articleResult.url, SOURCE_URL);
  assert.equal(articleResult.capturedAt, "2026-01-02T03:04:05.000Z");
  assert.ok(articleResult.body.includes("(https://example.com/blog/other.html)"), "relative link resolved against url");
  assert.ok(articleResult.body.includes("(#notes)"), "fragment link kept");
  assert.ok(!articleResult.body.includes("Site header paragraph"), "site header left out");
  assert.deepEqual(fetched.sort(), [
    "https://example.com/blog/images/photo.png",
    "https://example.com/blog/missing.png"
  ]);
  assert.equal(articleResult.imagesTotal, 2);
  assert.equal(articleResult.imagesInlined, 1);
  assert.ok(articleResult.body.includes("![a photo][img0]"), "inlined image is a reference");
  assert.ok(articleResult.body.includes("![gone](https://example.com/blog/missing.png)"), "failed image keeps its URL");
  assert.deepEqual(articleResult.imageDefinitions, ["[img0]: data:image/png;base64,AQID"]);

  const listFile = FDMarkdown.composeDocument(articleResult);
  assert.ok(listFile.startsWith("# Library article\n\n- Source: <" + SOURCE_URL + ">\n- Captured: 2026-01-02T03:04:05.000Z\n\n---\n\n"));
  assert.ok(listFile.endsWith("\n\n[img0]: data:image/png;base64,AQID\n"));
  const yamlFile = FDMarkdown.composeDocument({ ...articleResult, title: 'A "quoted"\ntitle' }, { format: "yaml" });
  assert.ok(yamlFile.startsWith('---\ntitle: "A \\"quoted\\" title"\nurl: "' + SOURCE_URL + '"\ndate: 2026-01-02T03:04:05.000Z\n---\n\n'));

  const page = parseHTML(PAGE).document;
  const pageResult = await FDMarkdown.pageToMarkdown(page, { url: SOURCE_URL, libraries });
  assert.equal(pageResult.mode, "page");
  assert.ok(pageResult.body.includes("[Row one](https://example.com/blog/row/1)"), "row link resolved against url");
  assert.ok(pageResult.body.includes("![icon](https://example.com/icon.png)"), "no fetchImage keeps absolute image URLs");
  assert.ok(!pageResult.body.includes("Hidden text") && !pageResult.body.includes("Press"), "hidden text and controls dropped");
  assert.ok(!pageResult.body.includes("Home"), "navigation dropped");
  assert.equal(pageResult.imagesTotal, 0);
  assert.deepEqual(pageResult.imageDefinitions, []);
  assert.equal(FDMarkdown.composeDocument(pageResult).split("\n")[0], "# Library page");
}

function checkCaptureSteps() {
  const { document } = parseHTML(`<!doctype html><html><head><style>p{height:50vh}</style></head>
<body><form><input value="a"><select><option>x</option></select><textarea>t</textarea></form></body></html>`);
  const cssom = globalThis.FDCapture.snapshotCssom(document);
  assert.equal(cssom.styleTexts.length, 1);
  const forms = globalThis.FDCapture.snapshotFormValues(document);
  assert.equal(forms.get(document).length, 3);
  const freeze = globalThis.FDViewportFreeze.create(document);
  assert.equal(freeze.enabled, false, "no viewport, so the freeze is off");
  freeze.census();
  freeze.dispose();
}

// Sensitive fields keep their snapshot slot but no value, and the clone gets
// none either, whether or not the snapshot pairs with it.
function checkSensitiveFormValues() {
  const { FDCapture } = globalThis;
  const markup = `<!doctype html><html><body>
<input id="plain" value="a"><input id="password" type="PassWord" value="secret">
<input id="card" autocomplete="billing  CC-NUMBER" value="4242">
<select id="month" autocomplete="cc-exp-month"><option selected>09</option></select>
<textarea id="code" autocomplete="one-time-code" value="123456">123456</textarea>
<input id="hidden" type="hidden" autocomplete="cc-number" value="token">
<input id="box" type="checkbox" autocomplete="cc-number" checked>
<input id="name" autocomplete="cc-name" value="Ada"></body></html>`;
  const { document } = parseHTML(markup);
  const get = (id) => document.getElementById(id);
  const sensitive = Array.from(document.querySelectorAll("input, select, textarea"),
    (control) => [control.id, FDCapture.isSensitiveFormControl(control)]);
  assert.deepEqual(sensitive, [
    ["plain", false], ["password", true], ["card", true], ["month", false],
    ["code", true], ["hidden", false], ["box", false], ["name", false]
  ]);

  // Count every read of .value; the plain field shows that reads are seen.
  const reads = {};
  for (const id of ["plain", "password", "card", "code"]) {
    reads[id] = 0;
    Object.defineProperty(get(id), "value", {
      configurable: true,
      get() { reads[id] += 1; return "read"; }
    });
  }
  const slots = FDCapture.snapshotFormValues(document).get(document);
  assert.deepEqual(reads, { plain: 1, password: 0, card: 0, code: 0 },
    "the snapshot never reads a sensitive value");
  assert.equal(slots.length, 8, "a skipped control keeps its slot");
  assert.deepEqual(slots.map((slot) => slot.skipped === true),
    [false, true, true, false, true, false, false, false]);
  for (const index of [1, 2, 4]) {
    assert.ok(!("value" in slots[index]), `slot ${index} reads no value`);
    assert.equal(slots[index].tag, index === 4 ? "textarea" : "input");
  }

  const cases = [
    ["paired", true, () => {}],
    ["no snapshot", false, () => {}],
    // A prepareClone hook added a control, so the snapshot does not pair.
    ["count mismatch", true, (clone) => clone.body.appendChild(clone.createElement("input"))],
    // The clone's card no longer looks sensitive; its skipped slot still clears it.
    ["autocomplete stripped", true, (clone) => clone.getElementById("card").removeAttribute("autocomplete")]
  ];
  for (const [label, withSnapshot, prepare] of cases) {
    const clone = parseHTML(markup).document;
    prepare(clone);
    const snapshots = withSnapshot ? FDCapture.snapshotFormValues(document) : null;
    FDCapture.materializeFormValues({ doc: clone, originalDoc: document }, snapshots);
    assert.equal(clone.getElementById("password").getAttribute("value"), null, `${label}: password`);
    assert.equal(clone.getElementById("card").getAttribute("value"), null, `${label}: card number`);
    assert.equal(clone.getElementById("code").textContent, "", `${label}: one-time code`);
    assert.equal(clone.getElementById("code").getAttribute("value"), null, `${label}: one-time code attribute`);
    assert.equal(clone.getElementById("hidden").getAttribute("value"), "token", `${label}: hidden`);
    assert.equal(clone.getElementById("name").getAttribute("value"), "Ada", `${label}: name`);
  }
  assert.equal(get("password").getAttribute("value"), "secret", "the live page is not changed");
}

(async () => {
  const loaded = await checkLibraryLoading();
  await checkMarkdown(await loadMarkdownLibraries());
  checkCaptureSteps();
  checkSensitiveFormValues();
  console.log(`PASS: ${loaded} library files load as strict ES modules and classic scripts; ` +
    "pageToMarkdown (article, page, url, fetchImage, composeDocument), the capture snapshots, " +
    "and the sensitive-field skip run under linkedom");
})().catch((error) => { console.error(error); process.exitCode = 1; });
