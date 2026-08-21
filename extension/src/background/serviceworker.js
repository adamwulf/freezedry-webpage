// Freeze-Dry Webpage — service worker (Manifest V3)
//
// Four jobs:
//
//   1. FD_FETCH_RESOURCE — proxy cross-origin sub-resource fetches for the
//      freeze-dry capture and the Markdown export's image inlining.
//      A content script running in the page cannot read cross-origin
//      sub-resources (images, fonts, stylesheets on CDNs) — CORS blocks the
//      response body. This worker fetches them instead: its request carries
//      the extension's identity and host permission (<all_urls>), so CORS does
//      not apply, and it returns the bytes base64-encoded for the page to
//      rebuild into a Blob. Without this proxy, cross-origin fonts and images
//      silently drop out of the saved page.
//
//   2. FD_EXPORT_PDF — render the tab as ONE large single-page PDF over the
//      chrome.debugger API. See the "PDF export" section below.
//
//   3. FD_EXPORT_PNG — render the tab as ONE full-page PNG image over the
//      same chrome.debugger API. See the "PNG export" section below.
//
//   4. FD_COLOR_SCHEME — keep the toolbar icon matched to the browser's light
//      or dark color scheme (see the theme-icon section at the bottom).
//
// The worker can be torn down when idle and restarted on the next message; the
// listener re-registers on every cold load, so no persistent state is required.

"use strict";

console.log("[FreezeDry] service worker loaded");

var MAX_RESOURCE_BYTES = 32 * 1024 * 1024; // 32 MB per sub-resource
var FETCH_TIMEOUT_MS = 30000;

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message) {
    return false;
  }
  if (message.command === "FD_FETCH_RESOURCE") {
    fetchResource(message.url, message.pageHost)
      .then(function (resource) {
        sendResponse({ ok: true, ...resource });
      })
      .catch(function (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        });
      });
    return true; // keep the message channel open for the async sendResponse
  }
  if (message.command === "FD_EXPORT_PDF") {
    exportTabAsPdf(message.tabId)
      .then(function (result) {
        respondIfPossible(sendResponse, result);
      })
      .catch(function (error) {
        respondIfPossible(sendResponse, {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        });
      });
    return true; // keep the message channel open for the async sendResponse
  }
  if (message.command === "FD_EXPORT_PNG") {
    exportTabAsPng(message.tabId)
      .then(function (result) {
        respondIfPossible(sendResponse, result);
      })
      .catch(function (error) {
        respondIfPossible(sendResponse, {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        });
      });
    return true; // keep the message channel open for the async sendResponse
  }
  return false;
});

// The popup that asked may already be closed when the export finishes. That is
// fine — the download starts in the page, not in the popup — so a dead reply
// channel must not surface as an error.
function respondIfPossible(sendResponse, payload) {
  try {
    sendResponse(payload);
  } catch (error) {
    // popup gone; nothing is listening
  }
}

async function fetchResource(rawUrl, pageHost) {
  var url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Unsupported resource URL: " + url.protocol);
  }

  // SSRF guard. This proxy fetches with the extension's <all_urls> permission and
  // credentials, which bypasses CORS — a capability the page itself does not have.
  // So a CAPTURED PAGE must not be able to point it at internal/loopback/link-
  // local hosts (e.g. cloud metadata at 169.254.169.254, or a LAN router). But if
  // the page being captured is ITSELF an internal/local page, its own internal
  // sub-resources are legitimate, so we only block internal targets when the
  // page's own host is not internal.
  //
  // Two limits are inherent to a lexical guard in a browser and are accepted:
  //   1. A public DNS name that resolves to an internal IP (DNS-rebinding style)
  //      passes the name check — the browser resolves DNS, we never see the IP.
  //   2. redirect: "follow" below issues the request to a redirected host before
  //      the post-redirect check can run, so a public->internal 3xx still makes a
  //      blind GET; only inlining the response is blocked. (redirect: "manual"
  //      cannot read the cross-origin Location to validate hops, and redirect:
  //      "error" would drop legitimate redirected resources such as
  //      authenticated file-download URLs.)
  var pageIsInternal = isInternalHost(pageHost);
  if (isInternalHost(url.hostname) && !pageIsInternal) {
    throw new Error("Refusing to fetch internal host: " + url.hostname);
  }

  var controller = new AbortController();
  var timeout = setTimeout(function () {
    controller.abort();
  }, FETCH_TIMEOUT_MS);
  try {
    var response = await fetch(url.href, {
      cache: "force-cache",
      // "include" so resources behind the user's own session (logged-in images,
      // authenticated file redirects) inline correctly. The SSRF guard keeps this
      // credentialed fetch away from internal hosts.
      credentials: "include",
      redirect: "follow",
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error("HTTP " + response.status + " while fetching " + url.href);
    }
    // Re-check after redirects: a public URL can 3xx into an internal host.
    var finalHost = safeHostname(response.url) || url.hostname;
    if (isInternalHost(finalHost) && !pageIsInternal) {
      throw new Error("Refusing to fetch internal host (after redirect): " + finalHost);
    }
    var declaredSize = Number(response.headers.get("content-length"));
    if (declaredSize > MAX_RESOURCE_BYTES) {
      throw new Error("Resource is larger than " + MAX_RESOURCE_BYTES + " bytes");
    }
    var buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_RESOURCE_BYTES) {
      throw new Error("Resource is larger than " + MAX_RESOURCE_BYTES + " bytes");
    }
    return {
      base64: arrayBufferToBase64(buffer),
      contentType: response.headers.get("content-type") || "application/octet-stream",
      url: response.url || url.href
    };
  } finally {
    clearTimeout(timeout);
  }
}

