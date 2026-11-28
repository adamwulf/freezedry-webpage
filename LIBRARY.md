# Library API

The freeze-dry capture and the Markdown export are written as library files
that run outside this extension too. Three callers share them:

- **This extension** injects them into the tab (`extension/src/popup/popup.js`)
  and adds the extension-only parts: the service-worker fetch, the WebP pass
  (`FDImageOptimizer`), and the download (`extension/src/content/`).
- **websnap** pins this repository as a submodule. It injects the Markdown
  core and the three vendored Markdown libraries by path with an indirect
  eval, often into pages with JavaScript disabled.
- **Allume's browser extension** (Chrome and Safari) installs this repository
  as a git dependency and builds the files into its own extension. Its node
  tests import them as ES modules and run them on linkedom documents.

## Pinning

`package.json` at the repository root lists the library files and this
document under `"files"`. It is `"private"`, which blocks `npm publish` only.
Pin a commit:

```json
"dependencies": {
  "freezedry-webpage": "github:adamwulf/freezedry-webpage#<commit-sha>"
}
```

`npm ci` installs the files under
`node_modules/freezedry-webpage/extension/src/lib/`. There is no build step
and no `main` or `exports` entry. Load the files by path.

## Files and globals

| File | Global | Needs | Purpose |
|---|---|---|---|
| `extension/src/lib/markdown-core.js` | `FDMarkdown` | Readability, TurndownService, turndownPluginGfm (passed in or as globals) | Page DOM to Markdown |
| `extension/src/lib/viewport-units.js` | `FDViewportUnits` | nothing | CSS rewriter for viewport-height units and media |
| `extension/src/lib/viewport-freeze.js` | `FDViewportFreeze` | `FDViewportUnits` (passed in or as a global) | The viewport-height freeze |
| `extension/src/lib/capture-core.js` | `FDCapture` | freeze-dry 1.0.0 (passed in), `FDViewportUnits` and `FDViewportFreeze` (optional, passed in or as globals) | The freeze-dry capture |

To load the capture through globals, load the files in this order:
`viewport-units.js`, `viewport-freeze.js`, `capture-core.js`. Each file
looks up its dependencies when it is called, not when it loads, so the
order only matters when you rely on globals. `markdown-core.js` stands
alone: it never needs the capture files, and the capture files never need
it.

`extension/src/lib/image-optimizer.js` is extension-only (the extension's WebP
pass) and is not part of the package.

### Rules every library file keeps

- One IIFE with `"use strict"` inside, which assigns exactly one global on
  `globalThis`. There is no `import` or `export`, no top-level `const`, `let`,
  `class`, or `this`, and nothing runs at load time. So the file behaves the
  same as a classic script, under an indirect eval, as a strict ES module,
  and as CommonJS.
- No `chrome.*`, no extension messaging, no downloads, and no network request
  of its own. Fetching goes through the caller's hooks.
- Everything is read from the document passed in and its `defaultView`,
  never from the `window` or `location` globals.
- The document passed in is never changed. Readability and the cleanup passes
  work on clones. The one exception is in the capture: if the window is
  resized during a capture, a hidden iframe the size of the captured viewport
  is appended to answer media queries. It is removed when the capture ends.
- Fail open. A failed or null image or sub-resource leaves that resource as
  it was, and it never fails the export or the capture. A hung Markdown image
  is bounded by `imageTimeoutMs` and keeps its URL. A hung capture
  sub-resource is bounded only by `resourceTimeoutMs`, or by a
  `fetchResource` that honors `init.signal` (which freeze-dry aborts after
  `timeoutMs`; with `timeoutMs: Infinity` it never aborts, so then only
  `resourceTimeoutMs` bounds it). Without either, `deadlineMs` rejects the
  whole capture.
  Every wait has a bound.
- Timeouts are milliseconds. A value that is not a positive number, or is
  past 2147483647 (the longest delay `setTimeout` honors, so `Infinity`
  included), uses the option's default. The one exception is
  `timeoutMs: Infinity`, which freeze-dry itself reads as "no crawl budget".

