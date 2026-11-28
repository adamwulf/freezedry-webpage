// Freeze-Dry Webpage — freeze-dry capture core (classic script, page context)
//
// The capture half of "Freeze-dry this page" without the extension parts:
// it serializes the LIVE DOM into one self-contained static .html string with
// freeze-dry 1.0.0, which the CALLER supplies, so CSS, images, and fonts are
// inlined as data: URIs and scripts are stripped. The extension's adapter
// (src/content/capture-page.js) adds the worker fetch, its WebP pass, and the
// download; Allume's extension adds its own. LIBRARY.md is the full contract.
//
// Because scripts are stripped, the saved DOM must already carry the page's
// current visual state:
// - CSSOM. freeze-dry serializes each <style> by its text, so rules that a
//   runtime engine (Emotion, styled-components, adopted stylesheets) injects
//   straight into the CSSOM — leaving the <style> element empty — would be
//   lost, and components styled that way (e.g. an open sidebar/tray)
//   collapse. The live CSSOM is snapshotted and re-materialized onto the
//   clone; see snapshotCssom / materializeCssom.
// - Form values. Edits live in properties rather than HTML defaults. They are
//   snapshotted before cloning, and serializable defaults are written only
//   into the archived DOM; see snapshotFormValues / materializeFormValues.
//   A password input, and a field whose autocomplete marks a password, a
//   one-time code, or a card's number, code, or expiry, is never saved
//   (isSensitiveFormControl): an archive is a file that gets shared (Allume
//   shows it to a whole workspace), and nobody expects a saved page to carry
//   what they typed into those fields. An unmarked field is saved as usual.
// - Viewport height. The saved page is opened later in a window of any
//   height, so everything that resolves against the viewport HEIGHT is frozen
//   at its capture-time value by src/lib/viewport-freeze.js (FDViewportFreeze,
//   on top of src/lib/viewport-units.js), when those are loaded or passed in.
//
// A library file. It defines one global, FDCapture, assigned on globalThis so
// it loads the same way as a classic script, under an indirect eval, and as a
// strict ES module, and it runs nothing when loaded. It makes no chrome.*
// call, no download, and no network request of its own (every sub-resource
// goes through the caller's fetchResource), and it reads only the document it
// is given and that document's window, never the window or location globals.
//
//   FDCapture.freezeDryPage(doc, options) -> Promise<{ html, capturedAt, metadata }>
//
// The step functions it is built from are exported too, for a caller that
// runs freeze-dry itself (see LIBRARY.md for where each one goes):
//   FDCapture.snapshotCssom(doc) / FDCapture.materializeCssom(cloneDoc, snapshot)
//   FDCapture.snapshotFormValues(doc) / FDCapture.materializeFormValues(resource, snapshots)
//   FDCapture.isSensitiveFormControl(control) -> boolean

