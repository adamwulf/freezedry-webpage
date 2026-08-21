// Freeze-Dry Webpage — offscreen color-scheme watcher
//
// The toolbar icon must be dark on a light toolbar and white on a dark
// toolbar. Stable Chrome has no manifest support for per-theme action icons
// (`icon_variants` is canary-only behind a feature flag), and a service
// worker has no matchMedia. So this offscreen document observes
// prefers-color-scheme and reports it to the service worker, which swaps
// the action icon. The document outlives service-worker teardown, and each
// report re-wakes the worker, so live theme changes keep working.
//
// Chrome never renders offscreen documents, and in a non-rendered context
// the MediaQueryList "change" event does not fire — only reading `matches`
// gives a current value. So the event listener below is a fast path that
// only helps if Chrome fixes that, and the poll is what actually catches
// live OS theme changes. Reports are deduped, so the poll wakes the
// service worker only when the scheme really changed.

"use strict";

// Chrome can throttle timers in hidden documents, so a tick may arrive
// late; the swap still happens, just not instantly.
var POLL_INTERVAL_MS = 5000;

// null means "not reported yet", so the first check always reports.
var lastReportedDark = null;

function reportColorScheme() {
  // A fresh MediaQueryList per check: `matches` on a long-lived list could
  // be as stale as its never-firing change event.
  var dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (dark === lastReportedDark) {
    return;
  }
  lastReportedDark = dark;
  chrome.runtime
    .sendMessage({ command: "FD_COLOR_SCHEME", dark: dark })
    .catch(function () {
      // No listener received the report (for example, mid-reload). Forget
      // this value so the next poll tick retries instead of going silent.
      lastReportedDark = null;
    });
}

window
  .matchMedia("(prefers-color-scheme: dark)")
  .addEventListener("change", reportColorScheme);
setInterval(reportColorScheme, POLL_INTERVAL_MS);
reportColorScheme();