## Markdown: `FDMarkdown`

### `FDMarkdown.pageToMarkdown(doc, options) -> Promise<result>`

`doc` is the document to read. It defaults to the global `document`.

**Called with no options**, it does exactly what websnap depends on, byte for
byte. No image is measured, scanned, or fetched. Every image source stays an
absolute URL. Nothing waits on a timer: with page JavaScript disabled, timer
callbacks never fire, so a timer on this path would hang websnap. Every
option below is opt-in.

| Option | Default | Meaning |
|---|---|---|
| `libraries` | the globals | `{ Readability, TurndownService, turndownPluginGfm }`. Each one falls back to its global. `turndownPluginGfm` is an object with a `gfm` plugin. |
| `url` | `doc.URL` | The page's source URL (`result.url`). Relative links and images resolve against the doc's own first `<base href>` resolved against this URL, or else against the URL itself. Without `url` they resolve against `doc.baseURI`. |
| `now` | when the call starts | The capture time (a `Date` or anything `new Date()` accepts). |
| `fetchImage(url) -> Promise<Blob \| null>` | none | Turns on image inlining. Each unique `<img>` source (`data:image/…`, `http(s):`, `blob:`) is fetched once, by its absolute URL. A non-null result is written as a reference-style `data:` definition. |
| `optimizeImage(blob, info) -> Promise<Blob \| null>` | none | Used only with `fetchImage`. `info` is `{ url, renderedSize }`, where `renderedSize` is the largest CSS-px `{ w, h }` at which the live doc renders that URL, or `null`. Return a replacement Blob, or `null` to keep the original. The size policy is the caller's: the library never resizes. |
| `imageTimeoutMs` | 30000 | The bound on each unique image: fetch, optimize, and encode. |
| `imageMaxBytes` | 8 MiB | A bigger (optimized) image keeps its URL. |
| `prepareContainer(container)` | none | Runs after the DOM to convert is built, its URLs are made absolute, and its images are inlined, just before Turndown. `container` is a detached copy that the hook may change in place. It may return a Promise. |

**Image failures.** A `null` result, a rejection, a type that is not
`image/*`, a hang past `imageTimeoutMs`, or a size past `imageMaxBytes` keeps
the image's absolute URL. A `data:` source keeps its own data URI. A
rejected or `null` `optimizeImage` keeps the original blob. The definition's
type is the bare mime type of the chosen blob (parameters are stripped), or
the original's type when the chosen blob has none.

**Result:**

| Field | Meaning |
|---|---|
| `body` | The Turndown output, with no header. With `fetchImage`, inlined images appear as `![alt][imgN]`. |
| `title` | Readability's title, then `doc.title`, then `""`. There is no hostname fallback. |
| `byline` | Readability's byline in article mode, else `""`. |
| `mode` | `"article"` (Readability) or `"page"` (the full-page path). |
| `articleTextLength` | The trimmed length of Readability's text, 0 when it did not run. |
| `url` | The source URL. |
| `capturedAt` | An ISO 8601 string. |
| `imagesInlined`, `imagesTotal` | Image elements swapped to a definition, and image elements that were candidates. Both are 0 without `fetchImage`. |
| `imageDefinitions` | The `[imgN]: data:…` lines that `body` references. Empty without `fetchImage`. |

Errors reject the Promise: missing libraries, a `prepareContainer` that throws,
or a Turndown failure. A throw from `fetchImage` or `optimizeImage` never
rejects: it counts as a failed image (see above).

**Article or page.** A page that reads like prose (Readability's
`isProbablyReaderable`) goes through Readability, after the site-wide
`<header>` and `<footer>` landmarks are removed from its copy. Readability's
pick is used when its text has at least 500 characters (`MIN_ARTICLE_CHARS`).
Otherwise the whole `<body>` is converted, minus elements the browser does not
render, scripts and styles, navigation landmarks, and interactive controls.

**Without layout** (linkedom, for example), visibility falls back like this:
a `getClientRects` or `getComputedStyle` that is missing, throws, or returns
`null` counts the element as rendered. An empty rect list keeps its browser
meaning, which is not rendered (`display: none`), with `display: contents`
the one element kept. Without `url`, such a document has no base URL, so
relative links are dropped. Pass `url`.

