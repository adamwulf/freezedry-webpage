// Freeze-Dry Webpage — Markdown core (page DOM in, Markdown body out)
//
// The extraction and conversion half of "Export as Markdown", kept apart from
// the extension so other tools can load this file unmodified: websnap pins
// this repository and injects it by path, and Allume imports it as a library
// (LIBRARY.md is the full contract; keep the path stable). It defines one
// global, FDMarkdown, and runs nothing when loaded:
//
//   FDMarkdown.pageToMarkdown(doc, options) -> Promise<result>
//   FDMarkdown.composeDocument(result, { format, title }) -> string
//
// - doc: the Document to read (defaults to the global `document`). It is only
//   read, never changed: Readability and the cleanup passes run on clones.
//   The full-page path drops every element the browser does not render, so it
//   needs a rendered page in a window for its output to mean anything. Where
//   there is no layout at all (no getClientRects or getComputedStyle, as in
//   linkedom), every element counts as rendered.
// - With NO options, the call does exactly what websnap relies on: no image is
//   measured, scanned, or fetched, every img src stays an absolute URL, and
//   nothing waits on a timer (websnap runs pages with JavaScript disabled,
//   where timer callbacks never fire). Every option below is opt-in.
// - options.libraries: { Readability, TurndownService, turndownPluginGfm },
//   each falling back to the global of that name.
// - options.url: the page's source URL (default doc.URL). Relative URLs then
//   resolve against the doc's own <base href> resolved against it, else
//   against it; without it they resolve against doc.baseURI.
// - options.now: the capture time (default: when the call starts).
// - options.fetchImage(url) -> Promise<Blob | null>: when given, each unique
//   <img> source (data:, http(s):, blob:) is fetched once and inlined as a
//   reference-style data: definition. A null, a rejection, a non-image type,
//   a hang past options.imageTimeoutMs, or a size past options.imageMaxBytes
//   keeps the image's absolute URL (a data: source keeps its own URI).
// - options.optimizeImage(blob, { url, renderedSize }) -> Promise<Blob|null>:
//   with fetchImage, a chance to re-encode each image. renderedSize is the
//   largest CSS-px { w, h } at which the live doc renders that URL, or null;
//   the size policy is the caller's. null or a rejection keeps the original.
// - options.prepareContainer(container): optional, may return a Promise. Runs
//   after the DOM to convert is built, its URLs are absolute, and its images
//   are inlined, just before Turndown. container is a detached copy (a clone
//   of <body>, or Readability's content parsed into a fresh document) that the
//   hook may change in place; its return value is ignored.
// - Errors reject the Promise (missing libraries, a prepareContainer that
//   throws, or a Turndown failure). A throw from fetchImage or optimizeImage
//   only fails that image. The core does not wrap errors in the extension's
//   { ok: false, error } shape.
// - result.body: the Turndown output, with no header. With fetchImage it holds
//   ![alt][imgN] references, and result.imageDefinitions holds their
//   "[imgN]: data:…" lines. composeDocument writes a header (the extension's
//   "# Title" + Source/Author/Captured list, or websnap-style YAML front
//   matter) and appends the definitions.
// - result.title: Readability's title, then doc.title, then "". There is no
//   hostname fallback here (a file:// page has no hostname); the caller, or
//   composeDocument, picks one.
// - result.byline: Readability's byline in article mode, else "".
// - result.mode: "article" or "page". result.articleTextLength: the trimmed
//   length of Readability's text, 0 when it did not run or failed.
// - result.url, result.capturedAt (an ISO string), result.imagesInlined and
//   result.imagesTotal (both 0 without fetchImage).
//
// The Readability, TurndownService, and turndownPluginGfm libraries must be
// passed in or loaded first (extension/src/vendor/readability.js, turndown.js,
// and turndown-plugin-gfm.js). This file must stay free of chrome.*, fetch,
// and download code, and of every other library file — it has to run
// unchanged in the extension's isolated world, in websnap's page.evaluate
// (including pages with their own JavaScript disabled), and in Allume's
// extension and node tests. Fetching images, the filename, and the download
// belong to the caller (export-markdown.js here).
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
// eval, where a top-level const or let would not become a global, and Allume
// imports it as a strict ES module, where none of them would.

