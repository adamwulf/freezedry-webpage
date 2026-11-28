// Freeze-Dry Webpage — Markdown core (page DOM in, Markdown body out)
//
// The extraction and conversion half of "Export as Markdown", kept apart from
// the extension so other tools can load this file unmodified (websnap pins
// this repository and injects it by path; keep the path stable). It defines one
// global, FDMarkdown, and runs nothing when loaded:
//
//   FDMarkdown.pageToMarkdown(doc, { prepareContainer })
//     -> Promise<{ body, title, byline, mode, articleTextLength }>
//
// - doc: the Document to read (defaults to the global `document`). It is only
//   read, never changed: Readability and the cleanup passes run on clones.
//   It must be a rendered page in a window (the live `document`), not a
//   DOMParser, fetched, or jsdom document: the full-page path drops every
//   element without client rects, so a document with no layout gives an
//   almost empty page-mode body. Only Readability's article path works
//   without layout.
// - prepareContainer(container): optional, may return a Promise. Runs after the
//   DOM to convert is built and its URLs are absolute, just before Turndown.
//   container is a detached copy (a clone of <body>, or Readability's content
//   parsed into a fresh document) that the hook may change in place; its
//   return value is ignored. The extension uses it to swap <img src> for
//   inline-image tokens; without it, every img src stays an absolute URL.
// - Errors reject the Promise (missing libraries, or a hook that throws). The
//   core does not wrap them in the extension's { ok: false, error } shape.
// - body: the Turndown output, with no header. Each caller writes its own (the
//   extension a "# Title" + Source/Author/Captured list, websnap YAML).
// - title: Readability's title, then doc.title, then "". There is no hostname
//   fallback here (a file:// page has no hostname); the caller picks one.
// - byline: Readability's byline in article mode, else "".
// - mode: "article" or "page". articleTextLength: the trimmed length of
//   Readability's text, 0 when it did not run or failed.
//
// The Readability, TurndownService, and turndownPluginGfm globals must exist
// when pageToMarkdown is called: load extension/src/vendor/readability.js,
// turndown.js, and turndown-plugin-gfm.js first. This file must stay free of
// chrome.*, fetch, Blob, and download code — it has to run unchanged in the
// extension's isolated world and in websnap's page.evaluate (including pages
// with their own JavaScript disabled). Fetching images, the header, the
// filename, and the download belong to the caller (export-markdown.js here).
//
// A page that looks like a prose article (isProbablyReaderable) is extracted
// with Readability and converted to GitHub-flavored Markdown with Turndown.
// Readability never sees the site-wide header and footer (the banner and
// contentinfo landmarks): its own guards are class-name based, and a footer
// paragraph that slips past them can outscore real but link-heavy content.
// Everything else — a dashboard, a list, an app screen — takes the full-page
// path instead: the whole body is converted, but FIRST every element the
// browser does not actually render is dropped (display:none from ANY
// stylesheet, not just [hidden]), along with scripts/styles, navigation
// landmarks, and interactive chrome (buttons, menus, form controls). Exporting
// only what the reader can see keeps pop-up menus, off-screen panels, and
// hidden forms out of the Markdown, and the export never comes back empty.
//
// The global is assigned explicitly on globalThis, not declared with a
// top-level var/const/function: websnap loads this file with an indirect
// eval, where a top-level const or let would not become a global.