### `FDMarkdown.composeDocument(result, options) -> string`

This writes the whole `.md` file for a `pageToMarkdown` result: a header,
then `body.trim()` and one newline, then a blank line and the
`imageDefinitions` (one per line, ending in a newline) when there are any.
`options.title` defaults to `result.title`, then to the hostname of
`result.url`.

- `format: "list"` (the default) writes the extension's file:
  `# <title>`, a blank line, `- Source: <<url>>`, `- Author: <byline>` (only
  when there is a byline), `- Captured: <capturedAt>`, a blank line, `---`,
  and a blank line.
- `format: "yaml"` writes websnap's front matter, byte for byte, as lines
  joined with `\n`: `---`, `title: Q(title)`, `url: Q(url)`,
  `date: <capturedAt>` (unquoted), `author: Q(byline)` (only when there is a
  byline), `---`, and then a blank line. `Q(v)` is `String(v)` (null or
  undefined become `""`) with each backslash doubled, then each `"` escaped
  as `\"`, then each run of CR/LF replaced by one space, all wrapped in
  double quotes.

An unknown format throws.

## Capture: `FDCapture`

### `FDCapture.freezeDryPage(doc, options) -> Promise<{ html, capturedAt, metadata }>`

This serializes the live `doc` into one self-contained HTML string with
freeze-dry 1.0.0. CSS, images, and fonts become `data:` URIs, and scripts are
removed. The library also does these steps:

- It restores runtime-only CSS (CSSOM rules from Emotion, styled-components,
  and adopted stylesheets).
- It writes the current form values into the archive. A password input,
  and a field whose `autocomplete` marks a password, a one-time code, or a
  card's number, code, or expiry, is always left blank. An unmarked field is
  saved as usual (see "Fields that are never saved" below).
- It freezes the viewport height, when `FDViewportUnits` and
  `FDViewportFreeze` are available.
- It stamps a capture meta tag.
- It removes preload, prefetch, and other resource hints.