globalThis.FDCapture = (function () {
  "use strict";

  const FREEZE_DRY_VERSION = "freeze-dry@1.0.0";
  const CAPTURE_META_NAME = "freezedry-webpage-capture";
  const FREEZE_DRY_TIMEOUT_MS = 30000; // freeze-dry's own crawl budget
  const HARD_DEADLINE_MS = 90000; // backstop: one dead sub-resource must not hang forever
  // The longest delay setTimeout honors; a larger one (or Infinity) fires at once.
  const MAX_TIMER_MS = 2147483647;
  // Preload/prefetch/etc. hints describe a live network the archive can't use.
  const NON_ARCHIVAL_RELATIONS = new Set([
    "dns-prefetch", "manifest", "modulepreload",
    "preconnect", "prefetch", "preload", "prerender"
  ]);
  // autocomplete tokens that mark a field whose value the archive never holds:
  // a password, a one-time code, or a payment card's number, code, or expiry.
  const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
    "current-password", "new-password", "one-time-code",
    "cc-number", "cc-csc", "cc-exp", "cc-exp-month", "cc-exp-year"
  ]);
  // Input types whose value attribute already holds .value (the browser
  // reflects it) or that hold no typed text, so the capture writes no value.
  const VALUE_REFLECTING_INPUT_TYPES = new Set([
    "submit", "reset", "button", "image", "hidden", "checkbox", "radio"
  ]);
  // The frames freeze-dry serializes into srcdoc from their parent's dry()
  // (its updateSrcdocValues), most without a dryResource call of their own.
  const INLINE_FRAME_SELECTOR = "iframe[srcdoc], iframe:not([src])";

  // options (LIBRARY.md has the details):
  //   freezeDry (required)      freeze-dry 1.0.0: its module, its FreezeDryer
  //                             class, or its freezeDry function
  //   fetchResource (required)  (url, { signal }) -> Promise<Blob | { blob, url }
  //                             | Response | null>; null or a rejection fails
  //                             that one sub-resource, never the capture
  //   url, now, timeoutMs, deadlineMs, resourceTimeoutMs, metaName,
  //   viewportUnits, viewportFreeze, prepareClone(clone),
  //   processSubresource(link, recurse, next), dryResource(resource, isRoot)
  async function freezeDryPage(doc, options) {
    options = options || {};
    const engine = resolveFreezeDry(options.freezeDry);
    if (!engine) {
      throw new Error("The freeze-dry function could not be loaded.");
    }
    if (!engine.FreezeDryer &&
      (typeof options.prepareClone === "function" ||
        typeof options.processSubresource === "function")) {
      throw new Error(
        "prepareClone and processSubresource need freeze-dry's FreezeDryer class."
      );
    }
    if (typeof options.fetchResource !== "function") {
      throw new Error("freezeDryPage needs a fetchResource function.");
    }

    // The viewport-height freeze reads the capture-time viewport now. Without
    // either library the capture simply skips it.
    const viewportUnits = options.viewportUnits !== undefined
      ? options.viewportUnits
      : (typeof FDViewportUnits === "object" ? FDViewportUnits : null);
    const freezeLibrary = options.viewportFreeze !== undefined
      ? options.viewportFreeze
      : (typeof FDViewportFreeze === "object" ? FDViewportFreeze : null);
    const viewportFreeze = freezeLibrary && viewportUnits
      ? freezeLibrary.create(doc, { viewportUnits: viewportUnits })
      : null;

    // A small, self-describing meta tag stamped into the saved file.
    const view = doc.defaultView;
    const capturedAt = options.now ? new Date(options.now) : new Date();
    const metadata = {
      v: 1,
      url: options.url ? String(options.url) : doc.URL,
      title: doc.title,
      capture_ts: capturedAt.toISOString(),
      viewport_width: view ? view.innerWidth : undefined,
      viewport_height: view ? view.innerHeight : undefined,
      freeze_dry_version: FREEZE_DRY_VERSION
    };
    const metaName = options.metaName === undefined ? CAPTURE_META_NAME : options.metaName;
    // freeze-dry itself reads Infinity as "no crawl budget" (it sets no timer
    // then), so that one value passes through; the rest follow timerDelay.
    const timeoutMs = Number(options.timeoutMs) === Infinity
      ? Infinity
      : timerDelay(options.timeoutMs, FREEZE_DRY_TIMEOUT_MS);
    const deadlineMs = timerDelay(options.deadlineMs, HARD_DEADLINE_MS);
    const resourceTimeoutMs = timerDelay(options.resourceTimeoutMs, 0);

    // Aborting this stops freeze-dry's crawl if the hard deadline fires;
    // freeze-dry threads the signal into fetchResource so no new sub-resource
    // fetches start.
    const captureController = new AbortController();
    // Snapshots of the live page, taken just before freeze-dry clones it.
    let cssomSnapshot = null;
    let formSnapshots = null;

    // Runs for every resource freeze-dry processes, on the CLONE
    // (resource.doc), never the live page. For the root document it stamps the
    // meta tag, restores the CSSOM, and freezes the viewport height; for every
    // document it drops non-archival resource hints. The caller's own
    // dryResource runs last, and freeze-dry awaits what it returns.
    function dryResource(resource, isRootDocument) {
      // The census-driven freeze passes match recorded element paths and child
      // counts, so they run first: before materializeFormValues adds
      // placeholder options and before dry() removes nodes. The CSS the CSSOM
      // snapshot will restore tells the freeze whether vb/vi units reach the
      // archive.
      if (isRootDocument && resource.doc && viewportFreeze) {
        viewportFreeze.beforeDry(resource.doc, cssomSnapshot
          ? cssomSnapshot.styleTexts.concat(cssomSnapshot.adopted)
          : []);
      }
      // Do this before dry() removes nodes and changes the positional mapping.
      materializeFormValues(resource, formSnapshots);
      resource.dry();

      if (!resource.doc) {
        // A linked or @imported stylesheet. Its CSS never reaches the clone's
        // DOM — freeze-dry serializes it into a data: URL from this object —
        // so this is the only place its units can be rewritten.
        if (viewportFreeze) {
          viewportFreeze.rewriteStylesheet(resource);
        }
        return callerDryResource(resource, isRootDocument);
      }

      if (isRootDocument) {
        let head = resource.doc.head;
        if (!head) {
          head = resource.doc.createElement("head");
          resource.doc.documentElement.insertBefore(
            head, resource.doc.documentElement.firstChild
          );
        }
        if (metaName) {
          const meta = resource.doc.createElement("meta");
          meta.setAttribute("name", metaName);
          // Built with DOM APIs so the JSON content is quote-escaped on serialize.
          meta.setAttribute("content", JSON.stringify(metadata));
          head.appendChild(meta);
        }

        // Re-inject the runtime-only CSS captured from the live CSSOM (Emotion,
        // styled-components, adopted stylesheets) that would otherwise be
        // lost. Root document only: the snapshot describes the top document,
        // so applying it to a nested frame's <style> elements would be wrong.
        materializeCssom(resource.doc, cssomSnapshot);

        // After dry(), which re-serializes <style> bodies and would drop an
        // earlier edit, and after materializeCssom, so the CSS it restores is
        // rewritten too. Root document only: a framed document has its own
        // viewport, so its CSS keeps resolving against the frame box.
        if (viewportFreeze) {
          viewportFreeze.afterDry(resource.doc, head);
        }
      }

      removeNonArchivalHints(resource.doc);
      return callerDryResource(resource, isRootDocument);
    }

    function callerDryResource(resource, isRootDocument) {
      return typeof options.dryResource === "function"
        ? options.dryResource(resource, isRootDocument)
        : undefined;
    }

    try {
      // Snapshot the CSSOM before freeze-dry clones the live document. Runtime
      // styling engines (Emotion, styled-components) and constructable/adopted
      // stylesheets inject their rules straight into a sheet via insertRule, so
      // the owning <style> element serializes EMPTY — its rules live only in
      // sheet.cssRules, which freeze-dry never reads. Taken here, before the
      // clone, so element order still matches what freeze-dry will clone.
      cssomSnapshot = snapshotCssom(doc);
      formSnapshots = snapshotFormValues(doc);
      // MUST stay immediately before freeze-dry clones the document, which it
      // does synchronously in the FreezeDryer constructor (and so in the
      // freezeDry() call): nothing can mutate the DOM in between, so a path
      // recorded now resolves to the same node in the clone.
      if (viewportFreeze) {
        viewportFreeze.census();
      }

      const freezeDryOptions = {
        now: capturedAt,
        dryResource: dryResource,
        fetchResource: wrapFetchResource(options.fetchResource, resourceTimeoutMs),
        signal: captureController.signal,
        timeout: timeoutMs
      };
      if (options.url) {
        freezeDryOptions.docUrl = String(options.url);
      }

      let run;
      if (engine.FreezeDryer) {
        // freezeDry(doc, options) is exactly this: construct (which clones),
        // run, and read result.string. Doing it here lets a caller reach the
        // clone before the crawl and wrap the per-link step.
        let freezeDryer = null;
        if (typeof options.processSubresource === "function") {
          const hook = options.processSubresource;
          freezeDryOptions.processSubresource = function (link, recurse) {
            return hook(link, recurse, function (nextLink, nextRecurse) {
              return freezeDryer.processSubresource(nextLink, nextRecurse);
            });
          };
        }
        freezeDryer = new engine.FreezeDryer(doc, freezeDryOptions);
        if (typeof options.prepareClone === "function") {
          options.prepareClone(freezeDryer.result);
        }
        run = freezeDryer.run().then(function (dryer) {
          return dryer.result.string;
        });
      } else {
        run = engine.freezeDry(doc, freezeDryOptions);
      }

      const html = await withHardDeadline(run, deadlineMs, function () {
        captureController.abort();
      });
      return {
        html: html,
        capturedAt: capturedAt.toISOString(),
        metadata: metadata
      };
    } finally {
      if (viewportFreeze) {
        viewportFreeze.dispose();
      }
    }
  }

  // --- inputs ---------------------------------------------------------------

  // The freeze-dry engine from what the caller passed: { FreezeDryer, freezeDry },
  // either of which may be null, or null when neither is there. The class is
  // preferred, since freezeDry() is only a wrapper around it. A module may
  // carry either one at its top level or under `default` (an esbuild bundle of
  // the CommonJS build puts the whole exports object there).
  function resolveFreezeDry(input) {
    if (!input) {
      return null;
    }
    if (isFreezeDryerClass(input)) {
      return { FreezeDryer: input, freezeDry: null };
    }
    if (typeof input === "function") {
      return { FreezeDryer: null, freezeDry: input };
    }
    const nested = input.default || null;
    const FreezeDryer = [input.FreezeDryer, nested && nested.FreezeDryer]
      .find(isFreezeDryerClass) || null;
    const freezeDry =
      input.freezeDry ||
      (nested && nested.freezeDry) ||
      (nested && nested.default) ||
      nested;
    if (!FreezeDryer && typeof freezeDry !== "function") {
      return null;
    }
    return {
      FreezeDryer: FreezeDryer,
      freezeDry: typeof freezeDry === "function" ? freezeDry : null
    };
  }

  function isFreezeDryerClass(value) {
    return typeof value === "function" && Boolean(value.prototype) &&
      typeof value.prototype.run === "function";
  }

  // A caller's timeout in ms, or the fallback for anything setTimeout cannot
  // honor: not a positive number, or past MAX_TIMER_MS (Infinity included),
  // which setTimeout would fire at once.
  function timerDelay(value, fallback) {
    const delay = Number(value);
    return delay > 0 && delay <= MAX_TIMER_MS ? delay : fallback;
  }

  // freeze-dry's fetchResource contract, from the caller's: a Blob becomes
  // { blob, url }, a { blob, url } or a Response passes through, and null
  // becomes a rejection, which makes freeze-dry skip that one sub-resource
  // (its processSubresource catches the error) and leave its URL as it was.
  // resourceTimeoutMs, when set, bounds each fetch the same way.
  function wrapFetchResource(fetchResource, timeoutMs) {
    return async function (url, init) {
      let pending = Promise.resolve(fetchResource(url, init));
      if (timeoutMs > 0) {
        pending = rejectAfter(pending, timeoutMs,
          "Fetching " + url + " timed out after " + timeoutMs + " ms.");
      }
      const result = await pending;
      if (result === null || result === undefined) {
        throw new Error("Could not fetch " + url);
      }
      if (typeof result.arrayBuffer === "function" && typeof result.blob !== "function") {
        return { blob: result, url: url };
      }
      return result;
    };
  }

  // --- helpers -------------------------------------------------------------

  // Reject if the capture has not settled by deadlineMs, so a single dead
  // sub-resource cannot keep the whole crawl open indefinitely (gotcha:
  // freeze-dry awaits every in-flight sub-resource promise). onTimeout aborts
  // the crawl.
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

  function rejectAfter(promise, timeoutMs, message) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        reject(new Error(message));
      }, timeoutMs);
      promise.then(
        function (value) { clearTimeout(timer); resolve(value); },
        function (error) { clearTimeout(timer); reject(error); }
      );
    });
  }

  function removeNonArchivalHints(cloneDoc) {
    for (const link of cloneDoc.querySelectorAll("link[rel]")) {
      const relations = link.rel.toLowerCase().split(/\s+/);
      if (relations.some(function (relation) {
        return NON_ARCHIVAL_RELATIONS.has(relation);
      })) {
        link.remove();
      }
    }
  }

  // --- Form value materialization ----------------------------------------

  function formControls(doc) {
    return Array.from(doc.querySelectorAll("input, textarea, select"))
      .filter(function (element) {
        return element.namespaceURI === "http://www.w3.org/1999/xhtml";
      });
  }

  // True for a field the archive must not hold a value for: an input of type
  // password, or a text-holding input or a textarea whose autocomplete tokens
  // name a password, a one-time code, or a card's number, code, or expiry.
  // The value-reflecting types (hidden, checkbox, …) are never sensitive:
  // their value is page markup, not typed text. A card field without those
  // autocomplete tokens is not detected.
  function isSensitiveFormControl(control) {
    const tag = control.localName;
    if (tag === "input") {
      // Lowercased for DOMs (linkedom) that return the raw attribute.
      const type = String(control.type || "").toLowerCase();
      if (type === "password") {
        return true;
      }
      if (type === "file" || VALUE_REFLECTING_INPUT_TYPES.has(type)) {
        return false;
      }
    } else if (tag !== "textarea") {
      return false;
    }
    return String(control.getAttribute("autocomplete") || "")
      .toLowerCase()
      .split(/[\t\n\f\r ]+/)
      .some(function (token) { return SENSITIVE_AUTOCOMPLETE_TOKENS.has(token); });
  }

  // A sensitive control in the clone: no value attribute, no textarea text.
  // A textarea loses the attribute too: a renderer that binds value as an
  // attribute writes the typed text there.
  function clearSensitiveValue(element) {
    element.removeAttribute("value");
    if (element.localName === "textarea") {
      element.textContent = "";
    }
  }

  // Take primitive copies synchronously before freeze-dry clones. Reading the
  // live controls in dryResource would mix capture-time DOM with edits made
  // while subresources were downloading. Include controls outside <form> too.
  // Key by document identity, not URL: two frames may share a URL but differ.
  // Returns the WeakMap (document → control states) materializeFormValues
  // reads; readable same-origin frames are included. A sensitive control keeps
  // its slot, so the positional pairing holds, but its value is never read.
  function snapshotFormValues(doc, snapshots) {
    snapshots = snapshots || new WeakMap();
    if (snapshots.has(doc)) {
      return snapshots;
    }
    snapshots.set(doc, formControls(doc).map(function (element) {
      if (isSensitiveFormControl(element)) {
        return { tag: element.localName, type: element.type, skipped: true };
      }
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
          snapshotFormValues(frame.contentDocument, snapshots);
        }
      } catch (error) {
        // Cross-origin frames have no readable live state in this context.
      }
    }
    return snapshots;
  }

  // Writes the snapshot into one resource's clone (resource.doc), matched to
  // its live document through resource.originalDoc. Positional: run it before
  // anything adds or removes form controls in the clone (resource.dry()).
  // Every sensitive control is cleared, also when the snapshot does not pair
  // or this document was fetched rather than cloned: the markup itself can
  // hold the typed value (React, for one, copies a controlled input's value
  // into its value attribute).
  function materializeFormValues(resource, snapshots) {
    if (!resource.doc) {
      return;
    }
    const snapshot = snapshots ? snapshots.get(resource.originalDoc) : undefined;
    const controls = formControls(resource.doc);
    const paired = snapshot !== undefined && controls.length === snapshot.length;
    controls.forEach(function (element, index) {
      const state = paired ? snapshot[index] : null;
      const matches = state !== null &&
        element.localName === state.tag && element.type === state.type;
      if ((matches && state.skipped) || isSensitiveFormControl(element)) {
        clearSensitiveValue(element);
        return;
      }
      if (!matches) {
        return;
      }
      if (state.tag === "input") {
        if (state.type === "file") {
          // Browsers cannot restore a file picker from HTML, nor should the
          // archive imply that it contains the user's local file contents.
          element.removeAttribute("value");
        } else if (!VALUE_REFLECTING_INPUT_TYPES.has(state.type)) {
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
    clearInlineFrames(resource);
  }

  // The parent's dry() serializes the copy of each inline frame (srcdoc, or
  // no src) straight into its srcdoc attribute, and most of those frames
  // never reach dryResource. So clear that copy's sensitive controls now. A
  // cloned resource caches each frame's copy, so dry() serializes this same
  // one. Direct children only, per pass: a copy that never dries never
  // serializes its own inline frames (they keep their literal srcdoc), and a
  // copy that does dry gets its own pass. Only sensitive controls change; the
  // frame's other controls keep the values their markup has, as before.
  function clearInlineFrames(resource) {
    if (typeof resource.getContentDocOfFrame !== "function") {
      return;
    }
    for (const frame of resource.doc.querySelectorAll(INLINE_FRAME_SELECTOR)) {
      const inline = resource.getContentDocOfFrame(frame);
      if (inline && inline.doc) {
        formControls(inline.doc).filter(isSensitiveFormControl).forEach(clearSensitiveValue);
      }
    }
  }

  // --- CSSOM materialization ----------------------------------------------

  // Serialize a live CSSStyleSheet back to CSS text from its cssRules — the
  // authoritative record of what the browser applies, reflecting the original
  // text PLUS any runtime insertRule/deleteRule/mutation. Returns null for a
  // cross-origin sheet (reading cssRules throws SecurityError), an empty sheet,
  // or a DISABLED sheet — its rules are not applied on the live page, so
  // re-emitting them active would add styling the user does not see. In each
  // case freeze-dry's default handling is left untouched.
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

  // Read the live document's CSSOM once, before freeze-dry clones it.
  // styleTexts is aligned by index with doc.querySelectorAll("style") so the
  // clone's <style> elements (same order) can be matched positionally. adopted
  // holds the serialized constructable stylesheets, which have no backing
  // element at all.
  // Limitation (c): only the top document's adoptedStyleSheets are read. A
  // shadow root's adopted sheets are skipped because freeze-dry does not
  // capture shadow DOM at all, so there is no cloned shadow tree to attach them
  // to.
  function snapshotCssom(doc) {
    const styleTexts = [];
    for (const styleEl of doc.querySelectorAll("style")) {
      styleTexts.push(styleEl.sheet ? serializeSheetToCss(styleEl.sheet) : null);
    }
    const adopted = [];
    for (const sheet of doc.adoptedStyleSheets || []) {
      const css = serializeSheetToCss(sheet);
      if (css) {
        adopted.push(css);
      }
    }
    return { styleTexts: styleTexts, adopted: adopted };
  }

  // Write the snapshotted CSSOM text into the CLONE. Only a <style> whose clone
  // serialized EMPTY is filled: a non-empty one was already captured — and had
  // its url()s rewritten to data: URIs — by freeze-dry's crawl, so overwriting
  // it would REGRESS a page that works today. That "fill only the empty ones"
  // seam is exactly the set of sheets freeze-dry loses (rules injected via the
  // CSSOM, not present in the element's text). Positional match by index; if
  // the live DOM mutated between snapshot and clone the counts diverge, and it
  // skips rather than risk mis-pairing.
  // Limitation (a): url()/@font-face assets referenced only by these
  //   materialized rules are not re-crawled (this runs after freeze-dry's
  //   crawl), so such sub-resources stay as URLs; layout and color rules inline
  //   fine.
  // Limitation (b): the mixed case — a <style> with authored text that ALSO had
  //   rules added later via insertRule — keeps only the authored text. Its clone
  //   serialized non-empty, so fill-only-empty skips it; recovering just the
  //   extra rules would risk clobbering the url()s freeze-dry already inlined
  //   there.
  function materializeCssom(cloneDoc, snapshot) {
    if (!snapshot) {
      return;
    }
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
    // apply after the document's author sheets; appending at the end of <head>
    // is an approximation of that cascade position — faithful unless an author
    // <style> in <body> was meant to sit between the two, which is uncommon.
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

  return {
    freezeDryPage: freezeDryPage,
    snapshotCssom: snapshotCssom,
    materializeCssom: materializeCssom,
    snapshotFormValues: function (doc) {
      return snapshotFormValues(doc, null);
    },
    materializeFormValues: materializeFormValues,
    isSensitiveFormControl: isSensitiveFormControl
  };
}());
