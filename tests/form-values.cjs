// Run with: node tests/form-values.cjs [path/to/playwright]
// Requires Playwright and its Chromium browser; no extension build is needed.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require(process.argv[2] || "playwright");

// The library files the popup injects ahead of the capture script (popup.js).
const CAPTURE_LIBS = [
  "src/lib/viewport-units.js",
  "src/lib/viewport-freeze.js",
  "src/lib/capture-core.js"
];
// The fields FDCapture.isSensitiveFormControl matches. Each holds a value
// starting with SECRET, which the archive must never contain.
const SENSITIVE_IDS = [
  "password", "authoredPassword", "syncedPassword", "shownPassword", "newPassword",
  "otp", "ccNumber", "ccCsc", "ccExp", "ccExpMonth", "ccExpYear", "ccTextarea"
];
// Sensitive fields in frames, as [frame id, field id]: two cloned src frames,
// a readable srcdoc frame, and a source-less frame a script fills.
const FRAMED_SENSITIVE = [
  ["frame1", "framedPassword"], ["frame2", "framedPassword"],
  ["srcdocFrame", "srcdocOtp"], ["blankFrame", "blankPassword"]
];
// A same-origin src frame, cloned with the page. Its own srcdoc child is
// serialized by that frame's dry(), not the root's.
const CLONED_FRAME = '<input id="framed" value="original"><input id="framedPassword" type="password">' +
  '<iframe srcdoc="<input id=nestedOtp autocomplete=one-time-code value=SECRET-nested>' +
  '<input id=nestedName value=kept-nested>"></iframe>';
// A sandboxed frame the parent cannot read, so freeze-dry fetches it.
const FETCHED_FRAME = '<input id="fetchedPassword" type="password" value="SECRET fetched">' +
  '<input id="fetchedCard" autocomplete="cc-number" value="SECRET fetched card">' +
  '<input id="fetchedName" value="kept fetched">';

const fixture = `<!doctype html><title>Form capture regression</title>
<form id="form">
<input id="text" value="original"><input id="cleared" value="clear me">
<input id="untouched" value="authored default">
<input id="defaultSubmit" type="submit"><input id="defaultReset" type="reset">
<input id="blankSubmit" type="submit" value=""><input id="blankReset" type="reset" value="">
<input id="editedSubmit" type="submit" value="old"><input id="editedReset" type="reset" value="old">
<input id="editedButton" type="button" value="old">
<input id="checkbox" type="checkbox"><input id="unchecked" type="checkbox" checked>
<input id="radio1" type="radio" name="group" checked>
<input id="radio2" type="radio" name="group">
<textarea id="textarea">original</textarea><textarea id="emptyTextarea">clear me</textarea>
<select id="single"><option selected>old</option><option>new</option></select>
<select id="multi" multiple><optgroup label="choices">
<option selected value="same">first</option><option value="same">second</option>
<option>third</option></optgroup></select>
<select id="emptyMulti" multiple><option selected>clear me</option></select>
<select id="emptySingle"><option selected>clear me</option><option>other</option></select>
<select id="emptyListbox" size="3"><option selected>clear me</option><option>other</option></select>
<output id="output">old result</output><meter id="meter" value="0.1"></meter>
<progress id="progress" value="0.1"></progress>
<input id="password" type="password"><input id="hidden" type="hidden">
<input id="file" type="file"><input id="disabled" disabled value="old">
<input id="readonly" readonly value="old"><input id="image" type="image" src="/delay.svg">
<input id="authoredPassword" type="password" value="SECRET authored">
<input id="syncedPassword" type="PASSWORD">
<input id="shownPassword" autocomplete="current-password">
<input id="newPassword" autocomplete="section-signup new-password">
<input id="otp" inputmode="numeric" autocomplete="one-time-code">
<input id="ccName" autocomplete="cc-name"><input id="ccNumber" autocomplete="billing cc-number">
<input id="ccCsc" autocomplete="CC-CSC"><input id="ccExp" autocomplete="cc-exp">
<input id="ccExpMonth" autocomplete="cc-exp-month">
<input id="ccExpYear" type="tel" autocomplete="cc-exp-year">
<textarea id="ccTextarea" autocomplete="cc-number">SECRET authored</textarea>
<input id="ccCheckbox" type="checkbox" autocomplete="cc-number">
</form><input id="outside"><input id="associated" form="form">
<div id="typedInputs"></div>
<iframe id="frame1" src="/frame"></iframe><iframe id="frame2" src="/frame"></iframe>
<iframe id="fetchedFrame" sandbox src="/fetched-frame"></iframe>
<iframe id="srcdocFrame" srcdoc="<input id=srcdocOtp autocomplete=one-time-code value=SECRET-srcdoc>"></iframe>
<iframe id="blankFrame"></iframe>`;