| Option | Default | Meaning |
|---|---|---|
| `freezeDry` | required | freeze-dry 1.0.0 as its module (`FreezeDryer` and `freezeDry` at the top level or under `default`), its `FreezeDryer` class, or its `freezeDry` function. The class is preferred: the library constructs it itself. The library never imports freeze-dry. |
| `fetchResource(url, init)` | required | Called for every sub-resource with its absolute URL and freeze-dry's `{ cache, redirect, signal }`. It may resolve to a `Blob`, a `{ blob, url }` (use `url` to report the post-redirect URL, which a stylesheet's relative URLs resolve against), a `Response`, or `null`. A `null` or a rejection fails that one sub-resource: freeze-dry skips it, its link keeps its non-`data:` URL (which the archive's CSP blocks), and the capture goes on. A `Response` is used whatever its status, so a 404 page would be inlined as the resource: return `null` for a failed status. A fetch that never settles and ignores `init.signal` holds the crawl open until `deadlineMs` rejects the whole capture, so set `resourceTimeoutMs` when your fetch cannot be aborted (a message to a worker, say). |
| `url` | `doc.URL` | The source URL, written to the meta tag and given to freeze-dry as `docUrl`. Relative URLs then resolve against it, and freeze-dry writes it as `<link rel="original">`. |
| `now` | when the call starts | The capture time, used for the meta tag and freeze-dry's `Memento-Datetime`. |
| `timeoutMs` | 30000 | freeze-dry's own crawl budget. When it runs out, freeze-dry aborts the `signal` it passes to `fetchResource`. Once the pending fetches settle, the capture finishes with what has loaded, so honor `init.signal`. |
| `deadlineMs` | 90000 | A hard backstop. The capture aborts the crawl and rejects with `Freeze-dry timed out after N ms.` |
| `resourceTimeoutMs` | none | A bound on each `fetchResource` call. A fetch that has not settled in time counts as a failed sub-resource. |
| `metaName` | `"freezedry-webpage-capture"` | The name of the capture meta tag. Its content is the JSON of `metadata`. `null` leaves the tag out. |
| `viewportUnits`, `viewportFreeze` | the globals | `FDViewportUnits` and `FDViewportFreeze`. Without either one, or with `null`, the viewport-height freeze is skipped. |
| `prepareClone(clone)` | none | Called synchronously right after freeze-dry clones the page and collects its links, before the crawl. `clone` is freeze-dry's `DomCloneResource` (`clone.doc` is the cloned document). A link it adds is not crawled (see below). This needs the `FreezeDryer` class. |
| `processSubresource(link, recurse, next)` | none | Wraps freeze-dry's per-link step at every depth. Call `next(link, recurse)` to process the link. Return without calling `next` to skip it, in which case it is never fetched. This needs the `FreezeDryer` class. |
| `dryResource(resource, isRootDocument)` | none | Runs after the library's own work on each resource: stylesheets, images, frames, and last the root. freeze-dry awaits what it returns. |

`metadata` is
`{ v: 1, url, title, capture_ts, viewport_width, viewport_height, freeze_dry_version: "freeze-dry@1.0.0" }`.
`capturedAt` is an ISO string. A missing `freezeDry` or `fetchResource`
throws, and so do the class-only hooks when only the `freezeDry` function is
available.

**Order inside `freezeDryPage`:**

1. `FDViewportFreeze.create(doc)` reads the capture viewport from
   `doc.defaultView`. The metadata is built.
2. `snapshotCssom(doc)`, `snapshotFormValues(doc)`, then `freeze.census()`.
3. `new FreezeDryer(doc, options)` clones the page synchronously. Then
   `prepareClone(clone)` runs, then `run()`.
4. The crawl runs for every link of the clone at once (`Promise.all`), so
   sibling links run concurrently and finish in any order. For each link:
   `processSubresource`, then `fetchResource`, then all of that
   sub-resource's own links (a sheet's `@import`s, fonts, and images, a
   frame's sub-resources) the same way, and only then the sub-resource's
   `dryResource`. A readable same-origin frame is cloned with the page in
   step 3, so it is never fetched; only its own sub-resources are. The
   sub-resource `dryResource` runs `materializeFormValues` (for frames),
   `resource.dry()`, `freeze.rewriteStylesheet` (for stylesheets),
   resource-hint removal (for frame documents), and then your `dryResource`.
   A resource's `dryResource` therefore runs after those of everything it
   links to, and the root's runs last.
5. Root `dryResource`: `freeze.beforeDry`, `materializeFormValues`,
   `resource.dry()`, the meta tag, `materializeCssom`, `freeze.afterDry`,
   resource-hint removal, and then your `dryResource`.
6. freeze-dry finishes the snapshot (CSP, `Memento-Datetime`, charset), and
   `freeze.dispose()` runs.

**Keep `prepareClone` edits away from what the capture matches later.** Three
steps match the clone against snapshots of the live page. Each checks what it
can and skips on a mismatch, but the checks are not complete, so a structural
edit can lose work or, in the cases named below, land on the wrong element:

- `materializeCssom` pairs `<style>` elements by position. Adding or removing
  any `<style>` skips filling the empty ones, so CSS from Emotion and
  styled-components is lost. Adopted stylesheets are still added.
- `materializeFormValues` pairs the form controls of each document by
  position and checks the count, and each control's tag and type. Adding or
  removing any `input`, `textarea`, or `select` skips every form value in
  that document. Reordering controls of the same type writes their values
  into the wrong controls. Sensitive fields are cleared even then.
- The viewport-freeze pins and writing-mode axes find each element by its
  index path, then check only that element's tag, `id`, `class`, and child
  count. Changing an element's `id`, `class`, or number of children skips
  that element's pins. Adding or removing an element shifts the paths of
  its later siblings and their subtrees. Those pins then skip, or, where the
  siblings look alike (repeated cards or list items with the same tag and
  class and no `id`), each lands on its neighbor.

freeze-dry also collects the clone's links in the `FreezeDryer` constructor,
before `prepareClone` runs. So a link that `prepareClone` adds is never
crawled: a new element, a newly added `src`, `href`, or `srcset` (say, a lazy
image's `data-src` copied into `src`), or a `url()` in new CSS. It keeps its
non-`data:` URL, which the archive's CSP blocks. An element `prepareClone`
removes is still fetched. Make such fixes on the live page before the
capture instead.

Text edits, and attribute edits that touch none of the above, are safe. Make
CSS and structural edits in the root `dryResource` instead, which runs after `materializeCssom` and
the freeze (or, with the step-level API, after `materializeCssom`). Note
that CSS added there, after `afterDry`, is not viewport-frozen: its `vh`
units and height media stay live.

### Fields that are never saved

The archive holds no value for a sensitive field. There is no option to
turn this off. `FDCapture.isSensitiveFormControl(control)` decides which
fields are sensitive, and it returns `true` only for:

- an `input` of type `password`;
- any other `input`, or a `textarea`, whose `autocomplete` attribute has
  one of these tokens: `current-password`, `new-password`, `one-time-code`,
  `cc-number`, `cc-csc`, `cc-exp`, `cc-exp-month`, `cc-exp-year`. The tokens
  are matched whole, ignoring case, anywhere in the list (`billing
  cc-number` counts).

Two kinds of control are never sensitive: a `select`, which keeps its
selection, and an `input` whose type already reflects its value into markup
or holds no typed text (`hidden`, `checkbox`, `radio`, `submit`, `reset`,
`button`, `image`, and `file`, which is always cleared anyway). A checkbox
or radio keeps its checked state. The test looks only at the type and the
`autocomplete` tokens. So an unmarked one-time-code or card field, or a
password that a "show password" toggle switched to `type=text` without one
of the tokens, is saved like any other field. Only form controls are
cleared: text the page shows elsewhere, such as a card preview that mirrors
the number as it is typed, is saved as shown.

What happens to a sensitive field:

- **Snapshot.** `snapshotFormValues` still gives it its place in the list,
  as `{ tag, type, skipped: true }`, and never reads its value. The count,
  tag, and type checks in `materializeFormValues` then still line up every
  other control.
- **Copy.** `materializeFormValues` writes no value. It removes the `value`
  attribute from a sensitive control, and also empties a `textarea`. It
  does this for every sensitive field in `resource.doc`, also when the
  snapshot does not pair or is missing, and also in a frame that freeze-dry
  fetched instead of cloning. The page's own markup can hold the typed value
  too: React, for example, copies a controlled input's value into its
  `value` attribute.
- **Inline frames.** A resource's `dry()` writes the copy of each of its
  readable `srcdoc` frames and frames with no `src`
  (`resource.getContentDocOfFrame(frame)`) into that frame's `srcdoc`
  attribute. That copy usually gets no `dryResource` call of its own. The
  exception is a frame with a `src` whose copy's URL is not exactly
  `about:srcdoc` (it navigated, or even just followed an in-frame anchor to
  `about:srcdoc#…`): that `src` link then uses the copy, so freeze-dry dries
  it as the link's resource too. Otherwise a `src` link is fetched and
  dried as a separate resource. So
  `materializeFormValues` also clears the sensitive fields in the copies of
  `resource.doc`'s direct inline frames, before `dry()`. Their other fields
  are not written. Each pass goes one level deep. A copy that never dries
  never serializes its own inline frames, so a frame inside it keeps its
  literal `srcdoc`. A copy that does dry gets its own pass. A caller that
  builds its own `resource` without `getContentDocOfFrame` (a linkedom
  test, say) gets no inline-frame pass.

Markup that freeze-dry keeps as text is not rewritten: the `srcdoc` of a
frame the page cannot read (a sandboxed one), of a frame inside a fetched
document, or of a frame inside an inline frame whose copy gets no
`dryResource` call of its own (see above), and the `data:` URL
freeze-dry saves in a frame's `data-original-src`. That text is saved as
the page wrote it. Typing into a field does not change it, but a page
script that copies typed text into it puts that text in the archive.

The live page is never changed.

### Step-level API (for a caller that runs freeze-dry itself)

- `FDCapture.snapshotCssom(doc) -> snapshot` reads the live CSSOM.
  `FDCapture.materializeCssom(cloneDoc, snapshot)` writes it into the root
  clone after `dry()`. It pairs `<style>` elements by position, so run it
  before you add or convert any `<style>` elements.
- `FDCapture.snapshotFormValues(doc) -> snapshots` reads the live doc and its
  readable same-origin frames. `FDCapture.materializeFormValues(resource,
  snapshots)` writes them into `resource.doc` before `resource.dry()`. Both
  skip sensitive fields; see "Fields that are never saved" below.
- `FDCapture.isSensitiveFormControl(control) -> boolean` is the test both
  of them use. You can call it on any element.
- `FDViewportFreeze.create(doc, { viewportUnits }) -> freeze` reads the
  capture viewport now. `freeze.enabled` is `false` when the freeze cannot
  run, and then every step is a no-op. The steps are `census()`,
  `beforeDry(cloneDoc, restoredCss)`, `rewriteStylesheet(resource)`,
  `afterDry(cloneDoc, head)`, and `dispose()`. `head` is optional: it is the
  element the injected `<style>`s go into. By default that is the clone's
  `<head>`, created only when a style has to go in. Pass your own when the
  root is not HTML (an SVG file), where `cloneDoc.head` is `null`.

These calls are safe right before `new FreezeDryer(doc, …)` in your own code.
They only read the live page:

```js
const freeze = FDViewportFreeze.create(document);   // early: reads the viewport
const cssom = FDCapture.snapshotCssom(document);
const forms = FDCapture.snapshotFormValues(document);
freeze.census();                                     // immediately before the clone
const dryer = new FreezeDryer(document, { dryResource, fetchResource, /* … */ });
// your clone work here must keep the element structure (see above)
try {
  html = (await dryer.run()).result.string;
} finally {
  freeze.dispose();
}

function dryResource(resource, isRoot) {
  if (isRoot) {
    // First, while the clone's elements are exactly as cloned.
    freeze.beforeDry(resource.doc, cssom.styleTexts.concat(cssom.adopted));
  }
  FDCapture.materializeFormValues(resource, forms);  // before dry(): positional
  resource.dry();
  if (!resource.doc) {
    freeze.rewriteStylesheet(resource);              // stylesheets: after dry()
    return;                                          // your sheet work can go here
  }
  if (isRoot) {
    FDCapture.materializeCssom(resource.doc, cssom);
    // CSS you add or convert here (data:text/css links into <style>, say) is
    // rewritten and media-frozen by afterDry. After afterDry it is left alone,
    // but a linked sheet's units and media are already frozen by then too.
    freeze.afterDry(resource.doc);                   // or afterDry(resource.doc, yourHead)
    // Edits that must not be rewritten (a meta tag, say) can go anywhere.
  }
}
```

`beforeDry`'s second argument lists the CSS text that will be restored into
the clone afterward (the CSSOM snapshot). It only decides whether `vb`/`vi`
units reach the archive.

## What the viewport-height freeze covers

The archive renders as if its viewport height were always the capture height.
The width stays live. Every rewrite happens in place, so each declaration
keeps its place in the cascade.

1. **Units.** `vh`, `vmin`, `vmax`, `vb`, `vi`, and their `d`/`s`/`l` forms
   become `calc(var(--freezedry-<base unit>, 1<authored unit>) * N)`. This
   happens in `<style>` elements, inline `style` attributes, linked and
   `@import`ed stylesheets (rewritten during the crawl), and the CSS restored
   from the CSSOM.
   - The dynamic, small, and large forms collapse onto the static unit's
     variable. `100dvh` becomes `calc(var(--freezedry-vh, 1dvh) * 100)`. The
     five variables are `--freezedry-vh`, `-vmin`, `-vmax`, `-vb`, and `-vi`.
     A static capture has no retracting browser UI, so the three forms are
     equal.
   - `:root` defines `--freezedry-vh` as one percent of the capture height,
     in px. The width-axis variables hold `1vw`, so `vmin` and `vmax` compare
     the live width with the frozen height. `vw` is never rewritten.
   - The `var()` fallback keeps the authored unit wherever the variables do
     not reach, such as an iframe's own stylesheet.
   - Comments, strings, `url()` tokens, selectors, and identifiers such as
     `.mt-100vh` are never touched.
2. **Media.** Media features that depend on the viewport height are replaced
   by a constant width query, `(min-width: 0px)` or `(max-width: 0px)`, set
   to the answer at the capture viewport. These are `height`, `aspect-ratio`,
   and `orientation` (colon, `min-`/`max-`, and range forms), and any feature
   whose value is in a viewport unit other than `vw`. They are replaced in
   `@media` preludes (including nested ones), `@import` media lists,
   `<style media>` and `<link rel=stylesheet media>` attributes, and the root
   document's linked and imported sheets. If the window was resized after the
   census, the answer comes from a hidden iframe of the captured size. A
   feature the engine cannot evaluate is kept as authored.
3. **Root and body heights.** These are baked as inline `!important` px:
   - On the root (and in quirks mode on the body too): a `height`,
     `min-height`, or `max-height` in percent (bare or inside `calc()`,
     `min()`, `max()`, or `clamp()`) or as a fill keyword
     (`-webkit-fill-available`, `stretch`).
   - In standards mode, a body fill keyword, only when the body's margin box
     was exactly the viewport height.
   - The value written: `height`, and any property with a fill keyword,
     becomes the element's used height. A `min-height` or `max-height`
     percentage becomes the px it resolves to.
4. **Absolute boxes against the initial containing block.** This applies to
   a computed-`absolute` element with no containing-block ancestor.
   - A percentage `top` becomes its used px.
   - A `bottom` inset keeps its bottom edge, as `calc(100% ± px)`, when the
     used inset matches the layout. An `anchor()` inset fails that check and
     stays as authored.
   - A percentage `height`, `min-height`, or `max-height` becomes px.
   - A fill-keyword `height` becomes its used height.
   - The pins are inline `!important`. Margins, transforms, and the
     horizontal axis stay live.
   - These count as containing-block ancestors, each measured in Chromium:
     - `position` other than `static`.
     - On a box whose `display` is not `inline`: a `transform`, `translate`,
       `rotate`, `scale`, `offset-path`, or `perspective` other than `none`;
       `transform-style: preserve-3d`; or a `will-change` that names
       `transform`, `-webkit-transform`, `translate`, `rotate`, `scale`,
       `perspective`, `-webkit-perspective`, `transform-style`,
       `offset-path`, or `offset-position`.
     - On a box other than the root: a `filter` or `backdrop-filter` other
       than `none`, or a `will-change` that names `filter`,
       `-webkit-filter`, or `backdrop-filter`.
     - On any box: a `will-change` that names `position` or `contain`.
       `will-change` names are matched whole, so `transform-origin` does not
       count.
     - `contain: layout`, `paint`, `strict`, or `content`.
     - `content-visibility: auto` or `hidden`.
   - `container-type` does not contain.
5. **Writing-mode axes.** `vb` and `vi` resolve in each box's own writing
   mode.
   - An element whose axis differs from its parent's gets its own `vb`/`vi`
     variables, plus its `vb`/`vi` custom properties re-declared inline
     `!important`.
   - A `::before` or `::after` whose axis differs from its element's gets a
     rule keyed by `data-freezedry-axis`, in a first cascade layer
     (`freezedry-axis`).
   - A vertical box with an auto height under a horizontal parent, or a
     vertical root, keeps its used height.

**Not covered** (also listed in README.md's Known limits):

- Framed documents keep resolving against their own frame box.
- Fixed-position elements still attach to the window.
- `orientation` and `aspect-ratio` queries keep their capture-time answer,
  also at another width.
- `<picture><source media>` keeps its own query.
- `::before`/`::after` boxes positioned against the viewport are not pinned.
- A fill keyword on an absolute box's `min-height`/`max-height` is not
  frozen.
- Width media queries no longer change the pinned values when the archive
  opens at another width.
- Shadow DOM is not captured.

## freeze-dry 1.0.0 internals relied on

None of these is documented freeze-dry API, so another bundle or version can
break them without an error. After changing the bundle, run
`tests/viewport-height.cjs`, `tests/form-values.cjs`, and
`tests/capture-options.cjs`.

1. A stylesheet resource builds its `blob` (and so the `data:` URL in the
   archive) from `resource.string`. The freeze shadows `string` with an own
   property to rewrite a linked or `@import`ed sheet.
2. `dryResource` runs for each sub-resource before it runs for the root
   document, and freeze-dry awaits it. The root pass reads counts that the
   sheet passes collected.
3. The `FreezeDryer` constructor clones the document synchronously into
   `result` (a `DomCloneResource`; `result.doc` is the clone), and
   `freezeDry()` is `(await new FreezeDryer(doc, options).run()).result.string`.
   The censuses and the form snapshot taken just before the constructor
   record element paths and positions that must match the clone. The
   constructor also collects the clone's links (`findLinksInDom`), so the
   crawl covers the links that exist at that moment.
4. A crawled stylesheet ends up as a base64 `data:text/css` URL (with an
   optional `charset=utf-8`), in a `<link href>` or an `@import`. The freeze
   decodes that form to freeze the sheet's media queries. Any other form is
   left as it is.
5. `options.processSubresource(link, recurse)` replaces the instance's own
   `processSubresource`, which is what `next` calls. That method catches a
   rejected `fetchResource`, which leaves the link as it was.
6. A `fetchResource` result with a `blob()` method is read as a `Response`.
   Anything else is read as `{ blob, url }`.
7. `options.docUrl` replaces `doc.URL` for resolving URLs and for
   `<link rel="original">`.
8. A resource's `dry()` serializes each `iframe[srcdoc], iframe:not([src])`
   into its `srcdoc` attribute (`updateSrcdocValues`) from
   `getContentDocOfFrame(frame)`, which a `DomCloneResource` caches per
   frame. That cached copy is also the `src` link's resource, and so gets
   its own `dryResource` call, only when the frame has a `src` and the
   copy's URL is not `about:srcdoc` (`cloneFramedDocs`). Otherwise a `src`
   link is fetched and dried as a separate resource.
   `materializeFormValues` clears sensitive fields in that cached copy.

The vendored bundle (`extension/src/vendor/freeze-dry.js`) is an esbuild
build of the CommonJS package. It exports `freezeDry` and `default`, and
`default` is the whole exports object, `FreezeDryer` included.

## Engines and tests

All tests run in Chromium. Each one takes the Playwright module path as an
optional first argument, as in the README.

| Test | What it covers |
|---|---|
| `tests/markdown-export.cjs` | The extension's Markdown export on the fixtures. |
| `tests/form-values.cjs` | Form values in the archive, and sensitive fields left blank. |
| `tests/viewport-height.cjs` | The viewport-height freeze on every fixture. |
| `tests/capture-options.cjs` | The `freezeDryPage` options the extension does not use. |
| `tests/library-node.cjs` | No browser, needs linkedom. Each library file loads as a strict ES module and as a classic script, and `pageToMarkdown` and the capture snapshots run without layout. Sensitive fields keep their snapshot slots and are cleared in the copy. |

**WebKit** (Playwright WebKit 27.2, run once on 2026-11-27):
`form-values.cjs`, `markdown-export.cjs`, and `capture-options.cjs` pass.
`viewport-height.cjs` passes 83 checks and fails 1. The failing case,
`#will-change-offset-badge`, is a static host with
`will-change: offset-position`. Chromium makes that host a containing block
for absolute boxes and WebKit does not, so the freeze leaves an
initial-containing-block box unpinned in WebKit. The code at 8870ac2,
before the library split, fails the same way. The freeze also reads computed
values through Typed OM (`computedStyleMap`) and skips that part where the
engine lacks it.
