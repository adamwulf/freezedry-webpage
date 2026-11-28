// Freeze-Dry Webpage — viewport-height freeze (classic script, page context)
//
// A saved page is opened later in a window of any height, and everything
// that resolves against the viewport HEIGHT would then lay out differently
// than it did at capture: a 100vh hero, a (min-height) media query, a root
// height:100%, an absolute box sized against the initial containing block.
// The freeze keeps each of these at its capture-time value, so the archive
// renders as if its viewport height were always the capture height. The
// width stays live: vw is never rewritten, and the width-axis variables hold
// 1vw. Ported from the Allume browser extension; the CSS rewrite itself is
// src/lib/viewport-units.js (FDViewportUnits), which this file uses.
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
//
// A library file (see LIBRARY.md for the full contract). It defines one
// global, FDViewportFreeze, assigned on globalThis so it loads the same way as
// a classic script, under an indirect eval, and as a strict ES module, and it
// runs nothing when loaded. It reads only the document it is given and that
// document's window (doc.defaultView), never the window or location globals.
//
//   const freeze = FDViewportFreeze.create(doc, { viewportUnits })
//     reads the capture viewport from doc.defaultView now. viewportUnits
//     defaults to the FDViewportUnits global; without it, or with a zero or
//     non-finite viewport height, every step below is a no-op.
//   freeze.census()                       immediately before freeze-dry clones
//                                         doc (the freezeDry() call or
//                                         new FreezeDryer(doc, …))
//   freeze.beforeDry(cloneDoc, restoredCss)  root resource, before anything
//                                         adds, removes, or reorders elements
//                                         in the clone (form materialization,
//                                         resource.dry())
//   freeze.rewriteStylesheet(resource)    each stylesheet resource (no .doc),
//                                         after resource.dry()
//   freeze.afterDry(cloneDoc, head)       root resource, after dry() and after
//                                         any CSS restored into the clone;
//                                         head is optional (the head to put
//                                         the injected styles in)
//   freeze.dispose()                      when the capture ends
//
// restoredCss lists CSS text that will be written into the clone after
// beforeDry (the CSSOM snapshot); it only tells the freeze whether vb/vi
// units reach the archive. The steps depend on freeze-dry 1.0.0 internals —
// see LIBRARY.md before you replace the bundle.