function safeHostname(value) {
  try {
    return new URL(value).hostname;
  } catch (error) {
    return "";
  }
}

// True for loopback / private / link-local / unique-local / reserved hosts and
// internal-only names (localhost, *.local, *.internal). The WHATWG URL parser
// already canonicalizes IPv4 written in hex/octal/decimal form to dotted-decimal,
// so the dotted-quad check below also covers those encodings. Exotic IPv6
// encodings are not exhaustively covered; the common metadata/LAN targets are.
function isInternalHost(hostname) {
  if (!hostname) {
    return false;
  }
  // Strip IPv6 brackets, then any trailing FQDN dot(s): "localhost." and
  // "metadata.google.internal." are the same hosts as their undotted forms and
  // resolve identically, but the trailing dot would slip past the name checks
  // below (the "$" anchor never matches with a dot after it). IPv4 literals are
  // already safe — the WHATWG URL parser canonicalizes "127.0.0.1." to
  // "127.0.0.1" before we see url.hostname — but stripping here is belt-and-braces.
  var host = hostname.toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (host === "localhost" || host === "ip6-localhost" || host === "ip6-loopback") {
    return true;
  }
  // Exact "local"/"internal", or any *.local / *.internal / *.localhost name.
  if (/(^|\.)(local|internal|localhost)$/.test(host)) {
    return true;
  }
  if (host.indexOf(":") !== -1) {
    return isInternalIPv6(host);
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return isInternalIPv4(host);
  }
  return false;
}

function isInternalIPv4(ip) {
  var parts = ip.split(".").map(function (n) {
    return parseInt(n, 10);
  });
  if (parts.length !== 4 || parts.some(function (n) {
    return isNaN(n) || n < 0 || n > 255;
  })) {
    return true; // malformed → treat as unsafe
  }
  var a = parts[0];
  var b = parts[1];
  var c = parts[2];
  if (a === 0) return true;                          // 0.0.0.0/8
  if (a === 10) return true;                         // 10.0.0.0/8 private
  if (a === 127) return true;                        // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true;           // 169.254.0.0/16 link-local (+ metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && c === 0) return true;  // 192.0.0.0/24 protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true;                         // 224.0.0.0/4 multicast + 240/4 reserved
  return false;
}

// Chrome serializes IPv4-mapped IPv6 to hex — http://[::ffff:127.0.0.1]/ has
// hostname [::ffff:7f00:1], and 169.254.169.254 becomes [::ffff:a9fe:a9fe] — so a
// string match on the dotted form misses them. We parse the address to 16 bytes
// and range-check, including the IPv4 embedded by the mapped (::ffff:0:0/96),
// compatible (::/96), and NAT64 (64:ff9b::/96) prefixes. Unparseable → unsafe.
function isInternalIPv6(host) {
  var bytes = parseIPv6ToBytes(host);
  if (!bytes) {
    return true; // fail closed: an address we cannot decode is not proven safe
  }
  var leading15Zero = bytes.slice(0, 15).every(function (x) { return x === 0; });
  if (leading15Zero && (bytes[15] === 0 || bytes[15] === 1)) {
    return true; // :: unspecified / ::1 loopback
  }
  if (bytes[0] === 0xfe && (bytes[1] & 0x80) === 0x80) {
    return true; // fe80::/9: fe80::/10 link-local + fec0::/10 deprecated site-local
  }
  if ((bytes[0] & 0xfe) === 0xfc) {
    return true; // fc00::/7 unique local
  }
  if (bytes[0] === 0xff) {
    return true; // ff00::/8 multicast (mirrors the IPv4 224.0.0.0/4 block). Safe
                 // to check here: the mapped/compat/nat64 prefixes below all have
                 // bytes[0] === 0x00, so this never shadows them.
  }
  var isMapped = bytes.slice(0, 10).every(function (x) { return x === 0; }) &&
    bytes[10] === 0xff && bytes[11] === 0xff; // ::ffff:0:0/96
  var isCompat = bytes.slice(0, 12).every(function (x) { return x === 0; }); // ::/96
  var isNat64 = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff &&
    bytes[3] === 0x9b && bytes.slice(4, 12).every(function (x) { return x === 0; }); // 64:ff9b::/96
  if (isMapped || isCompat || isNat64) {
    return isInternalIPv4(bytes.slice(12, 16).join(".")); // IPv4 in the low 32 bits
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return isInternalIPv4(bytes.slice(2, 6).join(".")); // 6to4 2002::/16: IPv4 in bytes 2-5
  }
  return false;
}

