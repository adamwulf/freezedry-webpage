// Freeze-Dry Webpage — Markdown export (runs in the page context)
//
// The extension half of "Export as Markdown". Injected on demand into the
// active tab AFTER the vendored readability.js, turndown.js, and
// turndown-plugin-gfm.js classic scripts, the shared image optimizer, and the
// Markdown core (src/lib/markdown-core.js) — the popup injects those first,
// into the same isolated world — so this file can assume the FDMarkdown and
// FDImageOptimizer globals exist.
//
// The core (FDMarkdown) owns every extraction decision: the article-vs-page
// choice, the Readability and full-page cleanup passes, the image inlining,
// the Turndown conversion, and the file's header. It is kept free of
// extension APIs so other tools (websnap, Allume) can run it unmodified. This
// file adds what only the extension does: fetch the images, shrink them, and
// download the .md.
//
// Images are inlined as data: URIs by fetching each one through the service
// worker (the same FD_FETCH_RESOURCE proxy + SSRF guard freeze-dry uses), so
// the .md is self-contained even for images behind the user's login. Each
// image runs through the shared Allume-mirrored optimizer (FDImageOptimizer):
// jpeg/png re-encodes as webp @0.82 and is kept only when it saves enough;
// everything else (gif, svg, webp, …) keeps its original bytes. Unlike
// freeze-dry — where intrinsic image size participates in layout when the
// archive reloads — Markdown has no such dependency, so this flow also
// downscales to the image's rendered size on the page (CSS px ×
// devicePixelRatio, capped at 2, never upscaled) before encoding; the core
// measures the rendered size and hands it to the optimizeImage hook below.
// The base64 blobs are emitted as reference-style definitions at the BOTTOM
// of the file so the Markdown body stays human-readable; an image that cannot
// be fetched keeps its absolute remote URL instead.
//
// Injected as a single file via chrome.scripting.executeScript({ files: [...] }).
// The whole file is one self-invoking async IIFE, so the injection's completion
// value IS the returned Promise — the popup awaits it and reads results[0].result.
// The download is triggered here, in the page, for the same reasons as in
// capture-page.js (no "downloads" permission, survives the popup closing).

(async function freezeDryWebpageMarkdownExport() {
  "use strict";

  const pageHost = location.hostname;
  const capturedAt = new Date();

  try {
    if (
      typeof FDMarkdown !== "object" ||
      FDMarkdown === null ||
      typeof FDImageOptimizer !== "object"
    ) {
      throw new Error(
        "The Markdown core or the shared image optimizer could not be loaded."
      );
    }

    // --- 1. Extract and convert, with the images inlined -------------------
    const result = await FDMarkdown.pageToMarkdown(document, {
      now: capturedAt,
      fetchImage: fetchImageBlob,
      optimizeImage: function (blob, info) {
        return FDImageOptimizer.optimizeImageBlob(blob, info.renderedSize);
      }
    });

    const title = result.title || location.hostname;
    const markdown = FDMarkdown.composeDocument(result, { title: title });

    // --- 2. Download ---------------------------------------------------------
    const filename = makeFilename(title, location.hostname);
    const blob = new Blob([markdown], { type: "text/markdown" });
    triggerDownload(blob, filename);

    return {
      ok: true,
      filename: filename,
      bytes: blob.size,
      mode: result.mode,
      imagesInlined: result.imagesInlined,
      imagesTotal: result.imagesTotal
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }

  // --- image fetching -------------------------------------------------------

  // http(s) images go through the service worker (extension host permission +
  // SSRF guard, same as freeze-dry); blob: and data: URLs belong to this page
  // and are fetched directly. Returns the image's Blob, or null for a failed
  // fetch; the core keeps the remote URL then.
  async function fetchImageBlob(href) {
    const url = new URL(href);
    if (url.protocol === "blob:" || url.protocol === "data:") {
      return (await fetch(url.href)).blob();
    }
    const response = await chrome.runtime.sendMessage({
      command: "FD_FETCH_RESOURCE",
      url: url.href,
      pageHost: pageHost
    });
    if (!response || !response.ok || !response.base64) {
      return null;
    }
    return new Blob([FDImageOptimizer.base64ToBytes(response.base64)], {
      type: FDImageOptimizer.normalizeMime(response.contentType)
    });
  }

  // --- helpers -------------------------------------------------------------

  // Same sanitization as capture-page.js, with a .md extension.
  function makeFilename(title, hostname) {
    const base = (title || hostname || "saved-page")
      .normalize("NFKC")
      .replace(/[<>:"/\\|?* -]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/g, "")
      .slice(0, 120);
    return (base || "saved-page") + ".md";
  }

  // Identical to capture-page.js: download from the page via a throwaway
  // <a download>; the DOM was already cloned, so the anchor can't leak into
  // the export.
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
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 60000);
  }
})()