globalThis.FDViewportFreeze = (function () {
  "use strict";

  // AXIS_ATTRIBUTE keys the injected rule that gives a ::before/::after its
  // own vb/vi axis; AXIS_LAYER names the cascade layer that rule rides in.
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
  // filter names never to the root.
  const TRANSFORM_WILL_CHANGE = new Set([
    "transform", "-webkit-transform", "translate", "rotate", "scale",
    "perspective", "-webkit-perspective", "transform-style",
    "offset-path", "offset-position"
  ]);
  const FILTER_WILL_CHANGE = new Set(["filter", "-webkit-filter", "backdrop-filter"]);
  const CONTAINING_WILL_CHANGE = new Set(["position", "contain"]);

  function create(doc, options) {
    options = options || {};
    const viewportUnits = options.viewportUnits !== undefined
      ? options.viewportUnits
      : (typeof FDViewportUnits === "object" ? FDViewportUnits : null);
    const view = doc.defaultView;
    // The capture-time viewport. The freeze bakes its height into the
    // archive; the width sizes the media probe only.
    const viewportWidth = view ? view.innerWidth : undefined;
    const viewportHeight = view ? view.innerHeight : undefined;
    const rootVertical = rootWritingModeIsVertical();
    // The :root custom properties every rewritten length resolves against.
    // Empty turns the whole freeze off (see viewportUnitVariablesCss).
    const viewportUnitVariables = viewportUnitVariablesCss();

    // Censuses of the live page, assigned right before freeze-dry clones it
    // so the element paths they record match the clone.
    let rootHeightBakes = [];
    let initialContainingBlockPins = [];
    let writingModeAxes = [];
    // Linked sheets are rewritten during the crawl, before the root document
    // dries (see rewriteStylesheetResource). linkedLogicalUnits says whether
    // boxes need their own vb/vi axis.
    let linkedUnitRewrites = 0;
    let linkedLogicalUnits = 0;
    // CSS the caller restores into the clone after beforeDry (see
    // carriesLogicalUnits), and the pseudo-element axis rules beforeDry
    // returns for afterDry.
    let restoredCss = [];
    let pseudoAxisRules = "";
    // The blank frame captureSizedView answers media through after a resize.
    let mediaProbe = null;
    // How the root document's CSS evaluates media at the capture viewport.
    const captureMedia = { matches: matchesAtCapture, importedSheet: freezeStylesheetUrl };

    return {
      enabled: Boolean(viewportUnitVariables),
      census: collectViewportCensuses,
      beforeDry: function (cloneDoc, restored) {
        restoredCss = Array.isArray(restored) ? restored : [];
        pseudoAxisRules = "";
        if (cloneDoc && viewportUnitVariables) {
          pseudoAxisRules = applyViewportCensuses(cloneDoc);
        }
      },
      rewriteStylesheet: function (resource) {
        try {
          rewriteStylesheetResource(resource);
        } catch (error) {
          warnFreezeStep("linked stylesheet rewrite", error);
        }
      },
      afterDry: function (cloneDoc, head) {
        if (!cloneDoc || !viewportUnitVariables) {
          return;
        }
        // The caller's head when it passes one (the capture passes the head it
        // put its meta tag in), else the clone's own, made only when a style
        // has to go in. cloneDoc.head is null when the root is not HTML (an
        // SVG file opened in a tab), so the head a caller made would be missed.
        const headFor = function () {
          if (!head) {
            head = cloneDoc.head || Array.from(cloneDoc.documentElement.children)
              .find(function (child) { return child.localName === "head"; });
          }
          if (!head) {
            head = cloneDoc.createElement("head");
            cloneDoc.documentElement.insertBefore(head, cloneDoc.documentElement.firstChild);
          }
          return head;
        };
        try {
          applyViewportUnitRewrites(cloneDoc, headFor, pseudoAxisRules);
        } catch (error) {
          warnFreezeStep("CSS rewrite", error);
        }
        try {
          applyRootPercentageHeights(cloneDoc, rootHeightBakes);
        } catch (error) {
          warnFreezeStep("root height bake", error);
        }
      },
      dispose: function () {
        if (mediaProbe) {
          mediaProbe.remove();
          mediaProbe = null;
        }
      }
    };

    // Empty for a missing lib or a degenerate viewport, which turns the freeze
    // off rather than write a poison variable: a zero height yields 0px and
    // every rewritten box collapses, and a non-finite one yields NaNpx, which
    // makes each var()-bearing declaration compute to its INITIAL value. The
    // var() fallback rescues neither, because it fires only where the variable
    // is absent.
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

    // vb and vi for a box of either axis: a vertical box's block axis is the
    // width, a horizontal box's inline axis is.
    function axisVariables(vertical) {
      const names = viewportUnits.VARIABLES;
      return [
        [names.vb, vertical ? "1vw" : viewportHeightUnit()],
        [names.vi, vertical ? viewportHeightUnit() : "1vw"]
      ];
    }

    function rootWritingModeIsVertical() {
      try {
        return isVerticalWritingMode(
          view.getComputedStyle(doc.documentElement).writingMode);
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
    function applyViewportCensuses(cloneDoc) {
      try {
        applyInitialContainingBlockPins(cloneDoc, initialContainingBlockPins);
      } catch (error) {
        warnFreezeStep("initial containing block pins", error);
      }
      try {
        return applyWritingModeAxes(cloneDoc, writingModeAxes);
      } catch (error) {
        warnFreezeStep("writing mode axes", error);
        return "";
      }
    }

    // freeze-dry turns a <link rel=stylesheet> into a link whose href is a
    // data:text/css URL built from resource.blob, which is built from
    // resource.string — so shadowing `string` with an own property IS the
    // rewrite: the data URL freeze-dry writes a moment later serializes
    // whatever is there. A freeze-dry upgrade must re-check this seam. Only a
    // stylesheet resource has a `string` and no `doc`. Media are not frozen
    // here: a sheet is crawled for framed documents too, whose media answer to
    // the frame's own viewport (see freezeLinkedStylesheetMedia).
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
    function applyViewportUnitRewrites(cloneDoc, headFor, axisRules) {
      const rewrites = linkedUnitRewrites + rewriteStyleElements(cloneDoc) +
        rewriteInlineStyles(cloneDoc);
      freezeLinkedStylesheetMedia(cloneDoc);
      freezeMediaAttributes(cloneDoc);
      if (rewrites > 0) {
        // A custom property resolves through the cascade, not source order, so
        // the variables work from anywhere in the document.
        const style = cloneDoc.createElement("style");
        style.textContent = viewportUnitVariables;
        headFor().appendChild(style);
      }
      if (axisRules) {
        // First in head, which is what makes its layer the first one.
        const style = cloneDoc.createElement("style");
        style.textContent = viewportUnits.rewrite(axisRules, null).css;
        const head = headFor();
        head.insertBefore(style, head.firstChild);
      }
    }

    // The type gate is freeze-dry's own rule for what counts as CSS: running a
    // CSS rewriter over a <style type="text/less"> would corrupt it.
    function rewriteStyleElements(cloneDoc) {
      let rewrites = 0;
      for (const element of cloneDoc.querySelectorAll("style")) {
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

    function rewriteInlineStyles(cloneDoc) {
      let rewrites = 0;
      for (const element of cloneDoc.querySelectorAll("[style]")) {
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
    // @imports, are frozen here: the root document is the one whose viewport
    // the capture measured.
    function freezeLinkedStylesheetMedia(cloneDoc) {
      for (const link of cloneDoc.querySelectorAll("link[href]")) {
        if (!isStylesheetElement(link)) {
          continue;
        }
        const frozen = freezeStylesheetUrl(link.getAttribute("href"));
        if (frozen !== null) {
          link.setAttribute("href", frozen);
        }
      }
    }

    // A media attribute is a media query list on its own, so it is frozen as
    // the prelude of an empty rule.
    function freezeMediaAttributes(cloneDoc) {
      for (const element of cloneDoc.querySelectorAll("style[media], link[media]")) {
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
        const sizedView = captureSizedView();
        if (!sizedView) {
          return null;
        }
        const list = sizedView.matchMedia(query);
        return list.media === "not all" ? null : list.matches;
      } catch (error) {
        return null;
      }
    }

    // The census measured the viewport before the crawl and media are read
    // after it, so a window resized in between answers through a blank frame
    // of the captured size instead. Made only then, after the clone exists,
    // and removed when the capture ends (dispose). null where neither has the
    // captured size.
    function captureSizedView() {
      if (view.innerWidth === viewportWidth && view.innerHeight === viewportHeight) {
        return view;
      }
      if (!mediaProbe) {
        mediaProbe = doc.createElement("iframe");
        mediaProbe.setAttribute("aria-hidden", "true");
        mediaProbe.setAttribute("tabindex", "-1");
        for (const [name, value] of [
          ["position", "fixed"], ["left", "-100000px"], ["top", "0px"],
          ["width", viewportWidth + "px"], ["height", viewportHeight + "px"],
          ["border", "0px"], ["visibility", "hidden"], ["pointer-events", "none"]
        ]) {
          mediaProbe.style.setProperty(name, value, "important");
        }
        (doc.body || doc.documentElement).appendChild(mediaProbe);
      }
      const probeView = mediaProbe.contentWindow;
      return probeView && probeView.innerWidth === viewportWidth &&
        probeView.innerHeight === viewportHeight
        ? probeView
        : null;
    }

    // A stylesheet data: URL with its media frozen, or null to keep the URL as
    // it was. Reached for the root's linked sheets and, through the rewriter,
    // for every sheet one of them or a <style> @imports.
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

    // vb and vi resolve in each box's own writing mode, so the :root variables
    // are right only for boxes on the root's axis. Recorded here: every element
    // whose axis differs from its parent's, and every ::before/::after whose
    // axis differs from its element's. Each also carries the custom properties
    // it holds with a vb/vi token: a custom property keeps the token until a
    // box uses it, but a var() in one is substituted where it is DECLARED, so
    // the rewritten form inherited across an axis change would carry the wrong
    // axis. A vertical box whose height is auto under a horizontal parent takes
    // its available inline space from the initial containing block, and so
    // does a vertical root: those record their used height as well.
    function collectWritingModeAxes() {
      const entries = [];
      const vertical = new Map();
      for (const element of doc.querySelectorAll("*")) {
        const style = view.getComputedStyle(element);
        const elementVertical = isVerticalWritingMode(style.writingMode);
        vertical.set(element, elementVertical);
        const flipped = vertical.has(element.parentElement)
          ? vertical.get(element.parentElement) !== elementVertical
          : elementVertical !== rootVertical;
        const pseudos = [];
        for (const pseudo of ["::before", "::after"]) {
          const pseudoStyle = view.getComputedStyle(element, pseudo);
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
          (flipped || element === doc.documentElement);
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

    // Applies the census to the clone. A recorded inline size is always pinned
    // as the box's height, whatever units the page uses. Each axis change gets
    // its own vb/vi variables and re-declares its vb/vi custom properties
    // inline, and each differing pseudo-element gets a rule keyed by
    // AXIS_ATTRIBUTE, which is returned for the injected style; those two only
    // where the archive uses vb or vi at all. A path that no longer resolves is
    // skipped, not guessed at.
    function applyWritingModeAxes(cloneDoc, entries) {
      const logical = carriesLogicalUnits(cloneDoc);
      const rules = [];
      let keyed = 0;
      for (const entry of entries) {
        const element = resolveFingerprint(cloneDoc, entry);
        if (!element) {
          continue;
        }
        if (entry.inlineSize !== null) {
          element.style.setProperty("height", entry.inlineSize, "important");
        }
        if (!logical) {
          continue;
        }
        // !important, the strongest an author declaration gets: the
        // re-declared value is the computed one, the page's cascade already
        // applied, and a page !important (an `inherit`, say) would otherwise
        // bring back the value substituted on the other axis.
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
      // the FIRST cascade layer wins whatever the specificity, so the rules go
      // in a layer injected ahead of every page stylesheet.
      return rules.length ? "@layer " + AXIS_LAYER + "{" + rules.join("") + "}" : "";
    }

    // Whether any vb/vi reaches the archive: linked sheets were rewritten
    // during the crawl; the clone's own CSS, and the CSS the caller will
    // restore into it (restoredCss), are still as authored.
    function carriesLogicalUnits(cloneDoc) {
      const pattern = /\d[dsl]?v[bi]/i;
      return linkedLogicalUnits > 0 ||
        restoredCss.some(function (css) {
          return Boolean(css) && pattern.test(css);
        }) ||
        Array.from(cloneDoc.querySelectorAll("style")).some(function (style) {
          return pattern.test(style.textContent);
        }) ||
        Array.from(cloneDoc.querySelectorAll("[style]")).some(function (element) {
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
      const base = percentageHeightBase(doc.documentElement, doc.body,
        doc.compatMode === "BackCompat");
      if (!base) {
        return pins;
      }
      for (const element of doc.querySelectorAll("*")) {
        if (element === doc.documentElement ||
          typeof element.computedStyleMap !== "function") {
          continue;
        }
        const style = view.getComputedStyle(element);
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

    // Whether the used bottom inset describes where the box really ends.
    // offsetTop is relative to the initial containing block for a box whose
    // offsetParent is body (CSSOM View) and ignores transforms. They disagree
    // for an inset that anchor() resolves, which computes to a px measured
    // against the document rather than the ICB; pinning that px would move the
    // box at any size, so it is left as authored. An element with no offsetTop
    // (an <svg> or MathML root), and body, whose offsetTop is always 0, cannot
    // be checked and are trusted.
    function bottomInsetMatchesLayout(element, style, base) {
      if (!/px$/.test(style.bottom)) {
        return false;
      }
      if (typeof element.offsetTop !== "number" || element === doc.body) {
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

    // The ancestor an absolute element resolves its insets against: the
    // practical subset of "establishes an absolute containing block" —
    // positioned ancestors plus the transform family. null means the initial
    // containing block. A miss here is wrong even at the capture size, because
    // the ICB pins write a bottom calc() and percentages measured against the
    // ICB. Each trigger below was measured in Chromium. The individual
    // transform properties (translate, rotate, scale), preserve-3d and
    // offset-path each contain abspos boxes while computed `transform` still
    // reads "none". The transform family does not apply to a plain inline box,
    // and a filter never makes the ROOT a containing block. container-type
    // does NOT contain (measured), so it is not on the list. will-change is a
    // comma-separated list of property names, matched whole (transform-origin
    // does not contain).
    function absoluteContainingBlock(element) {
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = view.getComputedStyle(ancestor);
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
        const filters = ancestor !== doc.documentElement && (
          (style.filter && style.filter !== "none") ||
          (style.backdropFilter && style.backdropFilter !== "none") ||
          willChangeIn(FILTER_WILL_CHANGE));
        // content-visibility auto/hidden contains abspos descendants even
        // though computed `contain` still reads "none".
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
    // (-webkit-fill-available, stretch) fills the same box. Typed OM reports
    // the COMPUTED value — "100%" as authored, where getComputedStyle gives a
    // used px indistinguishable from an authored one — and reads through the
    // whole cascade, so a percentage in a cross-origin sheet is covered too.
    //
    // The root only, in standards mode: once html is a fixed px, a
    // body{height:100%} under it is deterministic for free, and under an auto
    // root a body percentage does not apply at all. In quirks mode (freeze-dry
    // keeps the doctype) a body percentage resolves against the viewport
    // directly, so body is baked as well. A body fill keyword under an auto
    // root is engine-dependent (Chromium fills the viewport, WebKit does not),
    // so it is baked only where it shaped the capture: the body's margin box is
    // exactly the viewport tall.
    function collectRootPercentageHeights() {
      const bakes = [];
      const root = doc.documentElement;
      if (!root || typeof root.computedStyleMap !== "function") {
        return bakes;
      }
      const quirks = doc.compatMode === "BackCompat";
      const body = doc.body;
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
        // keyword sized; a min-height or max-height percentage has no used
        // value CSSOM exposes, so it is resolved against the base instead.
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
      const height = view.getComputedStyle(element).height;
      if (!/px$/.test(height)) {
        return null;
      }
      const pixels = parseFloat(height);
      return isFinite(pixels) ? pixels : null;
    }

    // Whether a box's margin box is the viewport's height, to the px.
    function marginBoxFillsViewport(element, base) {
      const style = view.getComputedStyle(element);
      const height = element.getBoundingClientRect().height +
        (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
      return Math.abs(height - base) < 1;
    }

    // Child-element index path from documentElement; null for detached
    // elements.
    function elementIndexPath(element) {
      const path = [];
      let node = element;
      while (node !== doc.documentElement) {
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
  }

  // --- stateless helpers ----------------------------------------------------

  function warnFreezeStep(step, error) {
    console.warn("[FreezeDry] viewport-height freeze: " + step + " failed", error);
  }

  function cssPixels(value) {
    return String(Math.round(value * 100) / 100) + "px";
  }

  function declarationList(declarations) {
    return declarations.map(function ([name, value]) {
      return name + ":" + value;
    }).join(";");
  }

  function isVerticalWritingMode(writingMode) {
    return /^(?:vertical|sideways|tb)/i.test(String(writingMode || ""));
  }

  // The used height of a box whose computed height is auto, or null.
  function autoUsedHeight(element, style) {
    if (typeof element.computedStyleMap !== "function" ||
      String(element.computedStyleMap().get("height")) !== "auto") {
      return null;
    }
    return /px$/.test(style.height) ? style.height : null;
  }

  // A bottom inset that keeps a box's bottom edge `edge` px below the top of
  // the initial containing block, whatever the window height: the inset's
  // percentage resolves against that same height.
  function bottomEdgeInset(edge) {
    return edge >= 0
      ? "calc(100% - " + cssPixels(edge) + ")"
      : "calc(100% + " + cssPixels(-edge) + ")";
  }

  // Inline and !important, which outranks even an !important stylesheet rule.
  // Margins and transforms are left as authored: they resolve inside the
  // frozen frame.
  function applyInitialContainingBlockPins(cloneDoc, pins) {
    for (const pin of pins) {
      const element = resolveFingerprint(cloneDoc, pin);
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
  function applyRootPercentageHeights(cloneDoc, bakes) {
    for (const bake of bakes) {
      const element = bake.target === "body" ? cloneDoc.body : cloneDoc.documentElement;
      if (element) {
        element.style.setProperty(bake.property, bake.value, "important");
      }
    }
  }

  function resolveFingerprint(cloneDoc, entry) {
    if (entry.path === null) {
      return null;
    }
    let node = cloneDoc.documentElement;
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

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  return { create: create };
}());