// Parse a bracket-stripped, lowercased IPv6 host (optionally with one "::"
// compression and/or an embedded trailing dotted IPv4) into a 16-byte array, or
// null if it is not a well-formed IPv6 literal.
function parseIPv6ToBytes(host) {
  var text = host;
  // Fold an embedded trailing dotted IPv4 (::ffff:1.2.3.4) into two hex groups.
  var tail = text.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) {
    var quad = tail[2].split(".").map(function (n) { return parseInt(n, 10); });
    if (quad.some(function (n) { return isNaN(n) || n < 0 || n > 255; })) {
      return null;
    }
    text = tail[1] +
      (((quad[0] << 8) | quad[1]).toString(16)) + ":" +
      (((quad[2] << 8) | quad[3]).toString(16));
  }
  var halves = text.split("::");
  if (halves.length > 2) {
    return null;
  }
  var head = toHexGroups(halves[0]);
  var back = halves.length === 2 ? toHexGroups(halves[1]) : [];
  if (head === null || back === null) {
    return null;
  }
  var groups;
  if (halves.length === 2) {
    var missing = 8 - (head.length + back.length);
    if (missing < 1) {
      return null; // "::" must stand for at least one zero group
    }
    groups = head.concat(new Array(missing).fill("0")).concat(back);
  } else {
    groups = head;
  }
  if (groups.length !== 8) {
    return null;
  }
  var bytes = [];
  for (var i = 0; i < 8; i += 1) {
    var value = parseInt(groups[i], 16);
    bytes.push((value >> 8) & 255, value & 255);
  }
  return bytes;
}

function toHexGroups(part) {
  if (part === "") {
    return [];
  }
  var groups = part.split(":");
  for (var i = 0; i < groups.length; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) {
      return null;
    }
  }
  return groups;
}