// The live values of the sensitive fields, top document and frames, and the
// markup of each readable frame.
function readSensitive({ ids, framed }) {
  const frameDoc = (frame) => document.getElementById(frame).contentDocument;
  return ids.map((id) => document.getElementById(id).value)
    .concat(framed.map(([frame, id]) => frameDoc(frame).getElementById(id).value))
    .concat(framed.map(([frame]) => frameDoc(frame).documentElement.outerHTML));
}

// The archive and every frame document inside it. freeze-dry stores a cloned
// or fetched frame as a base64 data: URL, which a plain text search misses.
function archivedDocuments(html) {
  return [html].concat(...Array.from(html.matchAll(/data:text\/html[^,"]*;base64,([A-Za-z0-9+/=]+)/g),
    (match) => archivedDocuments(Buffer.from(match[1], "base64").toString("utf8"))));
}

function readState() {
  return Array.from(document.querySelectorAll("input, textarea, select, output, meter, progress"), (element) => ({
    id: element.id,
    value: element.value,
    checked: /^(checkbox|radio)$/.test(element.type) ? element.checked : undefined,
    selected: element.localName === "select"
      ? Array.from(element.options).filter((option) => !option.hidden).map((option) => option.selected)
      : undefined
  }));
}

(async () => {
  let archive;
  const server = http.createServer(async (request, response) => {
    if (request.url === "/archive") {
      response.setHeader("Content-Type", "text/html");
      response.end(archive);
    } else if (request.url === "/vendor.js") {
      response.setHeader("Content-Type", "text/javascript");
      response.end(await fs.readFile(path.join(__dirname, "../extension/src/vendor/freeze-dry.js")));
    } else if (request.url === "/delay.svg") {
      response.setHeader("Content-Type", "image/svg+xml");
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    } else {
      response.setHeader("Content-Type", "text/html");
      response.end(request.url === "/frame" ? CLONED_FRAME
        : request.url === "/fetched-frame" ? FETCHED_FRAME : fixture);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = await browser.newPage();
    await page.goto(base);
    await page.evaluate(({ ids: sensitiveIds, framed }) => {
      const get = (id) => document.getElementById(id);
      get("text").value = 'edited "quotes" & <tags> 😀';
      get("cleared").value = "";
      get("checkbox").checked = true;
      get("unchecked").checked = false;
      get("radio2").checked = true;
      get("textarea").value = '\n\nline one\n</textarea><script>bad()</script> & " 😀';
      get("emptyTextarea").value = "";
      get("single").selectedIndex = 1;
      get("multi").options[0].selected = false;
      get("multi").options[1].selected = true;
      get("multi").options[2].selected = true;
      get("emptyMulti").selectedIndex = -1;
      get("emptySingle").selectedIndex = -1;
      get("emptyListbox").selectedIndex = -1;
      get("output").value = "new result";
      get("meter").value = 0.7;
      get("progress").value = 0.8;
      for (const id of ["hidden", "disabled", "readonly", "outside", "associated", "editedSubmit", "editedReset", "editedButton"]) {
        get(id).value = `edited ${id}`;
      }
      for (const id of sensitiveIds.filter((id) => id !== "authoredPassword")) {
        get(id).value = `SECRET ${id}`;
      }
      // React-style attribute sync: the typed value is in the markup too.
      get("syncedPassword").setAttribute("value", "SECRET syncedPassword");
      get("ccTextarea").setAttribute("value", "SECRET ccTextarea");
      // Neighbors that are not sensitive keep their values.
      get("ccName").value = "edited ccName";
      get("ccCheckbox").checked = true;
      const values = {
        search: "query", tel: "+1 555 0100", url: "https://example.com/",
        email: "test@example.com", number: "42.5", range: "73", color: "#123456",
        date: "2026-09-19", time: "13:45", month: "2026-09", week: "2026-W38",
        "datetime-local": "2026-09-19T13:45"
      };
      for (const [type, value] of Object.entries(values)) {
        const input = document.createElement("input");
        input.type = type;
        input.id = type;
        input.value = value;
        get("typedInputs").appendChild(input);
      }
      for (const id of ["frame1", "frame2"]) {
        get(id).contentDocument.getElementById("framed").value = `edited ${id}`;
      }
      get("blankFrame").contentDocument.body.innerHTML = '<input id="blankPassword" type="password">';
      for (const [frame, id] of framed) {
        const input = get(frame).contentDocument.getElementById(id);
        input.value = `SECRET ${frame}`;
        input.setAttribute("value", `SECRET ${frame}`);
      }
    }, { ids: SENSITIVE_IDS, framed: FRAMED_SENSITIVE });
    await page.locator("#file").setInputFiles({ name: "sample.txt", mimeType: "text/plain", buffer: Buffer.from("file contents") });
    const liveSensitive = await page.evaluate(readSensitive, { ids: SENSITIVE_IDS, framed: FRAMED_SENSITIVE });
    const valueCount = SENSITIVE_IDS.length + FRAMED_SENSITIVE.length;
    assert.ok(liveSensitive.slice(0, valueCount).every((value) => value.startsWith("SECRET")), "every sensitive field holds a value");
    assert.ok(liveSensitive.slice(valueCount).every((html) => html.includes('value="SECRET')), "every frame's markup holds its synced value");
    const expected = await page.evaluate(readState);
    expected.find((state) => state.id === "file").value = "";
    for (const id of SENSITIVE_IDS) {
      expected.find((state) => state.id === id).value = "";
    }
    const originalMarkup = await page.evaluate(() => document.documentElement.outerHTML);
    const libs = await Promise.all(CAPTURE_LIBS.map((lib) =>
      fs.readFile(path.join(__dirname, "../extension", lib), "utf8")));
    const source = await fs.readFile(path.join(__dirname, "../extension/src/content/capture-page.js"), "utf8");
    const result = await page.evaluate(async ({ libs, source, base }) => {
      window.chrome = { runtime: {
        getURL: () => base + "/vendor.js",
        sendMessage: async ({ url }) => {
          // Simulate a user editing while the resource crawl is in flight.
          document.getElementById("text").value = "late edit";
          document.getElementById("single").selectedIndex = 0;
          const response = await fetch(url);
          const bytes = new Uint8Array(await response.arrayBuffer());
          return { ok: true, base64: btoa(String.fromCharCode(...bytes)), contentType: response.headers.get("Content-Type"), url };
        }
      } };
      URL.createObjectURL = (blob) => { window.capturedBlob = blob; return "blob:regression"; };
      URL.revokeObjectURL = () => {};
      HTMLAnchorElement.prototype.click = () => {};
      for (const lib of libs) {
        (0, eval)(lib);
      }
      const result = await (0, eval)(source);
      return { result, html: await window.capturedBlob?.text() };
    }, { libs, source, base });
    assert.equal(result.result.ok, true, JSON.stringify(result.result));
    archive = result.html;
    const documents = archivedDocuments(archive);
    assert.equal(documents.length, 4, "the archive and its two cloned and one fetched frame");
    for (const html of documents) {
      assert.ok(!html.includes("SECRET"), "no password, one-time code, or card value reaches the archive");
    }
    assert.ok(documents.some((html) => html.includes('value="kept fetched"')), "the fetched frame keeps other values");
    // Only the markup is checked: freeze-dry's srcdoc escaping (README, Known
    // limits) garbles the quotes, so the child does not reload exactly.
    assert.equal(documents.filter((html) => html.includes("nestedOtp") && html.includes("kept-nested")).length, 2,
      "each cloned frame's srcdoc child, with its ordinary field's value, is in the archived markup");
    for (const id of ["srcdocOtp", "blankPassword"]) {
      assert.ok(archive.includes(id), `the ${id} frame is in the archive`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.outerHTML), originalMarkup, "capture must not change live markup");
    assert.deepEqual(await page.evaluate(readSensitive, { ids: SENSITIVE_IDS, framed: FRAMED_SENSITIVE }),
      liveSensitive, "capture must not change live sensitive values");
    assert.equal(await page.locator("#text").inputValue(), "late edit", "crawl-time mutation exercised");
    assert.equal(await page.locator("#file").evaluate((input) => input.files.length), 1, "live upload untouched");
    const offline = await browser.newContext({ javaScriptEnabled: false });
    const reopened = await offline.newPage();
    await reopened.route("**/*", (route) => route.request().url() === base + "/archive" ? route.continue() : route.abort());
    await reopened.goto(base + "/archive");
    assert.deepEqual(await reopened.evaluate(readState), expected, "form values survive serialization and reload with JavaScript disabled");
    assert.equal(await reopened.locator("script").count(), 0);
    for (const id of ["defaultSubmit", "defaultReset", "checkbox", "radio1", "radio2"]) {
      assert.equal(await reopened.locator(`#${id}`).getAttribute("value"), null, `${id} keeps its absent value attribute`);
    }
    for (const id of ["blankSubmit", "blankReset"]) {
      assert.equal(await reopened.locator(`#${id}`).getAttribute("value"), "", `${id} keeps its explicit blank label`);
    }
    assert.equal(await reopened.locator("#emptyListbox option").count(), 2, "empty listbox needs no placeholder");
    for (const id of SENSITIVE_IDS) {
      assert.equal(await reopened.locator(`#${id}`).getAttribute("value"), null, `${id} has no value attribute`);
    }
    for (const id of ["frame1", "frame2"]) {
      assert.equal(await reopened.frameLocator(`#${id}`).locator("#framed").inputValue(), `edited ${id}`, id);
      assert.equal(await reopened.frameLocator(`#${id}`).locator("#framedPassword").getAttribute("value"), null, `${id} password`);
    }
    console.log(`PASS: ${expected.length} controls (${SENSITIVE_IDS.length} sensitive, left blank), two cloned, a fetched, a srcdoc, and a source-less frame, offline script-free reload, capture-time state, live DOM unchanged`);
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
