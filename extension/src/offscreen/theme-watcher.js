// Freeze-Dry Webpage — offscreen color-scheme watcher
//
// The toolbar icon must be dark on a light toolbar and white on a dark
// toolbar. Stable Chrome has no manifest support for per-theme action icons
// (`icon_variants` is canary-only behind a feature flag), and a service
// worker has no matchMedia. So this offscreen document does one thing: it
// observes prefers-color-scheme and reports it to the service worker, which
// swaps the action icon. The document outlives service-worker teardown, and
// each report re-wakes the worker, so live theme changes keep working.

"use strict";

var darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function reportColorScheme() {
  chrome.runtime
    .sendMessage({ command: "FD_COLOR_SCHEME", dark: darkQuery.matches })
    .catch(function () {
      // No listener received the report (for example, mid-reload). The
      // icon keeps its last state; the next change event reports again.
    });
}

darkQuery.addEventListener("change", reportColorScheme);
reportColorScheme();