function arrayBufferToBase64(buffer) {
  var bytes = new Uint8Array(buffer);
  var chunkSize = 0x8000; // 32 KB chunks keep String.fromCharCode off the arg limit
  var binary = "";
  for (var offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

// ---------------------------------------------------------------------------
// Theme-aware toolbar icon
//
// The black glyph disappears on a dark toolbar, and the white glyph
// disappears on a light one. Stable Chrome cannot declare per-theme action
// icons in the manifest (`icon_variants` is canary-only behind a feature
// flag), so an offscreen document (src/offscreen/theme-watcher.js) watches
// prefers-color-scheme and reports it here; we swap the action icon to match.
//
// Limits: prefers-color-scheme follows the OS / browser appearance setting.
// A custom Chrome theme whose toolbar color disagrees with that setting can
// still get the low-contrast icon. The chrome://extensions page always shows
// the manifest icons — Chrome offers no way to vary those at runtime.
// ---------------------------------------------------------------------------

// Root-absolute paths are required here: setIcon resolves a relative path
// against the calling context's URL (this worker lives in src/background/),
// unlike manifest icon paths, which the browser resolves from the root.
var THEME_ICON_PATHS = {
  light: {
    16: "/icons/icon16.png",
    32: "/icons/icon32.png",
    48: "/icons/icon48.png",
    128: "/icons/icon128.png"
  },
  dark: {
    16: "/icons/icon16-white.png",
    32: "/icons/icon32-white.png",
    48: "/icons/icon48-white.png",
    128: "/icons/icon128-white.png"
  }
};

chrome.runtime.onMessage.addListener(function (message) {
  if (!message || message.command !== "FD_COLOR_SCHEME") {
    return false;
  }
  chrome.action
    .setIcon({ path: message.dark ? THEME_ICON_PATHS.dark : THEME_ICON_PATHS.light })
    .catch(function (error) {
      console.warn("[FreezeDry] failed to set toolbar icon:", error);
    });
  return false;
});

// One offscreen document per profile. It survives service-worker teardown, so
// this cold-start call usually finds it already present. Its load (and every
// later scheme change) sends FD_COLOR_SCHEME, which the listener above applies.
async function ensureThemeWatcher() {
  try {
    if (await chrome.offscreen.hasDocument()) {
      return;
    }
    await chrome.offscreen.createDocument({
      url: "src/offscreen/theme-watcher.html",
      reasons: ["MATCH_MEDIA"],
      justification:
        "Watch prefers-color-scheme so the toolbar icon stays visible on light and dark toolbars"
    });
  } catch (error) {
    // Lost a create race with a parallel cold start, or the API is
    // unavailable; the manifest default icon stays in use.
    console.warn("[FreezeDry] theme watcher not started:", error);
  }
}

ensureThemeWatcher();

// --- PDF export -------------------------------------------------------------
//
// "Export as PDF" renders the tab as ONE PDF page with the full page
// dimensions — not the Letter/A4 pagination the print dialog forces. Only the
// DevTools protocol exposes a custom paper size, and only this worker can use
// chrome.debugger, so the flow lives here:
//
//   1. Inject a pre-scroll pass so scroll-triggered lazy content is loaded.
//   2. Attach chrome.debugger to the tab (Chrome shows its debug banner).
//   3. Emulate "screen" media, so the PDF shows the page as the user sees it —
//      print stylesheets often hide or re-flow content.
//   4. Measure the full page with Page.getLayoutMetrics — repeatedly, until
//      the height holds still. The pre-scroll wakes lazy widgets (ajax
//      product shelves, comment lists) that keep inserting content for a
//      while after it; a one-shot measurement can be stale by the time the
//      print lays the page out.
//   5. Call Page.printToPDF with paper size == page size and zero margins.
//      Equal sizes give exactly one page, with vector text that stays
//      selectable and searchable. Then verify: read the page count out of the
//      PDF's own page tree, and reprint on taller paper if it paginated
//      anyway — see printTabToPdf.
//   6. Read the result out through IO.read, then detach (the banner goes away).
//   7. Hand the bytes to the page and start the download there — the same
//      pattern as the other two actions (URL.createObjectURL does not exist in
//      a service worker, and an in-page download needs no "downloads"
//      permission).
//
// The bytes travel to the page base64-encoded over several executeScript calls
// (one call's serialized args must stay well under Chrome's ~64 MB message
// cap). Injections into the same tab share one isolated world, where globals
// persist across calls, so the in-page saver accumulates batches in a global
// until the final call assembles the Blob.
//
// The PNG export (next section) shares this pipeline; the delivery/saver
// helpers further down are format-agnostic.

var DEBUGGER_PROTOCOL_VERSION = "1.3";
var CSS_PX_PER_INCH = 96; // the CSS reference pixel; printToPDF paper sizes are in inches
var EXPORT_DEADLINE_MS = 90000; // matches the freeze-dry hard deadline
var PDF_READ_CHUNK_BYTES = 1024 * 1024; // one IO.read call per MB
var MAX_EXPORT_BYTES = 128 * 1024 * 1024; // backstop against out-of-memory tabs
var DELIVERY_BATCH_BASE64_CHARS = 16 * 1024 * 1024; // ~12 MB of file per executeScript call
var ACROBAT_MAX_PAGE_PX = 200 * CSS_PX_PER_INCH; // Acrobat refuses pages over 200 x 200 in
var PDF_PAPER_PAD_PX = 8; // slack below the content: float rounding and hairline reflows must never spill a page
var MAX_PRINT_ATTEMPTS = 3; // one print plus up to two taller reprints
var LAYOUT_SETTLE_POLL_MS = 300;
var LAYOUT_SETTLE_CHECKS = 2; // consecutive unchanged polls that count as "still"
var LAYOUT_SETTLE_BUDGET_MS = 6000; // give up waiting on pages that never stop growing
var PDF_PAGE_COUNT_SCAN_CHUNKS = 8; // how far back countPdfPages walks the tail

async function exportTabAsPdf(tabId) {
  if (typeof tabId !== "number") {
    throw new Error("No tab to export.");
  }
  var tab = await chrome.tabs.get(tabId);
  var filename = makeExportFilename(tab && tab.title, safeHostname(tab && tab.url), ".pdf");

  // Walk the page once so lazy images below the fold start loading before the
  // print. Best-effort: if the injection fails, the print still runs.
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: preScrollForLazyContent
    });
  } catch (error) {
    // non-fatal
  }

  var target = { tabId: tabId };
  await attachDebugger(target);
  var printed;
  try {
    printed = await withDeadline(
      printTabToPdf(target),
      EXPORT_DEADLINE_MS,
      "The PDF render took longer than " + EXPORT_DEADLINE_MS / 1000 + " s."
    );
  } finally {
    // Always detach: this removes the debug banner and resets the emulated
    // media. A detach error (tab closed, deadline hit mid-command) is moot.
    try {
      await chrome.debugger.detach(target);
    } catch (error) {
      // already detached — ignore
    }
  }

  var result = await deliverFileToPage(tabId, printed.base64Chunks, filename, "application/pdf");
  if (printed.warning) {
    result.warning = printed.warning;
  }
  return result;
}

async function attachDebugger(target) {
  try {
    await chrome.debugger.attach(target, DEBUGGER_PROTOCOL_VERSION);
  } catch (error) {
    var message = error && error.message ? error.message : String(error);
    if (/already attached/i.test(message)) {
      throw new Error(
        "Another debugger (usually DevTools) is attached to this tab. Close it and try again."
      );
    }
    throw new Error("Could not attach to this tab: " + message);
  }
}

