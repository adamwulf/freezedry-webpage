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
// Because scripts are stripped, the saved DOM must already carry the page's
// current visual state. freeze-dry serializes each <style> by its text, so rules
// that a runtime engine (Emotion, styled-components, adopted stylesheets) injects
// straight into the CSSOM — leaving the <style> element empty — would be lost, and
// components styled that way (e.g. an open sidebar/tray) collapse. We snapshot the
// live CSSOM and re-materialize it onto the clone; see snapshotCssomStyles /
// materializeCssom.
// Form edits also live in properties rather than HTML defaults. Snapshot them
// before cloning and write serializable defaults only into the archived DOM.
// The saved page is opened later in a window of any height, so everything that
// resolves against the viewport HEIGHT (vh units, height media queries, a root
// height:100%, …) is frozen at its capture-time value; see the viewport-height
// freeze section.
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

  const FREEZE_DRY_VERSION = "freeze-dry@1.0.0";
  const CAPTURE_META_NAME = "freezedry-webpage-capture";
  const FREEZE_DRY_TIMEOUT_MS = 30000; // freeze-dry's own crawl budget
  const HARD_DEADLINE_MS = 90000; // backstop: one dead sub-resource must not hang forever
  // Viewport-height freeze (see that section). AXIS_ATTRIBUTE keys the injected
  // rule that gives a ::before/::after its own vb/vi axis; AXIS_LAYER names the
  // cascade layer that rule rides in.
  const AXIS_ATTRIBUTE = "data-freezedry-axis";
  const AXIS_LAYER = "freezedry-axis";
  // The properties a percentage resolves against the viewport on the root
  // element (see collectRootPercentageHeights).
  const ROOT_HEIGHT_PROPERTIES = ["height", "min-height", "max-height"];
  // The sizing keywords that fill the containing block, as Chromium's Typed OM
  // reports them.
  const FILL_KEYWORD = /^(?:-webkit-fill-available|stretch)$/i;
  // will-change names that make an element contain abspos boxes, each measured
  // in Chromium (see absoluteContainingBlock), by the rule they follow:
  // transform-family names apply only to a box that is not plain inline, and
  // filter names never to the root. Up here because the census runs before
  // control reaches the code below the capture's return.
  const TRANSFORM_WILL_CHANGE = new Set([
    "transform", "-webkit-transform", "translate", "rotate", "scale",
    "perspective", "-webkit-perspective", "transform-style",
    "offset-path", "offset-position"
  ]);
  const FILTER_WILL_CHANGE = new Set(["filter", "-webkit-filter", "backdrop-filter"]);
  const CONTAINING_WILL_CHANGE = new Set(["position", "contain"]);

  // Shared viewport-height rewriter (src/lib/viewport-units.js), which the
  // popup injects before this script. If the lib is missing (this script
  // injected on its own), captures skip the viewport-height freeze.
  const viewportUnits =
    typeof FDViewportUnits === "object" && FDViewportUnits !== null
      ? FDViewportUnits
      : null;
  // The capture-time viewport. The freeze bakes its height into the archive;
  // the width is recorded in the meta and sizes the media probe only.
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const rootVertical = rootWritingModeIsVertical();
  // The :root custom properties every rewritten length resolves against. Empty
  // turns the whole freeze off (see viewportUnitVariablesCss).
  const viewportUnitVariables = viewportUnitVariablesCss();

  // Build capture metadata at function scope so the dryResource callback below —
  // which freeze-dry invokes on the CLONE — can close over it and stamp a small,
  // self-describing meta tag into the saved file.
  const capturedAt = new Date();
  const metadata = {
    v: 1,
    url: document.URL,
    title: document.title,
    capture_ts: capturedAt.toISOString(),
    viewport_width: viewportWidth,
    viewport_height: viewportHeight,
    freeze_dry_version: FREEZE_DRY_VERSION
  };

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

  // Aborting this stops freeze-dry's crawl if the hard deadline fires; freeze-dry
  // threads the signal into fetchResource so no new sub-resource fetches start.
  const captureController = new AbortController();

  // The live-CSSOM snapshot, assigned just before freeze-dry clones (see below).
  // Declared at function scope — NOT inside the try — so the dryResource callback,
  // itself a function-scope declaration freeze-dry invokes during the crawl, can
  // close over it. A const inside the try would be block-scoped and invisible to
  // dryResource, raising "cssomSnapshot is not defined" when the crawl runs.
  let cssomSnapshot = null;
  const formSnapshots = new WeakMap();

  // Viewport-height censuses of the live page, assigned right before freeze-dry
  // clones it so the element paths they record match the clone. Function scope
  // for the same reason as cssomSnapshot.
  let rootHeightBakes = [];
  let initialContainingBlockPins = [];
  let writingModeAxes = [];
  // Linked sheets are rewritten during the crawl, before the root document
  // dries (see rewriteStylesheetResource). linkedLogicalUnits says whether
  // boxes need their own vb/vi axis.
  let linkedUnitRewrites = 0;
  let linkedLogicalUnits = 0;
  // The blank frame captureSizedView answers media through after a resize.
  let mediaProbe = null;
  // How the root document's CSS evaluates media at the capture viewport.
  const captureMedia = { matches: matchesAtCapture, importedSheet: freezeStylesheetUrl };

  try {
    const freezeDryModule = await import(
      chrome.runtime.getURL("src/vendor/freeze-dry.js")
    );
    const freezeDry =
      freezeDryModule.freezeDry ||
      freezeDryModule.default?.freezeDry ||
      freezeDryModule.default?.default ||
      freezeDryModule.default;

    if (typeof freezeDry !== "function") {
      throw new Error("The vendored freeze-dry function could not be loaded.");
    }

    // Snapshot the CSSOM before freeze-dry clones the live document. Runtime
    // styling engines (Emotion, styled-components) and constructable/adopted
    // stylesheets inject their rules straight into a sheet via insertRule, so the
    // owning <style> element serializes EMPTY — its rules live only in
    // sheet.cssRules, which freeze-dry never reads. We capture that text now, from
    // the live sheets that are the source of truth, and re-materialize it onto the
    // clone in dryResource. Taken here, before the clone, so element order still
    // matches what freeze-dry will clone. See materializeCssom. Assigns the
    // function-scope binding declared above so dryResource can read it.
    cssomSnapshot = snapshotCssomStyles();
    snapshotFormValues(document);
    // MUST stay immediately before the freezeDry call, which clones the
    // document synchronously: nothing can mutate the DOM in between, so a path
    // recorded now resolves to the same node in the clone.
    collectViewportCensuses();

    const html = await withHardDeadline(
      freezeDry(document, {
        now: capturedAt,
        dryResource: dryResource,
        fetchResource: fetchResource,
        signal: captureController.signal,
        timeout: FREEZE_DRY_TIMEOUT_MS
      }),
      HARD_DEADLINE_MS,
      function () {
        captureController.abort();
      }
    );

    const filename = makeFilename(document.title, location.hostname);
    // True byte size (UTF-8), not html.length (UTF-16 code units).
    const blob = new Blob([html], { type: "text/html" });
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
  } finally {
    if (mediaProbe) {
      mediaProbe.remove();
    }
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

  // --- freeze-dry callbacks ------------------------------------------------

  // Runs for every resource freeze-dry processes, on the CLONE (resource.doc),
  // never the live page. For the root document we stamp a small self-describing
  // meta tag and freeze the viewport height; for every document we drop
  // non-archival resource hints.
  function dryResource(resource, isRootDocument) {
    // The census-driven freeze passes match recorded element paths and child
    // counts, so they run first: before materializeFormValues adds placeholder
    // options and before dry() removes nodes. They return the rules that give
    // ::before/::after boxes their own vb/vi axis, injected with the :root
    // variables after dry().
    let pseudoAxisRules = "";
    if (isRootDocument && resource.doc && viewportUnitVariables) {
      pseudoAxisRules = applyViewportCensuses(resource.doc);
    }
    // Do this before dry() removes nodes and changes the positional mapping.
    materializeFormValues(resource);
    resource.dry();

    if (!resource.doc) {
      // A linked or @imported stylesheet. Its CSS never reaches the clone's
      // DOM — freeze-dry serializes it into a data: URL from this object — so
      // this is the only place its units can be rewritten.
      try {
        rewriteStylesheetResource(resource);
      } catch (error) {
        warnFreezeStep("linked stylesheet rewrite", error);
      }
      return;
    }

    if (isRootDocument) {
      let head = resource.doc.head;
      if (!head) {
        head = resource.doc.createElement("head");
        resource.doc.documentElement.insertBefore(
          head, resource.doc.documentElement.firstChild
        );
      }
      const meta = resource.doc.createElement("meta");
      meta.setAttribute("name", CAPTURE_META_NAME);
      // Built with DOM APIs so the JSON content is quote-escaped on serialize.
      meta.setAttribute("content", JSON.stringify(metadata));
      head.appendChild(meta);

      // Re-inject the runtime-only CSS captured from the live CSSOM (Emotion,
      // styled-components, adopted stylesheets) that would otherwise be lost.
      // Root document only: cssomSnapshot describes the top document, so applying
      // it to a nested frame's <style> elements would be wrong.
      materializeCssom(resource.doc, cssomSnapshot);

      // After dry(), which re-serializes <style> bodies and would drop an
      // earlier edit, and after materializeCssom, so the CSS it restores is
      // rewritten too. Root document only: a framed document has its own
      // viewport, so its CSS keeps resolving against the frame box.
      if (viewportUnitVariables) {
        try {
          applyViewportUnitRewrites(resource.doc, head, pseudoAxisRules);
        } catch (error) {
          warnFreezeStep("CSS rewrite", error);
        }
        try {
          applyRootPercentageHeights(resource.doc, rootHeightBakes);
        } catch (error) {
          warnFreezeStep("root height bake", error);
        }
      }
    }

    // Preload/prefetch/etc. hints describe a live network the archive can't use.
    const nonArchivalRelations = new Set([
      "dns-prefetch", "manifest", "modulepreload",
      "preconnect", "prefetch", "preload", "prerender"
    ]);
    for (const link of resource.doc.querySelectorAll("link[rel]")) {
      const relations = link.rel.toLowerCase().split(/\s+/);
      if (relations.some(function (relation) {
        return nonArchivalRelations.has(relation);
      })) {
        link.remove();
      }
    }
  }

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

  // Reject if the capture has not settled by deadlineMs, so a single dead
  // sub-resource cannot keep the whole crawl open indefinitely (gotcha: freeze-
  // dry awaits every in-flight sub-resource promise). onTimeout aborts the crawl.
  function withHardDeadline(promise, deadlineMs, onTimeout) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        if (onTimeout) {
          try {
            onTimeout();
          } catch (error) {
            /* aborting is best-effort */
          }
        }
        reject(new Error("Freeze-dry timed out after " + deadlineMs + " ms."));
      }, deadlineMs);
      promise.then(
        function (value) { clearTimeout(timer); resolve(value); },
        function (error) { clearTimeout(timer); reject(error); }
      );
    });
  }

  // --- Form value materialization ----------------------------------------

  function formControls(doc) {
    return Array.from(doc.querySelectorAll("input, textarea, select"))
      .filter(function (element) {
        return element.namespaceURI === "http://www.w3.org/1999/xhtml";
      });
  }

  // Take primitive copies synchronously before freeze-dry clones. Reading the
  // live controls in dryResource would mix capture-time DOM with edits made
  // while subresources were downloading. Include controls outside <form> too.
  // Key by document identity, not URL: two frames may share a URL but differ.
  function snapshotFormValues(doc) {
    if (formSnapshots.has(doc)) {
      return;
    }
    formSnapshots.set(doc, formControls(doc).map(function (element) {
      return {
        tag: element.localName,
        type: element.type,
        value: element.value,
        checked: element.checked,
        selected: element.localName === "select"
          ? Array.from(element.options, function (option) { return option.selected; })
          : null
      };
    }));
    for (const frame of doc.querySelectorAll("frame, iframe")) {
      try {
        if (frame.contentDocument) {
          snapshotFormValues(frame.contentDocument);
        }
      } catch (error) {
        // Cross-origin frames have no readable live state in this context.
      }
    }
  }

  function materializeFormValues(resource) {
    if (!resource.doc) {
      return;
    }
    const snapshot = formSnapshots.get(resource.originalDoc);
    const controls = formControls(resource.doc);
    if (snapshot && controls.length === snapshot.length) {
      controls.forEach(function (element, index) {
        const state = snapshot[index];
        if (element.localName !== state.tag || element.type !== state.type) {
          return;
        }
        if (state.tag === "input") {
          if (state.type === "file") {
            // Browsers cannot restore a file picker from HTML, nor should the
            // archive imply that it contains the user's local file contents.
            element.removeAttribute("value");
          } else if (!["submit", "reset", "button", "image", "hidden", "checkbox", "radio"].includes(state.type)) {
            // These excluded types already reflect .value into the attribute.
            // In particular, absent submit/reset values must stay absent so
            // the browser continues to display its default button label.
            element.setAttribute("value", state.value);
          }
          if (state.type === "checkbox" || state.type === "radio") {
            element.toggleAttribute("checked", state.checked);
          }
        } else if (state.tag === "textarea") {
          // The HTML parser discards one leading LF immediately after the
          // opening textarea tag, so protect a user-entered leading newline.
          element.textContent = state.value.startsWith("\n")
            ? "\n" + state.value : state.value;
        } else if (element.options.length === state.selected.length) {
          Array.from(element.options).forEach(function (option, optionIndex) {
            option.toggleAttribute("selected", state.selected[optionIndex]);
          });
          if (!element.multiple && element.size <= 1 && !state.selected.some(Boolean)) {
            // A single select auto-selects its first option on reload. An empty,
            // hidden selection keeps a programmatically cleared select blank.
            const empty = resource.doc.createElement("option");
            empty.value = "";
            empty.hidden = true;
            empty.disabled = true;
            empty.setAttribute("selected", "");
            element.appendChild(empty);
          }
        }
      });
    }
  }

  // --- CSSOM materialization ----------------------------------------------

  // Serialize a live CSSStyleSheet back to CSS text from its cssRules — the
  // authoritative record of what the browser applies, reflecting the original
  // text PLUS any runtime insertRule/deleteRule/mutation. Returns null for a
  // cross-origin sheet (reading cssRules throws SecurityError), an empty sheet, or
  // a DISABLED sheet — its rules are not applied on the live page, so re-emitting
  // them active would add styling the user does not see. In each case we leave
  // freeze-dry's default handling untouched.
  function serializeSheetToCss(sheet) {
    if (sheet.disabled) {
      return null;
    }
    try {
      const rules = sheet.cssRules;
      if (!rules || rules.length === 0) {
        return null;
      }
      let css = "";
      for (const rule of rules) {
        css += rule.cssText + "\n";
      }
      return css;
    } catch (error) {
      return null; // cross-origin sheet: not readable, fetched by freeze-dry instead
    }
  }

  // Read the live document's CSSOM once, before freeze-dry clones it. styleTexts
  // is aligned by index with document.querySelectorAll("style") so the clone's
  // <style> elements (same order) can be matched positionally. adopted holds the
  // serialized constructable stylesheets, which have no backing element at all.
  // Limitation (c): only the top document's adoptedStyleSheets are read. A shadow
  // root's adopted sheets are skipped because freeze-dry does not capture shadow
  // DOM at all, so there is no cloned shadow tree to attach them to.
  function snapshotCssomStyles() {
    const styleTexts = [];
    for (const styleEl of document.querySelectorAll("style")) {
      styleTexts.push(styleEl.sheet ? serializeSheetToCss(styleEl.sheet) : null);
    }
    const adopted = [];
    for (const sheet of document.adoptedStyleSheets || []) {
      const css = serializeSheetToCss(sheet);
      if (css) {
        adopted.push(css);
      }
    }
    return { styleTexts: styleTexts, adopted: adopted };
  }

  // Write the snapshotted CSSOM text into the CLONE. We only fill a <style> whose
  // clone serialized EMPTY: a non-empty one was already captured — and had its
  // url()s rewritten to data: URIs — by freeze-dry's crawl, so overwriting it
  // would REGRESS a page that works today. That "fill only the empty ones" seam is
  // exactly the set of sheets freeze-dry loses (rules injected via the CSSOM, not
  // present in the element's text). Positional match by index; if the live DOM
  // mutated between snapshot and clone the counts diverge, and we skip rather than
  // risk mis-pairing.
  // Limitation (a): url()/@font-face assets referenced only by these materialized
  //   rules are not re-crawled (this runs after freeze-dry's crawl), so such sub-
  //   resources stay as URLs; layout and color rules inline fine.
  // Limitation (b): the mixed case — a <style> with authored text that ALSO had
  //   rules added later via insertRule — keeps only the authored text. Its clone
  //   serialized non-empty, so fill-only-empty skips it; recovering just the extra
  //   rules would risk clobbering the url()s freeze-dry already inlined there.
  function materializeCssom(cloneDoc, snapshot) {
    const cloneStyles = cloneDoc.querySelectorAll("style");
    if (cloneStyles.length === snapshot.styleTexts.length) {
      cloneStyles.forEach(function (styleEl, index) {
        const css = snapshot.styleTexts[index];
        if (css && styleEl.textContent.trim() === "") {
          styleEl.textContent = css;
        }
      });
    }
    // Adopted stylesheets have no <style> of their own; emit fresh ones. They
    // apply after the document's author sheets; appending at the end of <head> is
    // an approximation of that cascade position — faithful unless an author <style>
    // in <body> was meant to sit between the two, which is uncommon.
    if (snapshot.adopted.length > 0) {
      const head = cloneDoc.head || cloneDoc.documentElement;
      for (const css of snapshot.adopted) {
        const styleEl = cloneDoc.createElement("style");
        styleEl.setAttribute("data-freezedry-adopted", "");
        styleEl.textContent = css;
        head.appendChild(styleEl);
      }
    }
  }

  // --- Viewport-height freeze ---------------------------------------------
  //
  // A saved page is opened later in a window of any height, and everything
  // that resolves against the viewport HEIGHT would then lay out differently
  // than it did at capture: a 100vh hero, a (min-height) media query, a root
  // height:100%, an absolute box sized against the initial containing block.
  // The freeze keeps each of these at its capture-time value, so the archive
  // renders as if its viewport height were always the capture height. The
  // width stays live: vw is never rewritten, and the width-axis variables hold
  // 1vw. Ported from the Allume browser extension; the CSS rewrite itself is
  // src/lib/viewport-units.js.
  //
  // Every rewrite happens IN PLACE, in the CSS the archive already carries: a
  // <style> body, an inline style attribute, and a linked or @imported sheet's
  // data: URL. A declaration never moves, so it wins or loses the cascade
  // exactly as before and only its VALUE changes. Appending rewritten copies
  // instead would resurrect declarations the page deliberately overrode.
  //
  // The censuses read the LIVE page right before freeze-dry clones it, so the
  // element paths they record resolve in the clone. Each pass degrades to a
  // logged no-op: a layout refinement must never turn a working capture into a
  // failed one.

  function warnFreezeStep(step, error) {
    console.warn("[FreezeDry] viewport-height freeze: " + step + " failed", error);
  }

  // Empty for a missing lib or a degenerate viewport, which turns the freeze
  // off rather than write a poison variable: a zero height yields 0px and every
  // rewritten box collapses, and a non-finite one yields NaNpx, which makes each
  // var()-bearing declaration compute to its INITIAL value. The var() fallback
  // rescues neither, because it fires only where the variable is absent.
  //
  // The height axis is the capture-time px. The width axis is 1vw, which a
  // custom property carries as a token and the box that uses it resolves
  // against the live window width — so vmin and vmax compare the live width
  // with the frozen height.
  function viewportUnitVariablesCss() {
    if (!viewportUnits || !isFinite(viewportHeight) || viewportHeight <= 0) {
      return "";
    }
    const height = viewportHeightUnit();
    const names = viewportUnits.VARIABLES;
    return ":root{" + declarationList([
      [names.vh, height],
      [names.vmin, "min(1vw, " + height + ")"],
      [names.vmax, "max(1vw, " + height + ")"]
    ].concat(axisVariables(rootVertical))) + "}";
  }

  // One percent of the capture-time viewport height, in px.
  function viewportHeightUnit() {
    return cssPixels(viewportHeight / 100);
  }

  function cssPixels(value) {
    return String(Math.round(value * 100) / 100) + "px";
  }

  // vb and vi for a box of either axis: a vertical box's block axis is the
  // width, a horizontal box's inline axis is.
  function axisVariables(vertical) {
    const names = viewportUnits.VARIABLES;
    return [
      [names.vb, vertical ? "1vw" : viewportHeightUnit()],
      [names.vi, vertical ? viewportHeightUnit() : "1vw"]
    ];
  }

  function declarationList(declarations) {
    return declarations.map(function ([name, value]) {
      return name + ":" + value;
    }).join(";");
  }

  function isVerticalWritingMode(writingMode) {
    return /^(?:vertical|sideways|tb)/i.test(String(writingMode || ""));
  }

  function rootWritingModeIsVertical() {
    try {
      return isVerticalWritingMode(
        window.getComputedStyle(document.documentElement).writingMode);
    } catch (error) {
      return false;
    }
  }

  // Each census degrades to empty on failure.
  function collectViewportCensuses() {
    if (!viewportUnitVariables) {
      return;
    }
    try {
      rootHeightBakes = collectRootPercentageHeights();
    } catch (error) {
      rootHeightBakes = [];
      warnFreezeStep("root height census", error);
    }
    try {
      initialContainingBlockPins = collectInitialContainingBlockPins();
    } catch (error) {
      initialContainingBlockPins = [];
      warnFreezeStep("initial containing block census", error);
    }
    try {
      writingModeAxes = collectWritingModeAxes();
    } catch (error) {
      writingModeAxes = [];
      warnFreezeStep("writing mode census", error);
    }
  }

  // The census-driven passes, on the pristine clone before dry(), whose
  // script/noscript removal would shift the recorded paths. Returns the
  // pseudo-element axis rules for applyViewportUnitRewrites.
  function applyViewportCensuses(doc) {
    try {
      applyInitialContainingBlockPins(doc, initialContainingBlockPins);
    } catch (error) {
      warnFreezeStep("initial containing block pins", error);
    }
    try {
      return applyWritingModeAxes(doc, writingModeAxes);
    } catch (error) {
      warnFreezeStep("writing mode axes", error);
      return "";
    }
  }

  // freeze-dry turns a <link rel=stylesheet> into a link whose href is a
  // data:text/css URL built from resource.blob, which is built from
  // resource.string — so shadowing `string` with an own property IS the
  // rewrite: the data URL freeze-dry writes a moment later serializes whatever
  // is there. A freeze-dry upgrade must re-check this seam. Only a stylesheet
  // resource has a `string` and no `doc`. Media are not frozen here: a sheet
  // is crawled for framed documents too, whose media answer to the frame's own
  // viewport (see freezeLinkedStylesheetMedia).
  function rewriteStylesheetResource(resource) {
    if (!viewportUnitVariables || typeof resource.string !== "string" ||
      !viewportUnits.hasViewportUnit(resource.string)) {
      return;
    }
    const rewritten = viewportUnits.rewrite(resource.string, null);
    if (!rewritten.rewrites) {
      return;
    }
    Object.defineProperty(resource, "string", {
      value: rewritten.css, configurable: true
    });
    linkedUnitRewrites += rewritten.rewrites;
    linkedLogicalUnits += rewritten.logical;
  }

  // Rewrites the clone's own CSS, freezes its height-derived media, and
  // injects the :root variables the rewrites resolve against, with the rules
  // that give pseudo-elements their own axis.
  function applyViewportUnitRewrites(doc, head, pseudoAxisRules) {
    const rewrites = linkedUnitRewrites + rewriteStyleElements(doc) +
      rewriteInlineStyles(doc);
    freezeLinkedStylesheetMedia(doc);
    freezeMediaAttributes(doc);
    if (rewrites > 0) {
      // A custom property resolves through the cascade, not source order, so
      // the variables work from anywhere in the document.
      const style = doc.createElement("style");
      style.textContent = viewportUnitVariables;
      head.appendChild(style);
    }
    if (pseudoAxisRules) {
      // First in head, which is what makes its layer the first one.
      const style = doc.createElement("style");
      style.textContent = viewportUnits.rewrite(pseudoAxisRules, null).css;
      head.insertBefore(style, head.firstChild);
    }
  }

  // The type gate is freeze-dry's own rule for what counts as CSS: running a
  // CSS rewriter over a <style type="text/less"> would corrupt it.
  function rewriteStyleElements(doc) {
    let rewrites = 0;
    for (const element of doc.querySelectorAll("style")) {
      const type = element.getAttribute("type");
      if (type && type.trim().toLowerCase() !== "text/css") {
        continue;
      }
      const css = element.textContent;
      if (typeof css !== "string" ||
        !(viewportUnits.hasViewportUnit(css) || /@(?:media|import)\b/i.test(css))) {
        continue;
      }
      const rewritten = viewportUnits.rewrite(css, captureMedia);
      if (rewritten.css !== css) {
        element.textContent = rewritten.css;
        rewrites += rewritten.rewrites;
      }
    }
    return rewrites;
  }

  function rewriteInlineStyles(doc) {
    let rewrites = 0;
    for (const element of doc.querySelectorAll("[style]")) {
      const attribute = element.getAttribute("style");
      if (!attribute || !viewportUnits.hasViewportUnit(attribute)) {
        continue;
      }
      const rewritten = viewportUnits.rewrite(attribute, null);
      if (rewritten.rewrites) {
        element.setAttribute("style", rewritten.css);
        rewrites += rewritten.rewrites;
      }
    }
    return rewrites;
  }

  // A linked sheet of the root document is a data: URL by now, its units
  // already rewritten during the crawl. Its media, and those of the sheets it
  // @imports, are frozen here: the root document is the one whose viewport the
  // capture measured.
  function freezeLinkedStylesheetMedia(doc) {
    for (const link of doc.querySelectorAll("link[href]")) {
      if (!isStylesheetElement(link)) {
        continue;
      }
      const frozen = freezeStylesheetUrl(link.getAttribute("href"));
      if (frozen !== null) {
        link.setAttribute("href", frozen);
      }
    }
  }

  // A media attribute is a media query list on its own, so it is frozen as the
  // prelude of an empty rule.
  function freezeMediaAttributes(doc) {
    for (const element of doc.querySelectorAll("style[media], link[media]")) {
      const media = element.getAttribute("media");
      if (!isStylesheetElement(element) || /[{};]/.test(media)) {
        continue;
      }
      const frozen = viewportUnits.rewrite("@media " + media + "{}", captureMedia);
      if (frozen.media) {
        element.setAttribute("media", frozen.css.slice("@media ".length, -"{}".length));
      }
    }
  }

  // The capture viewport's answer to one media feature, or null to leave the
  // feature as authored.
  function matchesAtCapture(query) {
    try {
      const view = captureSizedView();
      if (!view) {
        return null;
      }
      const list = view.matchMedia(query);
      return list.media === "not all" ? null : list.matches;
    } catch (error) {
      return null;
    }
  }

  // The census measured the viewport before the crawl and media are read after
  // it, so a window resized in between answers through a blank frame of the
  // captured size instead. Made only then, after the clone exists, and removed
  // when the capture ends. null where neither has the captured size.
  function captureSizedView() {
    if (window.innerWidth === viewportWidth && window.innerHeight === viewportHeight) {
      return window;
    }
    if (!mediaProbe) {
      mediaProbe = document.createElement("iframe");
      mediaProbe.setAttribute("aria-hidden", "true");
      mediaProbe.setAttribute("tabindex", "-1");
      for (const [name, value] of [
        ["position", "fixed"], ["left", "-100000px"], ["top", "0px"],
        ["width", viewportWidth + "px"], ["height", viewportHeight + "px"],
        ["border", "0px"], ["visibility", "hidden"], ["pointer-events", "none"]
      ]) {
        mediaProbe.style.setProperty(name, value, "important");
      }
      (document.body || document.documentElement).appendChild(mediaProbe);
    }
    const view = mediaProbe.contentWindow;
    return view && view.innerWidth === viewportWidth && view.innerHeight === viewportHeight
      ? view
      : null;
  }

  // A stylesheet data: URL with its media frozen, or null to keep the URL as
  // it was. Reached for the root's linked sheets and, through the rewriter, for
  // every sheet one of them or a <style> @imports.
  function freezeStylesheetUrl(url) {
    const css = decodeFrozenStylesheet(url);
    if (css === null) {
      return null;
    }
    const rewritten = viewportUnits.rewrite(css, captureMedia);
    if (rewritten.css === css) {
      return null;
    }
    return "data:text/css;charset=utf-8;base64," + utf8ToBase64(rewritten.css);
  }

  function isStylesheetElement(element) {
    return element.localName === "style" || (
      element.localName === "link" &&
      (element.getAttribute("rel") || "")
        .toLowerCase().split(/\s+/).includes("stylesheet")
    );
  }

  // The CSS of a base64 text/css data: URL, as freeze-dry writes them, or null.
  function decodeFrozenStylesheet(href) {
    if (typeof href !== "string") {
      return null;
    }
    const match = /^data:([^,]*),([\s\S]*)$/i.exec(href);
    if (!match) {
      return null;
    }
    const parts = match[1].split(";").map(function (part) {
      return part.trim();
    });
    const mediaType = parts.shift()?.toLowerCase();
    const encoding = parts.pop()?.toLowerCase();
    const supportedCharset = parts.length === 0 ||
      (parts.length === 1 && /^charset=utf-8$/i.test(parts[0]));
    if (mediaType !== "text/css" || encoding !== "base64" || !supportedCharset) {
      return null;
    }
    try {
      const base64 = decodeURIComponent(match[2]);
      return new TextDecoder("utf-8", { fatal: true }).decode(base64ToBytes(base64));
    } catch (error) {
      return null;
    }
  }

  function utf8ToBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
  }

  // vb and vi resolve in each box's own writing mode, so the :root variables
  // are right only for boxes on the root's axis. Recorded here: every element
  // whose axis differs from its parent's, and every ::before/::after whose axis
  // differs from its element's. Each also carries the custom properties it
  // holds with a vb/vi token: a custom property keeps the token until a box
  // uses it, but a var() in one is substituted where it is DECLARED, so the
  // rewritten form inherited across an axis change would carry the wrong axis.
  // A vertical box whose height is auto under a horizontal parent takes its
  // available inline space from the initial containing block, and so does a
  // vertical root: those record their used height as well.
  function collectWritingModeAxes() {
    const entries = [];
    const vertical = new Map();
    for (const element of document.querySelectorAll("*")) {
      const style = window.getComputedStyle(element);
      const elementVertical = isVerticalWritingMode(style.writingMode);
      vertical.set(element, elementVertical);
      const flipped = vertical.has(element.parentElement)
        ? vertical.get(element.parentElement) !== elementVertical
        : elementVertical !== rootVertical;
      const pseudos = [];
      for (const pseudo of ["::before", "::after"]) {
        const pseudoStyle = window.getComputedStyle(element, pseudo);
        if (pseudoStyle.content && pseudoStyle.content !== "none" &&
          pseudoStyle.content !== "normal" &&
          isVerticalWritingMode(pseudoStyle.writingMode) !== elementVertical) {
          pseudos.push({
            pseudo: pseudo,
            vertical: !elementVertical,
            customProperties: logicalCustomProperties(pseudoStyle)
          });
        }
      }
      const definesInlineSize = elementVertical &&
        (flipped || element === document.documentElement);
      const inlineSize = definesInlineSize ? autoUsedHeight(element, style) : null;
      if (flipped || pseudos.length > 0 || inlineSize !== null) {
        entries.push({
          ...elementFingerprint(element),
          vertical: elementVertical,
          flipped: flipped,
          customProperties: flipped ? logicalCustomProperties(style) : [],
          pseudos: pseudos,
          inlineSize: inlineSize
        });
      }
    }
    return entries.filter(function (entry) {
      return entry.path !== null;
    });
  }

  function logicalCustomProperties(style) {
    const properties = [];
    for (let index = 0; index < style.length; index += 1) {
      const name = style[index];
      if (typeof name !== "string" || name.indexOf("--") !== 0) {
        continue;
      }
      const value = style.getPropertyValue(name).trim();
      if (viewportUnits.rewrite(name + ":" + value, null).logical > 0) {
        properties.push([name, value]);
      }
    }
    return properties;
  }

  // The used height of a box whose computed height is auto, or null.
  function autoUsedHeight(element, style) {
    if (typeof element.computedStyleMap !== "function" ||
      String(element.computedStyleMap().get("height")) !== "auto") {
      return null;
    }
    return /px$/.test(style.height) ? style.height : null;
  }

  // Applies the census to the clone. A recorded inline size is always pinned as
  // the box's height, whatever units the page uses. Each axis change gets its
  // own vb/vi variables and re-declares its vb/vi custom properties inline, and
  // each differing pseudo-element gets a rule keyed by AXIS_ATTRIBUTE, which is
  // returned for the injected style; those two only where the archive uses vb
  // or vi at all. A path that no longer resolves is skipped, not guessed at.
  function applyWritingModeAxes(doc, entries) {
    const logical = carriesLogicalUnits(doc);
    const rules = [];
    let keyed = 0;
    for (const entry of entries) {
      const element = resolveFingerprint(doc, entry);
      if (!element) {
        continue;
      }
      if (entry.inlineSize !== null) {
        element.style.setProperty("height", entry.inlineSize, "important");
      }
      if (!logical) {
        continue;
      }
      // !important, the strongest an author declaration gets: the re-declared
      // value is the computed one, the page's cascade already applied, and a
      // page !important (an `inherit`, say) would otherwise bring back the
      // value substituted on the other axis.
      if (entry.flipped) {
        for (const [name, value] of axisVariables(entry.vertical).concat(entry.customProperties)) {
          element.style.setProperty(name, value, "important");
        }
      }
      if (entry.pseudos.length === 0) {
        continue;
      }
      const key = String(keyed);
      keyed += 1;
      element.setAttribute(AXIS_ATTRIBUTE, key);
      for (const pseudo of entry.pseudos) {
        const declarations = axisVariables(pseudo.vertical).concat(
          pseudo.customProperties.filter(function ([, value]) {
            return !/[{};]/.test(value);
          }))
          .map(function ([name, value]) {
            return [name, value + " !important"];
          });
        rules.push("[" + AXIS_ATTRIBUTE + "=\"" + key + "\"]" + pseudo.pseudo +
          "{" + declarationList(declarations) + "}");
      }
    }
    // A pseudo-element takes no inline style. Among !important declarations
    // the FIRST cascade layer wins whatever the specificity, so the rules go in
    // a layer injected ahead of every page stylesheet.
    return rules.length ? "@layer " + AXIS_LAYER + "{" + rules.join("") + "}" : "";
  }

  // Whether any vb/vi reaches the archive: linked sheets were rewritten during
  // the crawl; the clone's own CSS, and the CSSOM text materializeCssom will
  // restore into it, are still as authored.
  function carriesLogicalUnits(doc) {
    const pattern = /\d[dsl]?v[bi]/i;
    const restored = cssomSnapshot
      ? cssomSnapshot.styleTexts.concat(cssomSnapshot.adopted)
      : [];
    return linkedLogicalUnits > 0 ||
      restored.some(function (css) {
        return Boolean(css) && pattern.test(css);
      }) ||
      Array.from(doc.querySelectorAll("style")).some(function (style) {
        return pattern.test(style.textContent);
      }) ||
      Array.from(doc.querySelectorAll("[style]")).some(function (element) {
        return pattern.test(element.getAttribute("style"));
      });
  }

  // A computed-absolute element with no positioned, transformed or filtered
  // ancestor takes the INITIAL containing block as its containing block, and
  // that is viewport-sized: a percentage top, height, min-height or
  // max-height, a bottom anchor, a top+bottom stretch and auto-margin
  // centering all re-resolve against the window. Such a box keeps its
  // capture-time vertical frame instead, never a used height that content
  // could change: a percentage top becomes its used px, a bottom inset keeps
  // the bottom EDGE where it was, and a percentage height, min-height or
  // max-height becomes the px it resolved to (a fill-keyword height, which
  // fills the frame whatever the content, its used height). Stretching,
  // centering, an image's aspect ratio
  // and width-based padding then resolve inside the same frame as at capture,
  // at whatever width the archive opens; the horizontal axis stays live.
  // Typed OM, like the root bake: a percentage survives as one, and an inset
  // never declared stays `auto` where getComputedStyle would resolve it to a
  // used px.
  function collectInitialContainingBlockPins() {
    const pins = [];
    const base = percentageHeightBase(document.documentElement, document.body,
      document.compatMode === "BackCompat");
    if (!base) {
      return pins;
    }
    for (const element of document.querySelectorAll("*")) {
      if (element === document.documentElement ||
        typeof element.computedStyleMap !== "function") {
        continue;
      }
      const style = window.getComputedStyle(element);
      if (style.position !== "absolute" || absoluteContainingBlock(element)) {
        continue;
      }
      const map = element.computedStyleMap();
      const top = String(map.get("top"));
      const bottom = String(map.get("bottom"));
      // getComputedStyle resolves a positioned box's insets to their used px.
      const pin = {
        ...elementFingerprint(element),
        top: top.indexOf("%") >= 0 && /px$/.test(style.top) ? style.top : null,
        bottom: bottom !== "auto" && bottomInsetMatchesLayout(element, style, base)
          ? bottomEdgeInset(base - parseFloat(style.bottom))
          : null,
        height: frozenHeight(element, map, "height", base),
        minHeight: frozenHeight(element, map, "min-height", base),
        maxHeight: frozenHeight(element, map, "max-height", base)
      };
      if (pin.path !== null && (pin.top !== null || pin.bottom !== null ||
        pin.height !== null || pin.minHeight !== null || pin.maxHeight !== null)) {
        pins.push(pin);
      }
    }
    return pins;
  }

  // A bottom inset that keeps a box's bottom edge `edge` px below the top of
  // the initial containing block, whatever the window height: the inset's
  // percentage resolves against that same height.
  function bottomEdgeInset(edge) {
    return edge >= 0
      ? "calc(100% - " + cssPixels(edge) + ")"
      : "calc(100% + " + cssPixels(-edge) + ")";
  }

  // Whether the used bottom inset describes where the box really ends. offsetTop
  // is relative to the initial containing block for a box whose offsetParent is
  // body (CSSOM View) and ignores transforms. They disagree for an inset that
  // anchor() resolves, which computes to a px measured against the document
  // rather than the ICB; pinning that px would move the box at any size, so it
  // is left as authored. An element with no offsetTop (an <svg> or MathML
  // root), and body, whose offsetTop is always 0, cannot be checked and are
  // trusted.
  function bottomInsetMatchesLayout(element, style, base) {
    if (!/px$/.test(style.bottom)) {
      return false;
    }
    if (typeof element.offsetTop !== "number" || element === document.body) {
      return true;
    }
    const edge = element.offsetTop + element.offsetHeight +
      (parseFloat(style.marginBottom) || 0);
    return Math.abs(edge - (base - parseFloat(style.bottom))) <= 1.5;
  }

  // The frozen value of a height property, or null to keep it as authored: a
  // percentage becomes the px it resolved to against `base` (null for a shape
  // resolvePercentage does not take). A fill keyword on `height` becomes the
  // used height, which is the frame's height whatever the content. On
  // min-height or max-height the used height can be the content's instead,
  // and freezing that would clip or pad the box at another width, so those
  // are kept as authored (a documented limit).
  function frozenHeight(element, map, property, base) {
    const computed = String(map.get(property)).trim();
    if (FILL_KEYWORD.test(computed)) {
      const pixels = property === "height" ? usedHeightPixels(element) : null;
      return pixels === null ? null : cssPixels(pixels);
    }
    return computed.indexOf("%") >= 0 ? resolvePercentage(computed, base) : null;
  }

  // Inline and !important, which outranks even an !important stylesheet rule.
  // Margins and transforms are left as authored: they resolve inside the
  // frozen frame.
  function applyInitialContainingBlockPins(doc, pins) {
    for (const pin of pins) {
      const element = resolveFingerprint(doc, pin);
      if (!element) {
        continue;
      }
      const style = element.style;
      if (pin.top !== null) {
        style.setProperty("top", pin.top, "important");
      }
      if (pin.bottom !== null) {
        style.setProperty("bottom", pin.bottom, "important");
      }
      if (pin.height !== null) {
        style.setProperty("height", pin.height, "important");
      }
      if (pin.minHeight !== null) {
        style.setProperty("min-height", pin.minHeight, "important");
      }
      if (pin.maxHeight !== null) {
        style.setProperty("max-height", pin.maxHeight, "important");
      }
    }
  }

  // The ancestor an absolute element resolves its insets against: the
  // practical subset of "establishes an absolute containing block" —
  // positioned ancestors plus the transform family. null means the initial
  // containing block. A miss here is wrong even at the capture size, because
  // the ICB pins write a bottom calc() and percentages measured against the
  // ICB. Each trigger below was measured in Chromium. The individual transform
  // properties (translate, rotate, scale), preserve-3d and offset-path each
  // contain abspos boxes while computed `transform` still reads "none". The
  // transform family does not apply to a plain inline box, and a filter never
  // makes the ROOT a containing block. container-type does NOT contain
  // (measured), so it is not on the list. will-change is a comma-separated
  // list of property names, matched whole (transform-origin does not contain).
  function absoluteContainingBlock(element) {
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = window.getComputedStyle(ancestor);
      const willChange = (style.willChange || "").split(",").map(function (name) {
        return name.trim();
      });
      const willChangeIn = function (names) {
        return willChange.some(function (name) {
          return names.has(name);
        });
      };
      const transforms = style.display !== "inline" && (
        style.transform !== "none" ||
        (style.translate && style.translate !== "none") ||
        (style.rotate && style.rotate !== "none") ||
        (style.scale && style.scale !== "none") ||
        style.transformStyle === "preserve-3d" ||
        (style.offsetPath && style.offsetPath !== "none") ||
        style.perspective !== "none" ||
        willChangeIn(TRANSFORM_WILL_CHANGE));
      const filters = ancestor !== document.documentElement && (
        (style.filter && style.filter !== "none") ||
        (style.backdropFilter && style.backdropFilter !== "none") ||
        willChangeIn(FILTER_WILL_CHANGE));
      // content-visibility auto/hidden contains abspos descendants even though
      // computed `contain` still reads "none".
      const contentVisibility = style.contentVisibility || "visible";
      if (style.position !== "static" ||
        willChangeIn(CONTAINING_WILL_CHANGE) ||
        transforms ||
        filters ||
        contentVisibility === "auto" ||
        contentVisibility === "hidden" ||
        /\b(layout|paint|strict|content)\b/.test(style.contain || "")) {
        return ancestor;
      }
    }
    return null;
  }

  // A percentage height resolves against the containing block, and the ROOT
  // element's containing block IS the viewport, so html{height:100%} tracks
  // the window height exactly the way 100vh does. A fill keyword
  // (-webkit-fill-available, stretch) fills the same box. Typed OM reports the
  // COMPUTED value — "100%" as authored, where getComputedStyle gives a used px
  // indistinguishable from an authored one — and reads through the whole
  // cascade, so a percentage in a cross-origin sheet is covered too.
  //
  // The root only, in standards mode: once html is a fixed px, a
  // body{height:100%} under it is deterministic for free, and under an auto
  // root a body percentage does not apply at all. In quirks mode (freeze-dry
  // keeps the doctype) a body percentage resolves against the viewport
  // directly, so body is baked as well. A body fill keyword under an auto root
  // is engine-dependent (Chromium fills the viewport, WebKit does not), so it
  // is baked only where it shaped the capture: the body's margin box is
  // exactly the viewport tall.
  function collectRootPercentageHeights() {
    const bakes = [];
    const root = document.documentElement;
    if (!root || typeof root.computedStyleMap !== "function") {
      return bakes;
    }
    const quirks = document.compatMode === "BackCompat";
    const body = document.body;
    const base = percentageHeightBase(root, body, quirks);
    if (!base) {
      return bakes;
    }
    collectPercentageHeights(root, "root", base, quirks, bakes);
    if (body && typeof body.computedStyleMap === "function") {
      collectPercentageHeights(body, "body", base, quirks, bakes);
    }
    return bakes;
  }

  // What a root percentage resolves against: the initial containing block,
  // which is the viewport minus any scrollbars. clientHeight reports exactly
  // that — on the ROOT in standards mode, and on BODY in quirks mode.
  function percentageHeightBase(root, body, quirks) {
    const element = quirks ? body : root;
    const measured = element ? element.clientHeight : 0;
    return measured > 0 ? measured : (viewportHeight > 0 ? viewportHeight : 0);
  }

  function collectPercentageHeights(element, target, base, quirks, bakes) {
    const map = element.computedStyleMap();
    const percentages = target === "root" || quirks;
    for (const property of ROOT_HEIGHT_PROPERTIES) {
      const computed = String(map.get(property));
      const fills = FILL_KEYWORD.test(computed.trim()) &&
        (percentages || marginBoxFillsViewport(element, base));
      if (!fills && (!percentages || computed.indexOf("%") < 0)) {
        continue;
      }
      // height carries its used value in px, and so does the box a fill
      // keyword sized; a min-height or max-height percentage has no used value
      // CSSOM exposes, so it is resolved against the base instead.
      let value = null;
      if (property === "height" || fills) {
        const pixels = usedHeightPixels(element);
        value = pixels === null ? null : cssPixels(pixels);
      } else {
        value = resolvePercentage(computed, base);
      }
      if (value !== null) {
        bakes.push({ target: target, property: property, value: value });
      }
    }
  }

  // The used height, under the element's OWN box-sizing, so writing it back
  // reproduces the capture-time layout whatever the box model is. An element
  // with no layout box reports the percentage instead, which the px check
  // catches.
  function usedHeightPixels(element) {
    const height = window.getComputedStyle(element).height;
    if (!/px$/.test(height)) {
      return null;
    }
    const pixels = parseFloat(height);
    return isFinite(pixels) ? pixels : null;
  }

  // Whether a box's margin box is the viewport's height, to the px.
  function marginBoxFillsViewport(element, base) {
    const style = window.getComputedStyle(element);
    const height = element.getBoundingClientRect().height +
      (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
    return Math.abs(height - base) < 1;
  }

  // A bare percentage becomes px. Inside calc(), min(), max() or clamp(), each
  // percentage becomes the px it resolved to and the engine does the
  // arithmetic. Any other shape is left alone rather than guessed at.
  function resolvePercentage(computed, base) {
    const trimmed = computed.trim();
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)%$/.test(trimmed)) {
      return cssPixels(parseFloat(trimmed) / 100 * base);
    }
    if (!/^(?:calc|min|max|clamp)\(/i.test(trimmed)) {
      return null;
    }
    return trimmed.replace(/(\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%/gi, function (percentage) {
      return cssPixels(parseFloat(percentage) / 100 * base);
    });
  }

  // Inline and !important: the target is ONE element, and only an inline
  // !important outranks a percentage this pass never saw the source of (one in
  // a cross-origin sheet, or behind a more specific selector).
  function applyRootPercentageHeights(doc, bakes) {
    for (const bake of bakes) {
      const element = bake.target === "body" ? doc.body : doc.documentElement;
      if (element) {
        element.style.setProperty(bake.property, bake.value, "important");
      }
    }
  }

  // Child-element index path from documentElement; null for detached elements.
  function elementIndexPath(element) {
    const path = [];
    let node = element;
    while (node !== document.documentElement) {
      const parent = node.parentElement;
      if (!parent) {
        return null;
      }
      path.unshift(Array.prototype.indexOf.call(parent.children, node));
      node = parent;
    }
    return path;
  }

  // A recorded element is matched in the clone by its index path PLUS a
  // structural fingerprint (tag, id, class, child count): a sibling shift
  // between census and clone would otherwise resolve the path to the WRONG
  // element, and a misapplied !important pin is visible corruption where a
  // skip is merely a missed refinement.
  function elementFingerprint(element) {
    return {
      path: elementIndexPath(element),
      tag: element.tagName,
      id: element.id || "",
      className: element.getAttribute("class") || "",
      childCount: element.childElementCount
    };
  }

  function resolveFingerprint(doc, entry) {
    if (entry.path === null) {
      return null;
    }
    let node = doc.documentElement;
    for (const index of entry.path) {
      if (!node) {
        return null;
      }
      node = node.children[index];
    }
    if (!node || !node.style ||
      node.tagName !== entry.tag ||
      (node.id || "") !== entry.id ||
      (node.getAttribute("class") || "") !== entry.className ||
      node.childElementCount !== entry.childCount) {
      return null;
    }
    return node;
  }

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
