// Freeze-Dry Webpage — viewport-height CSS rewriter (classic script, page context)
//
// Ported from the Allume browser extension
// (muse-ios/BrowserExtension/src/content/capture-page.js, museRewriteViewportUnits).
//
// A freeze-dried page is opened later in a window of any height, so 100vh
// resolves to a different length than it did at capture time and every box
// sized by it changes height. This rewriter makes viewport-height lengths
// resolve through CSS custom properties that the capture defines on :root —
// height:100vh becomes height:calc(var(--freezedry-vh, 1vh) * 100) — and the
// capture sets those properties to the capture-time height. The WIDTH stays
// live: vw is never rewritten, and the variables for the width axis hold 1vw
// (see viewportUnitVariablesCss in viewport-freeze.js), so the archive renders
// as if its viewport height were always the capture height, at whatever width
// it has.
//
// vb and vi resolve in each BOX's writing mode (CSS Values 4): vb is the height
// of a horizontal box but the width of a vertical one. The freeze therefore
// sets their variables per box, not once for the document (see
// collectWritingModeAxes in viewport-freeze.js).
//
// Given a media evaluator, the rewriter also freezes every height-derived media
// feature (see freezeMediaQueryList). var() is illegal in a media condition, so
// such a feature is replaced by a constant one on the width axis.
//
// The var() FALLBACK names the unit the page authored. It is what makes a
// rewrite safe in a document the variables never reach — an iframe's own
// stylesheet, whose CSS freeze-dry crawls but whose document is not the one the
// :root variables are injected into. Without it Blink's invalid-at-computed-
// value-time rule makes the declaration compute to its INITIAL value (measured
// in Chromium: calc(var(--x) * 100) with no --x is 0px where 100vh is 1080px).
// With the fallback the declaration keeps the length the page authored, and
// where the variables DO exist the fallback is inert.
//
// Pure: it reads no DOM and no CSSOM, because it edits the CSS where it already
// lives. Injected by the popup ahead of the capture library; defines the
// FDViewportUnits global in the extension's isolated world.
//
// A library file (see LIBRARY.md): the global is assigned on globalThis, not
// declared with a top-level var, so the file defines it the same way as a
// classic script, under an indirect eval, and as a strict ES module, where a
// top-level var would stay module-local.