// Runs while the debugger is attached. Resolves with the PDF as a list of
// independent base64 strings plus an optional user-facing caveat.
//
// The paper must be exactly as tall as the printed layout, and that layout is
// a moving target in two distinct ways:
//
//   - The live page can grow AFTER a measurement. The pre-scroll pass wakes
//     lazy widgets that insert content seconds later, between the measurement
//     and the print's own layout pass. (Seen on Amazon: an ajax "browsing
//     history" shelf landed late, grew the page ~770 px, and the footer
//     spilled onto a second sheet.) waitForStableLayoutSize absorbs this, and
//     the re-measure below catches what still slips through.
//   - The print layout can be taller than the screen layout even with screen
//     media emulated: printing force-loads loading="lazy" images, and vh
//     units resolve against the paper box instead of the window.
//
// Neither cause is observable before printing, so verify after: read the page
// count out of the PDF's page tree, and reprint on taller paper if the print
// paginated. Bounded, so a page that grows without end still delivers (with a
// warning) instead of looping.
async function printTabToPdf(target) {
  // Emulate "screen" before measuring, so the measurement and the print share
  // one media state.
  await chrome.debugger.sendCommand(target, "Emulation.setEmulatedMedia", {
    media: "screen"
  });

  var size = await waitForStableLayoutSize(target);
  var widthPx = Math.ceil(size.width) + 1;
  var heightPx = Math.ceil(size.height) + PDF_PAPER_PAD_PX;

  var base64Chunks = null;
  var pages = 1;
  for (var attempt = 0; attempt < MAX_PRINT_ATTEMPTS; attempt += 1) {
    base64Chunks = await printOnce(target, widthPx, heightPx);
    pages = countPdfPages(base64Chunks);
    if (pages <= 1) {
      break; // one page, or an unreadable page tree (0) — nothing to retry on
    }
    // The print paginated: the printed layout outgrew the paper. Re-measure —
    // if the live page grew, the new height is the answer. If it did not,
    // the growth is print-only (vh units, force-loaded lazy images); the
    // content cannot be taller than the sheets it filled, so multiply the
    // paper by the page count — capped, so a runaway count cannot demand
    // absurd paper.
    var remeasured = await waitForStableLayoutSize(target);
    widthPx = Math.max(widthPx, Math.ceil(remeasured.width) + 1);
    var grownPx = Math.ceil(remeasured.height) + PDF_PAPER_PAD_PX;
    heightPx = grownPx > heightPx ? grownPx : heightPx * Math.min(pages, 4);
  }

  var warnings = [];
  if (heightPx > ACROBAT_MAX_PAGE_PX) {
    warnings.push(
      "the page is taller than Acrobat's 200 in limit; open the file in Chrome, Firefox, or Preview"
    );
  }
  if (pages > 1) {
    warnings.push(
      "the page kept growing while it was printed, so the PDF has " +
        pages +
        " pages instead of one"
    );
  }
  return { base64Chunks: base64Chunks, warning: warnings.join("; ") };
}

// One Page.printToPDF call at the given paper size, drained to base64 chunks.
async function printOnce(target, widthPx, heightPx) {
  var printed = await chrome.debugger.sendCommand(target, "Page.printToPDF", {
    printBackground: true,
    preferCSSPageSize: false,
    scale: 1,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 0,
    marginRight: 0,
    paperWidth: widthPx / CSS_PX_PER_INCH,
    paperHeight: heightPx / CSS_PX_PER_INCH,
    transferMode: "ReturnAsStream"
  });
  return printed.stream
    ? await readStreamAsBase64Chunks(target, printed.stream)
    : [printed.data];
}

// Poll Page.getLayoutMetrics until the page size holds still across
// consecutive polls. Bounded: a page that never stops growing (infinite
// feeds, tickers) gets measured as-is when the budget runs out.
async function waitForStableLayoutSize(target) {
  var size = await measureCssContentSize(target);
  var stillChecks = 0;
  var deadline = Date.now() + LAYOUT_SETTLE_BUDGET_MS;
  while (stillChecks < LAYOUT_SETTLE_CHECKS && Date.now() < deadline) {
    await sleepMs(LAYOUT_SETTLE_POLL_MS);
    var next = await measureCssContentSize(target);
    stillChecks =
      next.width === size.width && next.height === size.height
        ? stillChecks + 1
        : 0;
    size = next;
  }
  return size;
}

async function measureCssContentSize(target) {
  var metrics = await chrome.debugger.sendCommand(target, "Page.getLayoutMetrics");
  var size = metrics && (metrics.cssContentSize || metrics.contentSize);
  if (!size || !size.width || !size.height) {
    throw new Error("The page size could not be measured.");
  }
  return size;
}