(function () {
  "use strict";

  const MIN_ARTICLE_CHARS = 500; // below this, Readability's pick counts as "blank"
  // Image inlining, which runs only when the caller passes fetchImage.
  const IMAGE_TIMEOUT_MS = 30000; // per unique image: fetch, optimize, and encode
  const IMAGE_MAX_BYTES = 8 * 1024 * 1024; // bigger images keep their remote URL
  // The longest delay setTimeout honors; a larger one (or Infinity) fires at once.
  const MAX_TIMER_MS = 2147483647;
  // Placeholder scheme swapped into <img src> before Turndown runs; the regex in
  // referenceizeImages() below must match this prefix.
  const TOKEN_PREFIX = "fd-inline-img:";

  // Readerable classifier regexes (see isProbablyReaderable below).
  const READERABLE_UNLIKELY =
    /-ad-|ai2html|banner|breadcrumbs|combx|comment|community|cover-wrap|disqus|extra|footer|gdpr|header|legends|menu|related|remark|replies|rss|shoutbox|sidebar|skyscraper|social|sponsor|supplemental|ad-break|agegate|pagination|pager|popup|yom-remote/i;
  const READERABLE_MAYBE = /and|article|body|column|content|main|shadow/i;

  async function pageToMarkdown(doc, options) {
    doc = doc || globalThis.document;
    options = options || {};
    const capturedAt = options.now ? new Date(options.now) : new Date();
    const prepareContainer = options.prepareContainer;
    const libraries = resolveLibraries(options.libraries);
    if (!libraries) {
      throw new Error(
        "The Markdown libraries (Readability, Turndown, turndown-plugin-gfm) are not loaded."
      );
    }
    const fetchImage =
      typeof options.fetchImage === "function" ? options.fetchImage : null;
    const sourceUrl = options.url ? String(options.url) : doc.URL;
    const baseUrl = options.url ? resolveBaseUrl(doc, sourceUrl) : doc.baseURI;
    // Rendered sizes must be read off the LIVE document before any cloning;
    // they are what optimizeImage is told about each image.
    const renderedSizes = fetchImage ? buildRenderedSizeMap(doc) : null;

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
        if (options.url) {
          absolutizeReaderUrls(readerDocument, baseUrl);
        }
        article = new libraries.Readability(readerDocument).parse();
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
      const Parser = domParserFor(doc);
      let parsed = new Parser().parseFromString(
        article.content,
        "text/html"
      );
      if (!parsed.body || !parsed.body.firstChild) {
        // linkedom's DOMParser does not wrap a fragment in <html><body> the
        // way a browser's does. A browser never gets here: the article path
        // needs MIN_ARTICLE_CHARS of text, which the parser puts in <body>.
        parsed = new Parser().parseFromString(
          "<!doctype html><html><head></head><body>" + article.content + "</body></html>",
          "text/html"
        );
      }
      container = parsed.body;
      title = (article.title || "").trim();
    } else {
      // Full-page path: clone only what the browser actually renders, then drop
      // scripts/styles/hidden decoration and interactive chrome.
      container = buildVisiblePageClone(doc);
      stripNonContent(container);
      stripChrome(container);
      absolutizeUrls(container, baseUrl);
    }
    if (!title) {
      title = (doc.title || "").trim();
    }

    // --- 3. Inline the images, then let the caller rework the container -----
    const images = fetchImage
      ? await inlineImages(container, baseUrl, renderedSizes, fetchImage, options)
      : null;
    if (typeof prepareContainer === "function") {
      await prepareContainer(container);
    }

    // --- 4. Convert to Markdown ---------------------------------------------
    const turndown = new libraries.TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
      hr: "---",
      bulletListMarker: "-"
    });
    turndown.use(libraries.turndownPluginGfm.gfm);
    turndown.remove(["script", "style", "noscript", "template"]);

    let body = turndown.turndown(container);
    let imageDefinitions = [];
    if (images) {
      const swapped = referenceizeImages(body, images.refs);
      body = swapped.body;
      imageDefinitions = swapped.refs;
    }

    return {
      body: body,
      title: title,
      byline: useArticle && article.byline ? String(article.byline).trim() : "",
      mode: useArticle ? "article" : "page",
      articleTextLength: articleText.length,
      url: sourceUrl,
      capturedAt: capturedAt.toISOString(),
      imagesInlined: images ? images.inlined : 0,
      imagesTotal: images ? images.total : 0,
      imageDefinitions: imageDefinitions
    };
  }

  // --- document assembly ----------------------------------------------------

  // The whole .md file for a pageToMarkdown result: a header, the body, then
  // the data: image definitions (kept at the bottom so the body stays readable
  // in a text editor).
  // - format "list" (the default): the extension's own file — a "# Title"
  //   heading, a Source/Author/Captured list, and a rule.
  // - format "yaml": websnap's front matter, byte for byte — title, url, date
  //   (unquoted ISO), and author only when there is a byline.
  // title defaults to result.title, then the hostname of result.url.
  function composeDocument(result, options) {
    options = options || {};
    const title = options.title != null
      ? String(options.title)
      : (result.title || hostnameOf(result.url));
    const definitions = result.imageDefinitions && result.imageDefinitions.length
      ? "\n" + result.imageDefinitions.join("\n") + "\n"
      : "";
    const body = String(result.body || "").trim() + "\n";
    const format = options.format || "list";

    if (format === "yaml") {
      const front = ["---"];
      front.push("title: " + yamlString(title));
      front.push("url: " + yamlString(result.url));
      front.push("date: " + result.capturedAt);
      if (result.byline) {
        front.push("author: " + yamlString(result.byline));
      }
      front.push("---");
      return front.join("\n") + "\n\n" + body + definitions;
    }
    if (format !== "list") {
      throw new Error("Unknown Markdown header format: " + format);
    }
    const header = ["# " + title];
    header.push("");
    header.push("- Source: <" + result.url + ">");
    if (result.byline) {
      header.push("- Author: " + result.byline);
    }
    header.push("- Captured: " + result.capturedAt);
    return header.join("\n") + "\n\n---\n\n" + body + definitions;
  }

  // A double-quoted YAML scalar: backslashes and double quotes escaped and
  // line breaks flattened, so a title or URL holding ':', '"', '#', or a line
  // break cannot break the front matter. (websnap's own encoding.)
  function yamlString(value) {
    const s = String(value == null ? "" : value);
    return (
      '"' +
      s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ") +
      '"'
    );
  }

  function hostnameOf(url) {
    try {
      return new URL(url).hostname;
    } catch (error) {
      return "";
    }
  }

  // --- inputs ---------------------------------------------------------------

  // The three Markdown libraries, each from options.libraries or else from its
  // global, or null when any is missing.
  function resolveLibraries(given) {
    given = given || {};
    const readability = given.Readability ||
      (typeof Readability === "function" ? Readability : null);
    const turndownService = given.TurndownService ||
      (typeof TurndownService === "function" ? TurndownService : null);
    const gfm = given.turndownPluginGfm ||
      (typeof turndownPluginGfm === "object" ? turndownPluginGfm : null);
    if (
      typeof readability !== "function" ||
      typeof turndownService !== "function" ||
      !gfm || typeof gfm !== "object"
    ) {
      return null;
    }
    return {
      Readability: readability,
      TurndownService: turndownService,
      turndownPluginGfm: gfm
    };
  }

  // The base URL for a caller-given source URL: the doc's own first
  // <base href>, resolved against that URL, as a browser would, else the URL.
  function resolveBaseUrl(doc, url) {
    const base = typeof doc.querySelector === "function"
      ? doc.querySelector("base[href]")
      : null;
    if (base) {
      try {
        return new URL(base.getAttribute("href"), url).href;
      } catch (error) {
        /* an unusable <base href> is ignored, as a browser ignores it */
      }
    }
    return url;
  }

  // With a caller-given URL, Readability's own pass would resolve the clone's
  // relative links and images against doc.baseURI (a saved archive's file://
  // URL, or nothing at all without a browser). Resolving them first, against
  // the given base, leaves Readability nothing relative to change. Fragment
  // links stay as they are, as Readability keeps them.
  function absolutizeReaderUrls(readerDocument, baseUrl) {
    for (const anchor of readerDocument.querySelectorAll("a[href]")) {
      const href = anchor.getAttribute("href");
      if (href.charAt(0) === "#") {
        continue;
      }
      try {
        anchor.setAttribute("href", new URL(href, baseUrl).href);
      } catch (error) {
        /* left for Readability */
      }
    }
    for (const img of readerDocument.querySelectorAll("img[src]")) {
      try {
        img.setAttribute("src", new URL(img.getAttribute("src"), baseUrl).href);
      } catch (error) {
        /* left for Readability */
      }
    }
  }

  // The page's own DOMParser, or the doc's window's where there is no global
  // one (a node test with linkedom).
  function domParserFor(doc) {
    if (typeof DOMParser === "function") {
      return DOMParser;
    }
    const view = doc.defaultView;
    if (view && typeof view.DOMParser === "function") {
      return view.DOMParser;
    }
    throw new Error("No DOMParser is available to read Readability's article.");
  }

  // --- image inlining (only with options.fetchImage) -------------------------

  // Map of absolute image URL → the largest {w, h} CSS-pixel size at which the
  // document renders it. currentSrc is the srcset/lazy-load candidate actually
  // shown. Images that render at 0×0 (hidden, unlaid-out) are omitted — with
  // no known size the caller's optimizer keeps natural dimensions.
  function buildRenderedSizeMap(doc) {
    const map = new Map();
    const images = doc.images || [];
    for (let i = 0; i < images.length; i += 1) {
      const img = images[i];
      const key = img.currentSrc || img.src;
      if (!key) {
        continue;
      }
      const w = img.width;
      const h = img.height;
      if (!(w >= 1 && h >= 1)) {
        continue;
      }
      const prev = map.get(key);
      if (!prev || w * h > prev.w * prev.h) {
        map.set(key, { w: w, h: h });
      }
    }
    return map;
  }

  // Group the container's <img> elements by (absolute) source URL, fetch each
  // unique URL once, let the caller optimize it, and swap successful ones to
  // placeholder tokens that map to data: URIs. Failures, over-size images, and
  // non-image responses keep their remote URL — the export must degrade, never
  // fail, on a bad image. Each image's wait is bounded on its own.
  async function inlineImages(container, baseUrl, renderedSizes, fetchImage, options) {
    // A timeout setTimeout cannot honor (not positive, or past MAX_TIMER_MS,
    // Infinity included) falls back to the default.
    const requestedTimeout = Number(options.imageTimeoutMs);
    const timeoutMs = requestedTimeout > 0 && requestedTimeout <= MAX_TIMER_MS
      ? requestedTimeout
      : IMAGE_TIMEOUT_MS;
    const maxBytes = Number(options.imageMaxBytes) > 0
      ? Number(options.imageMaxBytes)
      : IMAGE_MAX_BYTES;
    const optimizeImage =
      typeof options.optimizeImage === "function" ? options.optimizeImage : null;
    const groups = new Map(); // absolute URL → { url, dataUri, imgs: [] }
    let total = 0;

    for (const img of container.querySelectorAll("img")) {
      const raw = img.getAttribute("src");
      if (!raw) {
        continue;
      }
      let url;
      try {
        url = new URL(raw, baseUrl);
      } catch (error) {
        continue;
      }
      const isDataImage =
        url.protocol === "data:" && /^data:image\//i.test(url.href);
      const isFetchable =
        url.protocol === "http:" ||
        url.protocol === "https:" ||
        url.protocol === "blob:";
      if (!isDataImage && !isFetchable) {
        continue;
      }
      total += 1;
      let group = groups.get(url.href);
      if (!group) {
        group = { url: url, dataUri: null, imgs: [] };
        groups.set(url.href, group);
      }
      group.imgs.push(img);
    }

    await Promise.all(
      Array.from(groups.values()).map(async function (group) {
        group.dataUri = await raceDeadline(
          imageDataUri(
            group.url,
            renderedSizes.get(group.url.href),
            fetchImage,
            optimizeImage,
            maxBytes
          ),
          timeoutMs,
          null
        );
        // A data: src is already inline — if fetching/optimizing it failed,
        // fall back to the original URI rather than leaving it in the body.
        if (!group.dataUri && group.url.protocol === "data:") {
          group.dataUri = group.url.href;
        }
      })
    );

    const refs = new Map(); // token number → data: URI
    let nextToken = 0;
    let inlined = 0;
    for (const group of groups.values()) {
      if (!group.dataUri) {
        continue;
      }
      const token = nextToken;
      nextToken += 1;
      refs.set(token, group.dataUri);
      for (const img of group.imgs) {
        img.setAttribute("src", TOKEN_PREFIX + token);
        // Turndown appends title/srcset details we can't carry through the
        // token swap; drop them so the emitted form is exactly ![alt](token).
        img.removeAttribute("title");
        img.removeAttribute("srcset");
        inlined += 1;
      }
    }
    return { refs: refs, inlined: inlined, total: total };
  }

  // One image as a data: URI, or null for anything unusable. The caller's
  // fetchImage supplies the bytes and optimizeImage may replace them; the
  // URI's type is the bare mime type, since parameters ("; charset=…") would
  // put a space inside a Markdown link destination.
  async function imageDataUri(url, renderedSize, fetchImage, optimizeImage, maxBytes) {
    try {
      const blob = await fetchImage(url.href);
      if (!blob || typeof blob.arrayBuffer !== "function") {
        return null;
      }
      const originalMime = normalizeMime(blob.type);
      if (!originalMime.startsWith("image/")) {
        return null;
      }
      let chosen = blob;
      if (optimizeImage) {
        let optimized = null;
        try {
          optimized = await optimizeImage(blob, {
            url: url.href,
            renderedSize: renderedSize || null
          });
        } catch (error) {
          optimized = null; // a failed optimization keeps the original bytes
        }
        if (optimized && typeof optimized.arrayBuffer === "function") {
          chosen = optimized;
        }
      }
      if (chosen.size > maxBytes) {
        return null;
      }
      const mime = normalizeMime(chosen.type) || originalMime;
      const bytes = new Uint8Array(await chosen.arrayBuffer());
      return "data:" + mime + ";base64," + bytesToBase64(bytes);
    } catch (error) {
      return null;
    }
  }

  // Replace every `![alt](fd-inline-img:N)` with `![alt][imgN]` and build the
  // matching `[imgN]: data:…` definition list, dropping refs Turndown never
  // emitted (e.g. an image that collapsed away with its hidden parent).
  function referenceizeImages(body, imageRefs) {
    const seen = new Set();
    const replaced = body.replace(
      /\]\(fd-inline-img:(\d+)\)/g,
      function (match, num) {
        seen.add(Number(num));
        return "][img" + num + "]";
      }
    );
    const refs = [];
    for (const entry of imageRefs) {
      if (seen.has(entry[0])) {
        refs.push("[img" + entry[0] + "]: " + entry[1]);
      }
    }
    return { body: replaced, refs: refs };
  }

  // A bare lowercase mime type.
  function normalizeMime(contentType) {
    return String(contentType || "").split(";", 1)[0].trim().toLowerCase();
  }

  function bytesToBase64(bytes) {
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
  }

  // Resolve to fallbackValue if the promise has not settled (or rejects)
  // within deadlineMs — a slow image must not stall the whole export.
  function raceDeadline(promise, deadlineMs, fallbackValue) {
    return new Promise(function (resolve) {
      const timer = setTimeout(function () {
        resolve(fallbackValue);
      }, deadlineMs);
      promise.then(
        function (value) { clearTimeout(timer); resolve(value); },
        function () { clearTimeout(timer); resolve(fallbackValue); }
      );
    });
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
  //
  // Without layout (linkedom, say) neither signal exists. A getClientRects or
  // getComputedStyle that is missing, throws, or returns null therefore counts
  // as "rendered", never as hidden. An EMPTY rect list is not that case: in a
  // browser it is exactly the display:none signal above.
  function isRenderedHidden(el, view) {
    const rects = clientRectsOf(el);
    if (rects && rects.length === 0) {
      const style = computedStyleOf(el, view);
      return !(style && style.display === "contents");
    }
    if (el.childElementCount === 0) {
      const style = computedStyleOf(el, view);
      if (
        style &&
        (style.visibility === "hidden" || style.visibility === "collapse")
      ) {
        return true;
      }
    }
    return false;
  }

  function clientRectsOf(el) {
    try {
      return typeof el.getClientRects === "function" ? el.getClientRects() : null;
    } catch (error) {
      return null;
    }
  }

  function computedStyleOf(el, view) {
    try {
      return view && typeof view.getComputedStyle === "function"
        ? view.getComputedStyle(el)
        : null;
    } catch (error) {
      return null;
    }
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

  globalThis.FDMarkdown = {
    pageToMarkdown: pageToMarkdown,
    composeDocument: composeDocument
  };
})();