globalThis.FDViewportUnits = (function () {
  "use strict";

  // The custom properties every rewritten length resolves against.
  const VARIABLES = {
    vh: "--freezedry-vh",
    vmin: "--freezedry-vmin",
    vmax: "--freezedry-vmax",
    vb: "--freezedry-vb",
    vi: "--freezedry-vi"
  };
  // Every rewrite this pass writes starts with this; see ownVariableEnd.
  const OWN_VARIABLE = "var(--freezedry-";
  // dvh/svh/lvh collapse onto vh: a static capture has no retracting browser
  // UI, so all three dynamic-viewport variants equal the static one. The same
  // holds for the dynamic forms of vmin, vmax, vb and vi.
  const UNIT_VARIABLES = {
    vh: VARIABLES.vh,
    dvh: VARIABLES.vh,
    svh: VARIABLES.vh,
    lvh: VARIABLES.vh,
    vmin: VARIABLES.vmin,
    dvmin: VARIABLES.vmin,
    svmin: VARIABLES.vmin,
    lvmin: VARIABLES.vmin,
    vmax: VARIABLES.vmax,
    dvmax: VARIABLES.vmax,
    svmax: VARIABLES.vmax,
    lvmax: VARIABLES.vmax,
    vb: VARIABLES.vb,
    dvb: VARIABLES.vb,
    svb: VARIABLES.vb,
    lvb: VARIABLES.vb,
    vi: VARIABLES.vi,
    dvi: VARIABLES.vi,
    svi: VARIABLES.vi,
    lvi: VARIABLES.vi
  };
  const LOGICAL_VARIABLES = new Set([VARIABLES.vb, VARIABLES.vi]);
  const UNITS = Object.keys(UNIT_VARIABLES).sort(function (left, right) {
    return right.length - left.length;
  });
  // Media features a different viewport height answers differently, with or
  // without a min-/max- prefix.
  const HEIGHT_MEDIA_FEATURES = new Set(["height", "aspect-ratio", "orientation"]);
  // Constant answers on the width axis, which every viewport has.
  const MEDIA_TRUE = "(min-width: 0px)";
  const MEDIA_FALSE = "(max-width: 0px)";

  // Cheap gate before the rewriter: every unit it acts on contains one of
  // these. The leading digit keeps the gate meaningful for vi: a bare /vi/
  // matches "video" and "visibility" and would let nearly every stylesheet
  // through. The optional [dsl] is load-bearing: in 100dvh the character before
  // the v is the d, not a digit.
  function hasViewportUnit(text) {
    return /\d[dsl]?v(?:h|b|i|min|max)/i.test(text);
  }

  // Walks a stylesheet (or a bare declaration list, which is what an inline
  // style attribute is) and rewrites every viewport-height unit in a
  // DECLARATION VALUE. Selectors are copied verbatim, and so are at-rule
  // preludes unless `media` is given: then the height-derived features of an
  // @media prelude or an @import media list are frozen, and an @imported sheet
  // is handed to media.importedSheet. `media` is null, or
  // { matches(query) -> boolean | null, importedSheet(url) -> url | null }.
  // `logical` counts the vb/vi rewrites among `rewrites`; `media` the frozen
  // features.
  function rewriteViewportUnits(cssText, media) {
    if (typeof cssText !== "string" || cssText === "") {
      return {
        css: typeof cssText === "string" ? cssText : "",
        rewrites: 0, logical: 0, media: 0
      };
    }
    const out = [];
    // The text since the last ; { } — it says whether what follows is a
    // declaration or a prelude, which is only knowable in hindsight.
    let statement = "";
    // Where that statement's text starts in `out`, so a prelude can be
    // replaced once its terminator shows it was one.
    let statementStart = 0;
    // Non-null while buffering a declaration value: what terminates the buffer
    // decides whether it WAS one. `color:red;` and `&:hover {` open
    // identically, and CSS nesting makes both legal in the same block.
    let value = null;
    let isCustomProperty = false;
    let braceDepth = 0;
    let rewrites = 0;
    let logical = 0;
    let frozenMedia = 0;
    let index = 0;

    function emit(text) {
      if (value === null) {
        out.push(text);
      } else {
        value += text;
      }
      statement += text;
    }

    function startStatement() {
      statement = "";
      statementStart = out.length;
    }

    function flushValue(shouldRewrite) {
      if (value === null) {
        return;
      }
      if (shouldRewrite) {
        const rewritten = rewriteValue(value);
        out.push(rewritten.text);
        rewrites += rewritten.rewrites;
        logical += rewritten.logical;
      } else {
        out.push(value);
      }
      value = null;
      isCustomProperty = false;
      braceDepth = 0;
    }

    while (index < cssText.length) {
      // Comments, strings and url() tokens are opaque: content:"100vh" and
      // url(a-100vh.png) are text, not lengths.
      const opaqueEnd = opaqueTokenEnd(cssText, index);
      if (opaqueEnd > index) {
        emit(cssText.slice(index, opaqueEnd));
        index = opaqueEnd;
        continue;
      }
      const character = cssText[index];
      index += 1;

      if (value === null) {
        // An at-rule's prelude can hold a colon that is not a declaration —
        // @media (min-height:600px), @import … ;
        if (character === ":" && statement.trim() !== "" && !startsAtRule(statement)) {
          value = "";
          isCustomProperty = statement.trim().indexOf("--") === 0;
          out.push(":");
          statement += ":";
          continue;
        }
        if (media && (character === "{" || character === ";") && startsAtRule(statement)) {
          const frozen = freezePrelude(statement, character, media);
          if (frozen) {
            out.splice(statementStart, out.length - statementStart, frozen.text);
            statement = frozen.text;
            frozenMedia += frozen.count;
          }
        }
        emit(character);
        if (character === "{" || character === "}" || character === ";") {
          startStatement();
        }
        continue;
      }

      if (character === "{") {
        // A custom property's value may contain matched braces; anywhere else
        // a brace means the buffer was a nested rule's selector.
        if (isCustomProperty) {
          braceDepth += 1;
          value += "{";
          statement += "{";
          continue;
        }
        flushValue(false);
        out.push("{");
        startStatement();
        continue;
      }
      if (character === "}" && isCustomProperty && braceDepth > 0) {
        braceDepth -= 1;
        value += "}";
        statement += "}";
        continue;
      }
      if (character === ";" || character === "}") {
        flushValue(true);
        out.push(character);
        startStatement();
        continue;
      }
      value += character;
      statement += character;
    }
    // A declaration list need not be terminated: an inline style attribute
    // usually is not.
    flushValue(true);

    return { css: out.join(""), rewrites: rewrites, logical: logical, media: frozenMedia };
  }

  // An @media prelude (ended by "{") or an @import statement (ended by ";")
  // with its height-derived features frozen, or null for any other statement.
  // An @import's own URL token goes to media.importedSheet first.
  function freezePrelude(statement, terminator, media) {
    const keyword = /^((?:\s|\/\*[\s\S]*?\*\/)*@(media|import))(?![\w-])/i.exec(statement);
    if (!keyword || (keyword[2].toLowerCase() === "media") !== (terminator === "{")) {
      return null;
    }
    let rest = statement.slice(keyword[1].length);
    let lead = keyword[1];
    if (terminator === ";") {
      const start = rest.search(/\S/);
      const end = start < 0 ? start : opaqueTokenEnd(rest, start);
      if (end > start) {
        lead += rest.slice(0, start) + importedSheetToken(rest.slice(start, end), media);
        rest = rest.slice(end);
      }
    }
    const frozen = freezeMediaQueryList(rest, media);
    return { text: lead + frozen.text, count: frozen.count };
  }

  // An @import's url() or string token, pointing at what media.importedSheet
  // made of the sheet it names, or unchanged.
  function importedSheetToken(token, media) {
    const isUrl = /^url\(/i.test(token);
    if (!isUrl && !/^["']/.test(token)) {
      return token;
    }
    let url = isUrl ? token.slice(4, -1).trim() : token;
    if (/^["']/.test(url)) {
      url = url.slice(1, -1);
    }
    const replaced = media.importedSheet(url);
    return replaced === null ? token : "url(\"" + replaced + "\")";
  }

  // Replaces each parenthesized media feature that tracks the viewport height
  // with the constant the capture viewport answers. A group after an
  // identifier is a function — layer(), supports(), general-enclosed — and is
  // kept whole; a group holding a condition is walked in turn. A feature the
  // engine cannot evaluate is kept as authored.
  function freezeMediaQueryList(text, media) {
    let out = "";
    let count = 0;
    let index = 0;
    while (index < text.length) {
      const opaqueEnd = opaqueTokenEnd(text, index);
      if (opaqueEnd > index) {
        out += text.slice(index, opaqueEnd);
        index = opaqueEnd;
        continue;
      }
      const close = text[index] === "(" ? closingParenthesis(text, index) : -1;
      if (close < 0) {
        out += text[index];
        index += 1;
        continue;
      }
      const group = text.slice(index, close + 1);
      const inner = text.slice(index + 1, close);
      if (isIdentifierCharacter(text[index - 1])) {
        out += group;
      } else if (/^\s*(?:\(|not(?![\w-]))/i.test(inner)) {
        const nested = freezeMediaQueryList(inner, media);
        out += "(" + nested.text + ")";
        count += nested.count;
      } else {
        const matches = featureTracksViewportHeight(inner) ? media.matches(group) : null;
        out += matches === null ? group : (matches ? MEDIA_TRUE : MEDIA_FALSE);
        count += matches === null ? 0 : 1;
      }
      index = close + 1;
    }
    return { text: out, count: count };
  }

  function closingParenthesis(text, start) {
    let depth = 0;
    let cursor = start;
    while (cursor < text.length) {
      const opaqueEnd = opaqueTokenEnd(text, cursor);
      if (opaqueEnd > cursor) {
        cursor = opaqueEnd;
        continue;
      }
      if (text[cursor] === "(") {
        depth += 1;
      } else if (text[cursor] === ")") {
        depth -= 1;
        if (depth === 0) {
          return cursor;
        }
      }
      cursor += 1;
    }
    return -1;
  }

  // A height-derived feature name, in the colon form (min-height: …) or the
  // range form (400px < height), or a value in a viewport unit other than vw:
  // (min-width: 50vh) compares the width to the height.
  function featureTracksViewportHeight(feature) {
    const colon = feature.indexOf(":");
    const names = colon >= 0
      ? [feature.slice(0, colon).trim()]
      : (feature.match(/(?<![\w.-])[a-z][\w-]*/gi) || []);
    if (names.some(function (name) {
      return HEIGHT_MEDIA_FEATURES.has(name.toLowerCase().replace(/^(?:min|max)-/, ""));
    })) {
      return true;
    }
    for (let index = 0; index < feature.length; index += 1) {
      if (viewportUnitAt(feature, index)) {
        return true;
      }
    }
    return false;
  }

  function rewriteValue(text) {
    const pieces = [];
    let rewrites = 0;
    let logical = 0;
    let plainStart = 0;
    let index = 0;
    while (index < text.length) {
      const opaqueEnd = opaqueTokenEnd(text, index);
      if (opaqueEnd > index) {
        index = opaqueEnd;
        continue;
      }
      // Our own output, which carries a viewport unit in its fallback: stepped
      // over so a second pass over CSS this one already rewrote does not wrap
      // the fallback in turn.
      const ownVariableEnd = ownVariableEndAt(text, index);
      if (ownVariableEnd > index) {
        index = ownVariableEnd;
        continue;
      }
      const unit = viewportUnitAt(text, index);
      if (!unit) {
        index += 1;
        continue;
      }
      pieces.push(text.slice(plainStart, index));
      // Nested calc is legal CSS, so this composes inside one:
      // calc(100vh - 60px) -> calc(calc(var(--freezedry-vh, 1vh) * 100) - 60px).
      // The fallback names the unit as authored, so dvh stays dvh where the
      // variables are absent rather than silently becoming vh.
      pieces.push("calc(var(" + unit.variable + ", 1" + unit.unit + ") * " +
        unit.number + ")");
      rewrites += 1;
      logical += LOGICAL_VARIABLES.has(unit.variable) ? 1 : 0;
      index = unit.end;
      plainStart = index;
    }
    pieces.push(text.slice(plainStart));
    return { text: pieces.join(""), rewrites: rewrites, logical: logical };
  }

  // A <number><unit> token starting at index, or null. The number must not be
  // part of an identifier (.mt-100vh is a class name, not a length), and the
  // unit must not be a prefix of one (100vhx).
  function viewportUnitAt(text, index) {
    const before = text[index - 1];
    if (isIdentifierCharacter(before) || before === "." || before === "#") {
      return null;
    }
    let cursor = index;
    if (text[cursor] === "+" || text[cursor] === "-") {
      cursor += 1;
    }
    let sawDigit = false;
    while (isDigit(text[cursor])) {
      cursor += 1;
      sawDigit = true;
    }
    if (text[cursor] === ".") {
      let fraction = cursor + 1;
      let sawFraction = false;
      while (isDigit(text[fraction])) {
        fraction += 1;
        sawFraction = true;
      }
      // 100.0 and .5 are numbers; 100. is not
      if (sawFraction) {
        cursor = fraction;
        sawDigit = true;
      }
    }
    if (!sawDigit) {
      return null;
    }
    if (text[cursor] === "e" || text[cursor] === "E") {
      let exponent = cursor + 1;
      if (text[exponent] === "+" || text[exponent] === "-") {
        exponent += 1;
      }
      let digits = exponent;
      while (isDigit(text[digits])) {
        digits += 1;
      }
      if (digits > exponent) {
        cursor = digits;
      }
    }
    for (const unit of UNITS) {
      const end = cursor + unit.length;
      if (text.slice(cursor, end).toLowerCase() !== unit) {
        continue;
      }
      if (isIdentifierCharacter(text[end])) {
        return null;
      }
      return {
        number: text.slice(index, cursor),
        unit: unit,
        variable: UNIT_VARIABLES[unit],
        end: end
      };
    }
    return null;
  }

  // The end of a var(--freezedry-…) this pass wrote, or index when one does
  // not start here. That prefix only: a page's own var(--x, 100vh) fallback is
  // a length the rewrite still has to reach.
  function ownVariableEndAt(text, index) {
    // Called at every index, so the slice is worth avoiding. Lowercase only,
    // like the comparison below: the text being matched is this pass's own.
    if (text[index] !== "v") {
      return index;
    }
    if (text.slice(index, index + OWN_VARIABLE.length) !== OWN_VARIABLE ||
      isIdentifierCharacter(text[index - 1])) {
      return index;
    }
    let depth = 0;
    let cursor = index + 3;
    while (cursor < text.length) {
      const opaqueEnd = opaqueTokenEnd(text, cursor);
      if (opaqueEnd > cursor) {
        cursor = opaqueEnd;
        continue;
      }
      if (text[cursor] === "(") {
        depth += 1;
      } else if (text[cursor] === ")") {
        depth -= 1;
        if (depth === 0) {
          return cursor + 1;
        }
      }
      cursor += 1;
    }
    return text.length;
  }

  // The end of the comment, string or url() token starting at index; index
  // itself when none starts there.
  function opaqueTokenEnd(text, index) {
    const character = text[index];
    if (character === "/" && text[index + 1] === "*") {
      const close = text.indexOf("*/", index + 2);
      return close < 0 ? text.length : close + 2;
    }
    if (character === "\"" || character === "'") {
      return stringTokenEnd(text, index);
    }
    if ((character === "u" || character === "U") &&
      text.slice(index, index + 4).toLowerCase() === "url(" &&
      !isIdentifierCharacter(text[index - 1])) {
      let cursor = index + 4;
      while (cursor < text.length && /\s/.test(text[cursor])) {
        cursor += 1;
      }
      if (text[cursor] === "\"" || text[cursor] === "'") {
        cursor = stringTokenEnd(text, cursor);
      }
      while (cursor < text.length) {
        if (text[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (text[cursor] === ")") {
          return cursor + 1;
        }
        cursor += 1;
      }
      return text.length;
    }
    return index;
  }

  function stringTokenEnd(text, index) {
    const quote = text[index];
    let cursor = index + 1;
    while (cursor < text.length) {
      const character = text[cursor];
      if (character === "\\") {
        cursor += 2;
        continue;
      }
      // An unterminated string ends at the newline rather than swallowing the
      // rest of the stylesheet.
      if (character === quote || character === "\n") {
        return cursor + 1;
      }
      cursor += 1;
    }
    return text.length;
  }

  function startsAtRule(statement) {
    return statement.replace(/^(?:\s|\/\*[\s\S]*?\*\/)*/, "").charAt(0) === "@";
  }

  function isDigit(character) {
    return character >= "0" && character <= "9";
  }

  function isIdentifierCharacter(character) {
    if (character === undefined) {
      return false;
    }
    return /[A-Za-z0-9_\-\\]/.test(character) || character.charCodeAt(0) >= 0x80;
  }

  return {
    VARIABLES: VARIABLES,
    hasViewportUnit: hasViewportUnit,
    rewrite: rewriteViewportUnits
  };
}());