// How many pages did the print produce? Chrome writes the PDF page tree
// ("/Type /Pages ... /Count N") after the per-page objects, near the end of
// the file, so a backward walk over the trailing chunks finds it without
// decoding a huge PDF in full. The window between the two tokens spans the
// /Kids array, which grows with the page count. Returns 0 when the token is
// not found — callers must treat that as "unknown", never as one page.
function countPdfPages(base64Chunks) {
  var tail = "";
  for (var i = base64Chunks.length - 1; i >= 0; i -= 1) {
    if (base64Chunks.length - i > PDF_PAGE_COUNT_SCAN_CHUNKS) {
      break;
    }
    tail = atob(base64Chunks[i]) + tail;
    var match = /\/Type\s*\/Pages\b[\s\S]{0,4096}?\/Count\s+(\d+)/.exec(tail);
    if (match) {
      return parseInt(match[1], 10);
    }
  }
  return 0;
}

function sleepMs(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

// Drain a printToPDF result stream. Each IO.read answer is its OWN complete
// base64 string — the strings must be decoded one by one, never concatenated
// as text.
async function readStreamAsBase64Chunks(target, handle) {
  var chunks = [];
  var totalBytes = 0;
  for (;;) {
    var piece = await chrome.debugger.sendCommand(target, "IO.read", {
      handle: handle,
      size: PDF_READ_CHUNK_BYTES
    });
    if (piece.data) {
      var chunk = piece.base64Encoded ? piece.data : btoa(piece.data);
      chunks.push(chunk);
      totalBytes += Math.floor(chunk.length * 3 / 4);
      if (totalBytes > MAX_EXPORT_BYTES) {
        throw new Error(
          "The PDF is larger than " + MAX_EXPORT_BYTES / (1024 * 1024) + " MB."
        );
      }
    }
    if (piece.eof) {
      break;
    }
  }
  try {
    await chrome.debugger.sendCommand(target, "IO.close", { handle: handle });
  } catch (error) {
    // the stream is already gone — ignore
  }
  return chunks;
}

// --- PNG export -------------------------------------------------------------
//
// "Export as PNG" renders the tab as ONE full-page image. The flow mirrors the
// PDF export above — pre-scroll, attach, measure, capture, detach, deliver —
// with Page.captureScreenshot (captureBeyondViewport + a clip covering the
// whole document) in place of Page.printToPDF. Screenshots always render the
// "screen" presentation, so no media emulation is needed.
//
// Chromium renders the capture into one surface, and a surface dimension is
// capped at the GPU's maximum texture size (16,384 px on common hardware). A
// page larger than that can come back cut short or with blank regions, so the
// result carries a warning when the request exceeds the cap — and a precise
// one when the returned image is measurably smaller than the page (the PNG
// header states its dimensions).

var MAX_CAPTURE_PX = 16384; // Chromium's usual max render-surface dimension

async function exportTabAsPng(tabId) {
  if (typeof tabId !== "number") {
    throw new Error("No tab to export.");
  }
  var tab = await chrome.tabs.get(tabId);
  var filename = makeExportFilename(tab && tab.title, safeHostname(tab && tab.url), ".png");

  // Same best-effort lazy-content walk as the PDF export.
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: preScrollForLazyContent
    });
  } catch (error) {
    // non-fatal
  }

  var target = { tabId: tabId };
  await attachDebugger(target);
  var captured;
  try {
    captured = await withDeadline(
      captureTabAsPng(target),
      EXPORT_DEADLINE_MS,
      "The PNG render took longer than " + EXPORT_DEADLINE_MS / 1000 + " s."
    );
  } finally {
    // Always detach: removes the debug banner and clears any emulation
    // override left behind by a mid-command failure.
    try {
      await chrome.debugger.detach(target);
    } catch (error) {
      // already detached — ignore
    }
  }

  var result = await deliverFileToPage(tabId, captured.base64Chunks, filename, "image/png");
  if (captured.warning) {
    result.warning = captured.warning;
  }
  return result;
}

