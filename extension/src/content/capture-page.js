// Freeze-Dry Webpage — freeze-dry capture (runs in the page context)
//
// Injected on demand into the active tab to serialize the LIVE DOM into one
// self-contained static .html via the vendored WebMemex freeze-dry bundle, then
// hand that file to the user as a download. CSS, images, and fonts are inlined as
// data: URIs and scripts are stripped, so the saved page opens offline in any
// browser with no network and no JavaScript. Eligible <img>/<picture> jpeg/png
// images are re-encoded as webp at natural size on the way in (shared
// FDImageOptimizer, mirroring Allume) when that saves enough bytes.
//
// The capture itself — the CSSOM and form-value snapshots, the viewport-height
// freeze, the capture meta tag, and the crawl's deadline — is the library in
// src/lib/capture-core.js (FDCapture, using src/lib/viewport-units.js and
// src/lib/viewport-freeze.js), which the popup injects ahead of this script
// and which Allume's extension imports too. This file is the extension's
// adapter: it loads the vendored freeze-dry bundle, fetches every
// sub-resource through the service worker with the WebP pass, and starts the
// download.
//
// Injected as a single file via chrome.scripting.executeScript({ files: [...] }).
// The whole file is one self-invoking async IIFE, so the injection's completion
// value IS the returned Promise — the popup awaits it and reads results[0].result.
// (Chrome awaits a files: injection's returned Promise; this extension is
// Chrome-only, so the simpler single-injection form is enough.)
//
// The download is triggered HERE, in the page, rather than in the service worker:
// URL.createObjectURL is unavailable in an MV3 service worker, and an in-page
// blob download needs no "downloads" permission and keeps working even if the
// popup is closed before the (possibly slow) capture finishes.

(async function freezeDryWebpageCapture() {
  "use strict";

  // The host of the page being captured, sent with every sub-resource fetch so
  // the worker's SSRF guard can tell a capture of a local page (whose own local
  // sub-resources are legitimate) from a public page reaching at internal hosts.
  const pageHost = location.hostname;

  // Shared Allume-mirrored image optimizer (src/lib/image-optimizer.js), which
  // the popup injects before this script. Eligible <img>/<picture> images are
  // re-encoded as webp at their NATURAL size before inlining — never resized,
  // because intrinsic raster size participates in layout when the archive
  // reloads. CSS background images are inlined untouched, like Allume. If the
  // lib is missing (this script injected on its own), captures simply skip
  // the optimization.
  const imageOptimizer =
    typeof FDImageOptimizer === "object" && FDImageOptimizer !== null
      ? FDImageOptimizer
      : null;
  const optimizableImageUrls = imageOptimizer
    ? imageOptimizer.buildEligibleImageUrlSet(document)
    : null;

  try {
    if (typeof FDCapture !== "object" || FDCapture === null) {
      throw new Error("The freeze-dry capture library could not be loaded.");
    }
    const freezeDryModule = await import(
      chrome.runtime.getURL("src/vendor/freeze-dry.js")
    );

    const capture = await FDCapture.freezeDryPage(document, {
      freezeDry: freezeDryModule,
      fetchResource: fetchResource
    });

    const filename = makeFilename(document.title, location.hostname);
    // True byte size (UTF-8), not html.length (UTF-16 code units).
    const blob = new Blob([capture.html], { type: "text/html" });
    const byteSize = blob.size;

    triggerDownload(blob, filename);

    return {
      ok: true,
      filename: filename,
      bytes: byteSize
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }

  // --- Save the finished snapshot -----------------------------------------

  // Download the blob from the page via a throwaway <a download>. This happens
  // AFTER freeze-dry has already cloned the DOM, so the anchor never appears in
  // the saved file. URL.createObjectURL is available in this (content-script)
  // context, unlike in the service worker.
  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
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
  }

  // --- Sub-resource fetching ----------------------------------------------

  // A content script cannot fetch cross-origin sub-resources — CORS blocks the
  // read. So every http(s) sub-resource is fetched through the service worker,
  // which carries the extension's host permission and bypasses CORS. Non-http(s)
  // URLs (data:, blob:, etc.) are fetched directly.
  async function fetchResource(resourceUrl, options = {}) {
    const url = new URL(resourceUrl, location.href);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      if (!imageOptimizer || !optimizableImageUrls.has(url.href)) {
        return fetch(url.href, options);
      }
      const directResponse = await fetch(url.href, options);
      const directBlob = await directResponse.blob();
      return {
        blob: await optimizeIfSmaller(directBlob),
        url: directResponse.url || url.href
      };
    }
    if (options.signal?.aborted) {
      throw new DOMException("The capture was aborted.", "AbortError");
    }

    const response = await chrome.runtime.sendMessage({
      command: "FD_FETCH_RESOURCE",
      url: url.href,
      pageHost: pageHost
    });

    if (!response?.ok) {
      throw new Error(response?.error || ("Could not fetch " + url.href));
    }

    let blob = new Blob([base64ToBytes(response.base64)], {
      type: response.contentType
    });
    if (imageOptimizer && optimizableImageUrls.has(url.href)) {
      blob = await optimizeIfSmaller(blob);
    }
    return {
      blob: blob,
      url: response.url
    };
  }

  // Natural size only (null renderedSize): a freeze-dried page reflows from
  // intrinsic image dimensions when it reloads. The optimizer is fail-soft and
  // returns null whenever the original should be kept.
  async function optimizeIfSmaller(blob) {
    const optimized = await imageOptimizer.optimizeImageBlob(blob, null);
    return optimized || blob;
  }

  // --- helpers -------------------------------------------------------------

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  function makeFilename(title, hostname) {
    const base = (title || hostname || "saved-page")
      .normalize("NFKC")
      .replace(/[<>:"/\\|?* -]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/g, "")
      .slice(0, 120);
    return (base || "saved-page") + ".html";
  }
})()
