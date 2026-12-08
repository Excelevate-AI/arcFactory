// The page's only script, in two sizes. Both are plain strings (no template-literal nesting: no backticks, no dollar-brace, no backslashes inside),
// carry no dependencies and are covered by a CSP hash. The page reads fully without either of them.

/** Copy buttons: put the command text on the clipboard. The command is always on the page as selectable text; this is a convenience only. */
const COPY = [
  'function copyText(text, done) {',
  '  var fallback = function () {',
  '    var t = document.createElement("textarea"); t.value = text; t.setAttribute("readonly", ""); t.className = "vh";',
  '    document.body.appendChild(t); t.select(); var ok = false;',
  '    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }',
  '    document.body.removeChild(t); done(ok);',
  '  };',
  '  if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(function () { done(true); }, fallback); } else { fallback(); }',
  '}',
  'document.addEventListener("click", function (ev) {',
  '  var b = ev.target && ev.target.closest ? ev.target.closest("button[data-copy-target]") : null;',
  '  if (!b) return;',
  '  var code = document.getElementById(b.getAttribute("data-copy-target"));',
  '  if (!code) return;',
  '  var say = document.getElementById("copy-status");',
  '  copyText(code.textContent, function (ok) {',
  '    if (say) say.textContent = ok ? "Copied. Now paste it into a terminal and run it yourself." : "Could not copy. Select the command text and copy it by hand.";',
  '  });',
  '});',
];

/** Live mode: an EventSource says "the log changed", the page fetches the fragment and swaps it, keeping what the reader had open and where they were. */
const LIVE = [
  'var statusEl = document.getElementById("live-status");',
  'var lastVersion = null, lastHtml = null, es = null, poll = null, busy = false;',
  'function setLive(on) {',
  '  if (!statusEl) return;',
  '  statusEl.setAttribute("data-state", on ? "live" : "paused");',
  '  statusEl.querySelector("span").textContent = on ? "Live: updates when the log changes" : "Paused: checking again every 3 seconds";',
  '}',
  'function swap(html) {',
  '  if (html === lastHtml) return;',
  '  lastHtml = html;',
  '  var t = document.createElement("template"); t.innerHTML = html;',
  '  var nm = t.content.querySelector("main"), nf = t.content.querySelector("footer");',
  '  var om = document.querySelector("main"), oldFooter = document.querySelector("body > footer");',
  '  if (!nm || !om) return;',
  '  var open = {}; var ds = om.querySelectorAll("details");',
  '  for (var i = 0; i < ds.length; i++) if (ds[i].open && ds[i].id) open[ds[i].id] = true;',
  '  var focusId = document.activeElement && om.contains(document.activeElement) ? document.activeElement.id : "";',
  '  var x = window.scrollX, y = window.scrollY;',
  '  var nds = nm.querySelectorAll("details");',
  '  for (var j = 0; j < nds.length; j++) if (open[nds[j].id]) nds[j].open = true;',
  '  om.replaceWith(nm);',
  '  if (nf && oldFooter) oldFooter.replaceWith(nf);',
  '  if (focusId) { var el = document.getElementById(focusId); if (el) el.focus({ preventScroll: true }); }',
  '  window.scrollTo(x, y);',
  '}',
  'function refresh() {',
  '  if (busy) return; busy = true;',
  '  fetch("/fragment", { credentials: "same-origin", cache: "no-store" }).then(function (r) {',
  '    if (!r.ok) throw new Error("status " + r.status);',
  '    return r.text();',
  '  }).then(function (html) { busy = false; swap(html); }).catch(function () { busy = false; setLive(false); });',
  '}',
  'function startPoll() { if (!poll) poll = setInterval(refresh, 3000); }',
  'function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }',
  'if (typeof EventSource === "undefined") { setLive(false); startPoll(); } else {',
  '  es = new EventSource("/events");',
  '  es.onmessage = function (m) { setLive(true); stopPoll(); if (m.data !== lastVersion) { lastVersion = m.data; refresh(); } };',
  '  es.onerror = function () { setLive(false); startPoll(); };',
  '}',
];

const wrap = (lines: readonly string[]): string => `(function () {\n"use strict";\n${lines.join('\n')}\n})();`;

export const STATIC_SCRIPT = wrap(COPY);
export const LIVE_SCRIPT = wrap([...COPY, ...LIVE]);