// Runs while the debugger is attached. Resolves with the PNG as a list of
// independently decodable base64 strings plus an optional user-facing caveat.
async function captureTabAsPng(target) {
  // Same moving target the PDF export handles: the pre-scroll pass can wake
  // lazy widgets that insert content seconds after it ends. Measure when the
  // size holds still, or the clip crops that late content.
  var size = await waitForStableLayoutSize(target);
  var widthPx = Math.ceil(size.width);
  var heightPx = Math.ceil(size.height);

  // One CSS px must become one image px. Without help, a HiDPI display doubles
  // both image dimensions, which quadruples memory and halves the page size at
  // which the render-surface cap bites. Do NOT fix that with an
  // Emulation.setDeviceMetricsOverride of deviceScaleFactor 1: emulation
  // repaints the LIVE tab at one physical px per CSS px for as long as the
  // override holds, so on a 2x display the whole page visibly shrinks to half
  // size for the entire settle wait. Divide the scale out inside the capture
  // instead: Chrome sizes the screenshot to clip × deviceScaleFactor ×
  // clip.scale (content/browser/devtools/protocol/page_handler.cc), so a
  // clip.scale of zoom ÷ devicePixelRatio lands on exactly one image px per
  // CSS px — same image, same surface footprint, and nothing on screen moves
  // before the capture. The page also keeps its real devicePixelRatio, so
  // resolution media queries and srcset stay in the state the user is looking
  // at instead of swapping to 1x assets and back.
  //
  // The capture itself still blinks once: to render beyond the viewport Chrome
  // resizes the view internally for the one frame it captures and restores it
  // immediately after (DevTools' own "Capture full size screenshot" blinks the
  // same way). That moment is inside Chrome and no parameter removes it.
  var captureScale = await measureCaptureScale(target);

  var shot = await chrome.debugger.sendCommand(target, "Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: widthPx, height: heightPx, scale: captureScale }
  });
  if (!shot || !shot.data) {
    throw new Error("The page could not be rendered as a PNG.");
  }
  if (Math.floor(shot.data.length * 3 / 4) > MAX_EXPORT_BYTES) {
    throw new Error(
      "The PNG is larger than " + MAX_EXPORT_BYTES / (1024 * 1024) + " MB."
    );
  }

  var warning = "";
  var actual = readPngDimensions(shot.data);
  if (actual && (actual.width < widthPx || actual.height < heightPx)) {
    warning =
      "Chrome could only capture " + actual.width + "×" + actual.height +
      " px of the " + widthPx + "×" + heightPx + " px page";
  } else if (widthPx > MAX_CAPTURE_PX || heightPx > MAX_CAPTURE_PX) {
    warning =
      "the page is larger than Chrome's ~" + MAX_CAPTURE_PX +
      " px capture limit; parts of the image may be blank";
  }

  return {
    base64Chunks: splitBase64ForDelivery(shot.data),
    warning: warning
  };
}

// The clip.scale that turns one CSS px into one image px: zoom ÷
// devicePixelRatio, which is 1 ÷ the display's device scale factor
// (devicePixelRatio is that scale factor times the browser zoom). Chrome
// multiplies the clip by the device scale factor when it sizes the screenshot,
// and this divides it back out. Either lookup failing falls back to a plain
// scale of 1 — the capture still delivers, just at device resolution.
async function measureCaptureScale(target) {
  var dpr = null;
  try {
    var reply = await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression: "window.devicePixelRatio",
      returnByValue: true
    });
    var value = reply && reply.result ? reply.result.value : null;
    if (typeof value === "number" && isFinite(value) && value > 0) {
      dpr = value;
    }
  } catch (error) {
    // fall through to the 1x fallback
  }
  if (!dpr) {
    return 1;
  }
  var zoom = 1;
  try {
    var reported = await chrome.tabs.getZoom(target.tabId);
    if (typeof reported === "number" && isFinite(reported) && reported > 0) {
      zoom = reported;
    }
  } catch (error) {
    // a tab without zoom support — keep 1
  }
  return zoom / dpr;
}

// Read the image dimensions straight out of the PNG header: an 8-byte
// signature, then the IHDR chunk — length(4) "IHDR"(4) width(4) height(4),
// both dimensions big-endian. 24 bytes = 32 base64 chars is all we need.
// Returns null (no warning check) rather than throwing on anything unexpected.
function readPngDimensions(base64) {
  try {
    var head = atob(base64.slice(0, 32));
    if (
      head.length < 24 ||
      head.charCodeAt(0) !== 0x89 ||
      head.slice(1, 4) !== "PNG" ||
      head.slice(12, 16) !== "IHDR"
    ) {
      return null;
    }
    return {
      width: readUint32BE(head, 16),
      height: readUint32BE(head, 20)
    };
  } catch (error) {
    return null;
  }
}

function readUint32BE(text, offset) {
  return (
    ((text.charCodeAt(offset) << 24) |
      (text.charCodeAt(offset + 1) << 16) |
      (text.charCodeAt(offset + 2) << 8) |
      text.charCodeAt(offset + 3)) >>> 0
  );
}

// captureScreenshot returns the whole file as ONE base64 string, but the
// in-page saver decodes each delivered chunk on its own. Base64 maps 3 bytes
// to 4 chars blockwise, so slicing at any multiple of 4 chars yields pieces
// that decode independently and concatenate back to the original bytes.
// DELIVERY_BATCH_BASE64_CHARS is a multiple of 4.
function splitBase64ForDelivery(data) {
  var chunks = [];
  for (var offset = 0; offset < data.length; offset += DELIVERY_BATCH_BASE64_CHARS) {
    chunks.push(data.slice(offset, offset + DELIVERY_BATCH_BASE64_CHARS));
  }
  return chunks;
}