(function () {
  "use strict";

  const MIN_ARTICLE_CHARS = 500; // below this, Readability's pick counts as "blank"

  // Readerable classifier regexes (see isProbablyReaderable below).
  const READERABLE_UNLIKELY =
    /-ad-|ai2html|banner|breadcrumbs|combx|comment|community|cover-wrap|disqus|extra|footer|gdpr|header|legends|menu|related|remark|replies|rss|shoutbox|sidebar|skyscraper|social|sponsor|supplemental|ad-break|agegate|pagination|pager|popup|yom-remote/i;
  const READERABLE_MAYBE = /and|article|body|column|content|main|shadow/i;

  async function pageToMarkdown(doc, options) {
    doc = doc || globalThis.document;
    const prepareContainer = options && options.prepareContainer;
    if (
      typeof Readability !== "function" ||
      typeof TurndownService !== "function" ||
      typeof turndownPluginGfm !== "object"
    ) {
      throw new Error(
        "The Markdown libraries (Readability, Turndown, turndown-plugin-gfm) are not loaded."
      );
    }

    // --- 1. Try Readability, but only when the page looks like an article ---
    // isProbablyReaderable keeps Readability away from list/dashboard/app pages
    // it would otherwise mangle (dropping most rows and leaving bare bullets);
    // those take the full-page path below. Readability mutates its input, so it
    // still runs on a clone, and the clone loses the page's site header and
    // footer first (see stripPageLandmarks).
    let article = null;
    if (isProbablyReaderable(doc)) {
      try {
        const readerDocument = cloneDocumentWithLiveImages(doc);
        stripPageLandmarks(readerDocument);
        article = new Readability(readerDocument).parse();
      } catch (error) {
        article = null; // an unparseable page just falls back to full-page mode
      }
    }
    const articleText =
      article && article.textContent ? article.textContent.trim() : "";
    const useArticle = articleText.length >= MIN_ARTICLE_CHARS;

    // --- 2. Build the DOM container to convert ------------------------------
    let container;
    let title = "";
    if (useArticle) {
      // article.content is an HTML string whose URLs Readability already made
      // absolute (and whose lazy-loaded images it already fixed).
      const parsed = new DOMParser().parseFromString(
        article.content,
        "text/html"
      );
      container = parsed.body;
      title = (article.title || "").trim();
    } else {
      // Full-page path: clone only what the browser actually renders, then drop
      // scripts/styles/hidden decoration and interactive chrome.
      container = buildVisiblePageClone(doc);
      stripNonContent(container);
      stripChrome(container);
      absolutizeUrls(container, doc.baseURI);
    }
    if (!title) {
      title = (doc.title || "").trim();
    }

    // --- 3. Let the caller rework the container (image inlining) -----------
    if (typeof prepareContainer === "function") {
      await prepareContainer(container);
    }

    // --- 4. Convert to Markdown ---------------------------------------------
    const turndown = new TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
      hr: "---",
      bulletListMarker: "-"
    });
    turndown.use(turndownPluginGfm.gfm);
    turndown.remove(["script", "style", "noscript", "template"]);

    return {
      body: turndown.turndown(container),
      title: title,
      byline: useArticle && article.byline ? String(article.byline).trim() : "",
      mode: useArticle ? "article" : "page",
      articleTextLength: articleText.length
    };
  }

  // --- article detection ----------------------------------------------------

  // Ported from @mozilla/readability's Readability-readerable.js (Apache-2.0,
  // the same project as the vendored Readability). Returns true when it reads like
  // a prose article: it sums sqrt(text length) over visible <p>/<pre>/<article>
  // blocks (ignoring boilerplate-looking ones) and asks whether that clears a
  // small score. A list/dashboard/app screen has no such prose and scores ~0,
  // so it takes the full-page path instead of being mangled by Readability.
  function isProbablyReaderable(doc) {
    const minContentLength = 140;
    const minScore = 20;
    const nodes = Array.prototype.slice.call(
      doc.querySelectorAll("p, pre, article")
    );
    // A <div> whose only "paragraph" is a run of <br>s counts too.
    for (const br of doc.querySelectorAll("div > br")) {
      if (br.parentNode && nodes.indexOf(br.parentNode) === -1) {
        nodes.push(br.parentNode);
      }
    }

    let score = 0;
    return nodes.some(function (node) {
      if (!isReaderableNodeVisible(node)) {
        return false;
      }
      const matchString = (node.className || "") + " " + (node.id || "");
      if (READERABLE_UNLIKELY.test(matchString) && !READERABLE_MAYBE.test(matchString)) {
        return false;
      }
      if (node.matches && node.matches("li p")) {
        return false;
      }
      const textContentLength = node.textContent.trim().length;
      if (textContentLength < minContentLength) {
        return false;
      }
      score += Math.sqrt(textContentLength - minContentLength);
      return score > minScore;
    });
  }

  // The visibility test Mozilla pairs with isProbablyReaderable: inline style
  // and the hidden attributes only (it must stay cheap and run before layout is
  // trusted). fallback-image nodes stay visible on purpose.
  function isReaderableNodeVisible(node) {
    return (
      (!node.style || node.style.display !== "none") &&
      (!node.style || node.style.visibility !== "hidden") &&
      !node.hasAttribute("hidden") &&
      (!node.hasAttribute("aria-hidden") ||
        node.getAttribute("aria-hidden") !== "true" ||
        (node.className &&
          typeof node.className === "string" &&
          node.className.indexOf("fallback-image") !== -1))
    );
  }

  // Remove the site-wide header and footer — the banner and contentinfo
  // landmarks — from Readability's copy of the page. They are never the
  // article, but Readability scores them like any other block, and its own
  // guard is class-name based: a footer class that also says "content" (the
  // common `footer content-info`) passes it. On a page whose real content is
  // link-heavy (a grid of post cards with title and "read more" links), every
  // Readability attempt cleans the cards away and the footer's one long
  // paragraph comes back as the "article". A <header> or <footer> inside
  // article/aside/main/nav/section, or inside an element with the matching
  // role (article/complementary/main/navigation/region, as in pre-<main>
  // layouts like <div role="main">), is not a landmark (HTML-AAM): it belongs
  // to that section, such as a post's title block or a card's date line, and
  // stays. An explicit role on the header or footer itself wins either way.
  function stripPageLandmarks(doc) {
    const scoped = [
      "article", "aside", "main", "nav", "section",
      '[role="article"]', '[role="complementary"]', '[role="main"]',
      '[role="navigation"]', '[role="region"]'
    ].join(", ");
    const selector =
      'header, footer, [role="banner"], [role="contentinfo"]';
    for (const node of Array.from(doc.querySelectorAll(selector))) {
      const role = node.getAttribute("role");
      const isLandmark = role
        ? role === "banner" || role === "contentinfo"
        : !(node.parentElement && node.parentElement.closest(scoped));
      if (isLandmark) {
        node.remove();
      }
    }
  }

  // --- full-page fallback cleanup -------------------------------------------

  // Drop elements that can never contribute to Markdown (code, styling, frames,
  // media chrome) plus anything the page itself marks as hidden. Navigation
  // landmarks and interactive controls are removed separately by stripChrome;
  // ordinary link lists that are neither (a plain footer, say) stay — in the
  // full-page path the user asked for the whole page.
  function stripNonContent(container) {
    const selector = [
      "script", "style", "noscript", "template", "iframe", "frame",
      "object", "embed", "canvas", "audio", "video", "svg", "math",
      "link", "meta", "dialog", "[hidden]", '[aria-hidden="true"]'
    ].join(", ");
    for (const node of container.querySelectorAll(selector)) {
      node.remove();
    }
  }

  // Clone the body, carry each live image's currentSrc onto its clone, and drop
  // every element the browser does not actually render — display:none from ANY
  // stylesheet (not just [hidden]), which is how sites hide pop-up menus,
  // inactive tab panels, and edit forms. The clone must be measured against the
  // LIVE tree, so a single index-aligned pass does the currentSrc copy and the
  // hidden-node marking together, before any node is removed. getElementsByTagName
  // walks both trees in the same document order, so element i lines up with
  // element i as long as we mutate only after the loop.
  function buildVisiblePageClone(doc) {
    const liveRoot = doc.body || doc.documentElement;
    const clone = liveRoot.cloneNode(true);
    const view = doc.defaultView;
    const liveEls = liveRoot.getElementsByTagName("*");
    const cloneEls = clone.getElementsByTagName("*");
    const count = Math.min(liveEls.length, cloneEls.length);
    for (let i = 0; i < count; i += 1) {
      const live = liveEls[i];
      const twin = cloneEls[i];
      if (live.tagName === "IMG" && live.currentSrc) {
        twin.setAttribute("src", live.currentSrc);
      }
      if (isRenderedHidden(live, view)) {
        twin.setAttribute("data-fd-hidden", "");
      }
    }
    for (const node of clone.querySelectorAll("[data-fd-hidden]")) {
      node.remove();
    }
    return clone;
  }

  // True when the live element paints nothing AND removing it drops nothing the
  // reader can see. No client rects usually means display:none (from any source)
  // — the whole subtree is hidden, safe to drop. The exception is display:contents:
  // it also has no box of its own, but its children render in its place, so it is
  // KEPT (a hidden child, if any, is dropped on its own). visibility:hidden/collapse
  // still occupies space (it has rects) and a descendant may set visibility:visible
  // to re-show itself, so it is treated as hidden only for a childless element —
  // otherwise a hidden wrapper could take a visible child down with it. Screen-
  // reader-only text (clipped / off-screen) still paints, so it too is KEPT — it
  // often carries the accessible label we want (a due date, the points possible).
  // Reads only the live DOM; never mutates it.
  function isRenderedHidden(el, view) {
    const computeStyle =
      view && typeof view.getComputedStyle === "function"
        ? function () { return view.getComputedStyle(el); }
        : function () { return null; };
    if (
      typeof el.getClientRects === "function" &&
      el.getClientRects().length === 0
    ) {
      const style = computeStyle();
      return !(style && style.display === "contents");
    }
    if (el.childElementCount === 0) {
      const style = computeStyle();
      if (
        style &&
        (style.visibility === "hidden" || style.visibility === "collapse")
      ) {
        return true;
      }
    }
    return false;
  }

  // Chrome, not document content: navigation landmarks (global/section nav,
  // breadcrumbs) and interactive controls (form controls and ARIA widgets —
  // buttons, menus, toolbars, tabs, dialogs). Removing these generically leaves
  // the readable body behind; links and text inside real content are untouched,
  // so it reads the same on any site.
  function stripChrome(container) {
    const selector = [
      "nav", '[role="navigation"]',
      "button", "input", "select", "textarea",
      '[role="button"]', '[role="menu"]', '[role="menubar"]',
      '[role="toolbar"]', '[role="tab"]', '[role="tablist"]',
      '[role="dialog"]', '[role="alertdialog"]', '[role="search"]',
      '[role="tooltip"]'
    ].join(", ");
    for (const node of container.querySelectorAll(selector)) {
      node.remove();
    }
  }

  // Readability absolutizes URLs for the article path; the fallback path must
  // do it itself so links and images survive outside the page's base URL.
  function absolutizeUrls(container, baseURI) {
    for (const anchor of container.querySelectorAll("a[href]")) {
      const href = anchor.getAttribute("href");
      try {
        const url = new URL(href, baseURI);
        if (url.protocol === "javascript:") {
          anchor.removeAttribute("href"); // Turndown then keeps just the text
        } else {
          anchor.setAttribute("href", url.href);
        }
      } catch (error) {
        anchor.removeAttribute("href");
      }
    }
    for (const img of container.querySelectorAll("img[src]")) {
      try {
        img.setAttribute(
          "src",
          new URL(img.getAttribute("src"), baseURI).href
        );
      } catch (error) {
        img.removeAttribute("src");
      }
    }
  }

  // --- helpers -------------------------------------------------------------

  // Clone the whole document, then copy each live image's currentSrc onto its
  // clone: currentSrc reflects the srcset candidate / lazy-loaded URL actually
  // rendered, and it is lost by a plain cloneNode. (doc.images and
  // clone.images enumerate the same tree in the same order.)
  function cloneDocumentWithLiveImages(doc) {
    const clone = doc.cloneNode(true);
    const liveImages = doc.images;
    const cloneImages = clone.images;
    if (
      liveImages && cloneImages &&
      liveImages.length === cloneImages.length
    ) {
      for (let i = 0; i < liveImages.length; i += 1) {
        if (liveImages[i].currentSrc) {
          cloneImages[i].setAttribute("src", liveImages[i].currentSrc);
        }
      }
    }
    return clone;
  }

  globalThis.FDMarkdown = { pageToMarkdown: pageToMarkdown };
})();