// --- shared export delivery -------------------------------------------------

// Move the base64 chunks into the tab in bounded batches, then let the final
// injected call assemble the Blob and start the download.
async function deliverFileToPage(tabId, base64Chunks, filename, mimeType) {
  await runSaverStep(tabId, beginFileDelivery, []);
  var batch = [];
  var batchChars = 0;
  for (var i = 0; i < base64Chunks.length; i += 1) {
    batch.push(base64Chunks[i]);
    batchChars += base64Chunks[i].length;
    if (batchChars >= DELIVERY_BATCH_BASE64_CHARS) {
      await runSaverStep(tabId, appendFileChunks, [batch]);
      batch = [];
      batchChars = 0;
    }
  }
  if (batch.length) {
    await runSaverStep(tabId, appendFileChunks, [batch]);
  }
  return runSaverStep(tabId, finishFileDelivery, [filename, mimeType]);
}

async function runSaverStep(tabId, func, args) {
  var injections = await chrome.scripting.executeScript({
    target: { tabId: tabId },
    func: func,
    args: args
  });
  var result = injections && injections[0] ? injections[0].result : null;
  if (!result || !result.ok) {
    throw new Error(
      (result && result.error) || "The file could not be saved in the page."
    );
  }
  return result;
}

// Runs IN THE PAGE (injected). Walks the viewport down the page once so
// scroll-triggered lazy content (images, embeds) starts to load, then restores
// the scroll position. Capped, so an infinite-scroll page cannot walk forever.
function preScrollForLazyContent() {
  var MAX_STEPS = 40;
  var STEP_DELAY_MS = 120;
  var SETTLE_MS = 350;
  var originalX = window.scrollX;
  var originalY = window.scrollY;
  var step = Math.max(200, window.innerHeight);
  var scroller = document.scrollingElement || document.documentElement;
  function wait(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }
  return (async function () {
    for (
      var i = 0, y = 0;
      i < MAX_STEPS && y < scroller.scrollHeight;
      i += 1, y += step
    ) {
      window.scrollTo(0, y);
      await wait(STEP_DELAY_MS);
    }
    window.scrollTo(originalX, originalY);
    await wait(SETTLE_MS);
    return { ok: true };
  })();
}

// Runs IN THE PAGE (injected). Prepares the chunk accumulator in the isolated
// world, where it persists across the executeScript calls that follow.
function beginFileDelivery() {
  window.__fdExportBase64Chunks = [];
  return { ok: true };
}

// Runs IN THE PAGE (injected). Adds one batch of base64 chunks.
function appendFileChunks(chunkBatch) {
  if (!window.__fdExportBase64Chunks) {
    return { ok: false, error: "The export delivery was interrupted." };
  }
  Array.prototype.push.apply(window.__fdExportBase64Chunks, chunkBatch);
  return { ok: true };
}

// Runs IN THE PAGE (injected). Decodes every chunk, assembles the Blob, and
// starts the download via a throwaway <a download> — the same pattern the
// freeze-dry and Markdown actions use.
function finishFileDelivery(filename, mimeType) {
  try {
    var base64Chunks = window.__fdExportBase64Chunks;
    delete window.__fdExportBase64Chunks;
    if (!base64Chunks || !base64Chunks.length) {
      return { ok: false, error: "The export delivery was interrupted." };
    }
    var parts = [];
    for (var i = 0; i < base64Chunks.length; i += 1) {
      var binary = atob(base64Chunks[i]);
      var bytes = new Uint8Array(binary.length);
      for (var j = 0; j < binary.length; j += 1) {
        bytes[j] = binary.charCodeAt(j);
      }
      parts.push(bytes);
    }
    var blob = new Blob(parts, { type: mimeType });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    (document.body || document.documentElement).appendChild(anchor);
    anchor.click();
    anchor.remove();
    // Give the browser a moment to start the download before releasing the URL.
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 60000);
    return { ok: true, filename: filename, bytes: blob.size };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

// Mirrors makeFilename in capture-page.js (same sanitization), with the
// caller's extension (".pdf" or ".png").
function makeExportFilename(title, hostname, extension) {
  var base = (title || hostname || "saved-page")
    .normalize("NFKC")
    .replace(/[<>:"/\\|?* -]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 120);
  return (base || "saved-page") + extension;
}

// Reject after ms. The caller's finally-detach then kills the debugger
// session, which aborts whatever command was still in flight; that late loser
// of the race must not surface as an unhandled rejection.
function withDeadline(promise, ms, message) {
  var timer;
  var timeout = new Promise(function (resolve, reject) {
    timer = setTimeout(function () {
      reject(new Error(message));
    }, ms);
  });
  promise.catch(function () {}); // swallow the post-deadline rejection
  return Promise.race([promise, timeout]).finally(function () {
    clearTimeout(timer);
  });
}
