// Diagrams and math in messages (AGEN-102). The parser (markdown.js) only marks where they are; this module draws them, lazily:
//  - mermaid and KaTeX are served by the hub itself (/vendor/...) and imported only when a message actually holds a diagram or a formula and it scrolls near the screen;
//  - the output is DOM built by the libraries (KaTeX) or an SVG that is parsed, reduced to an allowlist of elements, attributes and CSS properties, and imported node by node
//    (mermaid). Message text is never put into innerHTML. Mermaid runs with securityLevel "strict", and what may reach it is restricted first (see policyProblem).
// Both fall back to the plain source (a code block, or the formula text) when a library cannot load or cannot parse the input.

export const MERMAID_MAX_BYTES = 20_000, MERMAID_PER_MESSAGE = 20;
const CACHE_MAX = 300;

let versionsP = null, katexP = null, mermaidP = null;
const versions = () => (versionsP ??= fetch("/vendor/versions.json").then((r) => { if (!r.ok) throw new Error("vendor versions unavailable"); return r.json(); }).catch((e) => { versionsP = null; throw e; }));
function loadKatex() {
  return (katexP ??= (async () => {
    const v = await versions();
    const link = document.createElement("link"); link.rel = "stylesheet"; link.href = `/vendor/katex/${v.katex}/katex.min.css`; document.head.append(link);
    const mod = await import(`/vendor/katex/${v.katex}/katex.mjs`);
    return mod.default ?? mod;
  })().catch((e) => { katexP = null; throw e; }));
}
function loadMermaid() {
  return (mermaidP ??= (async () => {
    const v = await versions();
    const mod = await import(`/vendor/mermaid/${v.mermaid}/mermaid.esm.min.mjs`);
    return mod.default ?? mod;
  })().catch((e) => { mermaidP = null; throw e; }));
}

const lru = (map, key, value) => { map.delete(key); map.set(key, value); if (map.size > CACHE_MAX) map.delete(map.keys().next().value); };
const mathCache = new Map(), diagramCache = new Map(), inflight = new Map();

/** Numbers for tests and for noticing leaks: how many placeholders wait to be drawn, and how many real renders were done. */
export const richStats = { renders: 0, mathRenders: 0, get pending() { return pending.size; } };

// ---- lazy drawing: only what is near the screen, and only what is still on the page ----
const pending = new Set();                                          // placeholders registered with the observer and not yet drawn
let sweepTimer = 0;
const drop = (node) => { io?.unobserve(node); node._lazy = null; pending.delete(node); };
/** Chat views are rebuilt on every refresh. A placeholder that was removed with its message is unregistered here, so nothing offscreen stays observed forever. */
export function richSweep() { sweepTimer = 0; for (const n of [...pending]) if (!n.isConnected) drop(n); }
const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const f = e.target._lazy; drop(e.target);
    if (e.target.isConnected) f?.();                                 // work for a message that has gone is skipped
  }
}, { rootMargin: "1200px 0px" }) : null;
const lazy = (node, fn) => {
  node._lazy = fn; pending.add(node);
  if (io) io.observe(node); else queueMicrotask(() => { if (node.isConnected) fn(); drop(node); });
  if (!sweepTimer) sweepTimer = setTimeout(richSweep, 300);
};

const isDark = () => { const t = document.documentElement.getAttribute("data-theme"); return t ? t === "dark" : !!(window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches); };

// ---- math ----
/** A formula. The source text is the fallback and stays visible until KaTeX has drawn it (or forever if it cannot). */
export function mathNode(tex, display, src) {
  const node = document.createElement("span");
  node.className = "math" + (display ? " math-display" : "");
  node.textContent = src ?? tex;
  const key = (display ? "D" : "I") + tex, cached = mathCache.get(key);
  if (cached) { node.replaceChildren(cached.cloneNode(true)); node.classList.add("math-done"); return node; }
  lazy(node, async () => {
    try {
      const katex = await loadKatex();
      if (!node.isConnected) return;
      let holder = mathCache.get(key);
      if (!holder) {
        holder = document.createElement("span"); richStats.mathRenders++;
        // trust is off (no \href, \includegraphics, \url handlers); a formula KaTeX cannot parse shows as its own text instead of throwing.
        katex.render(tex, holder, { displayMode: !!display, throwOnError: false, trust: false, strict: "ignore", maxSize: 30, maxExpand: 1000, output: "htmlAndMathml" });
        lru(mathCache, key, holder);
      }
      node.replaceChildren(holder.cloneNode(true)); node.classList.add("math-done");
    } catch { /* the source text stays */ }
  });
  return node;
}

// ---- what may be handed to mermaid ----
// Mermaid measures its labels in a live scratch element, so the input is restricted BEFORE it sees it: only core diagram types, no init directives (they can loosen its
// own security settings), no click/link/callback statements, no URLs or styles that reach out. Anything else is shown as code, with the reason, and mermaid is not even loaded.
const DIAGRAMS = /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|stateDiagram-v2|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|mindmap|timeline|sankey|sankey-beta|xychart-beta)\b/;
export function policyProblem(source) {
  const lines = source.split(/\r?\n/);
  const first = lines.find((l) => l.trim() && !/^\s*%%(?!\{)/.test(l));
  if (!first || !DIAGRAMS.test(first.trim())) return "this diagram type is not drawn here";
  if (/%%\s*\{/.test(source)) return "init directives are not allowed";
  if (lines.some((l) => /^\s*(click|link|callback|href)\b/i.test(l))) return "click and link statements are not allowed";
  if (/(javascript|vbscript|data)\s*:|url\s*\(|@import|<\s*\/?\s*style|expression\s*\(/i.test(source)) return "scripts, URLs and style imports are not allowed";
  return null;
}
/** Labels in diagram source are text. Real HTML in them (an <img onerror=…>, a <b onmouseover=…>) is turned into harmless look-alike text before mermaid sees it, so it is
 * never parsed as markup even for an instant; <br> stays, because it is how labels break lines. Arrows (-->, <--, <|--) are not tags and are left alone. */
export function neutralizeHtml(source) {
  return source.replace(/<(?!br\s*\/?>)(?=[A-Za-z\/!?])/gi, "‹");
}

// ---- what comes back from mermaid ----
const SVG_ELEMENTS = new Set(("svg g defs marker path rect circle ellipse line polyline polygon text tspan textpath title desc style symbol use clippath lineargradient radialgradient stop pattern mask filter " +
  "fedropshadow fegaussianblur feoffset feblend feflood fecomposite femerge femergenode fecolormatrix a").split(" "));
const CSS_PROPS = new Set(("fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit opacity color " +
  "background background-color font font-family font-size font-weight font-style text-anchor text-align text-decoration dominant-baseline alignment-baseline line-height letter-spacing " +
  "display visibility overflow transform transform-origin transform-box marker marker-start marker-mid marker-end clip-path mask filter flood-color flood-opacity stop-color stop-opacity " +
  "padding padding-top padding-right padding-bottom padding-left margin width height max-width min-width border border-radius rx ry cx cy r x y white-space word-break").split(" "));
// Attributes are an explicit list too: geometry, presentation, marker/gradient/filter parameters, ids and classes, links (only to #ids), and data-/aria- annotations mermaid adds.
const SVG_ATTRS = new Set(("id class style transform viewbox preserveaspectratio xmlns xmlns:xlink xml:space width height x y x1 x2 y1 y2 cx cy r rx ry d points dx dy rotate textlength lengthadjust pathlength " +
  "fill fill-opacity fill-rule clip-rule stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit opacity color " +
  "font-family font-size font-weight font-style text-anchor text-decoration dominant-baseline alignment-baseline letter-spacing word-spacing writing-mode direction text-rendering shape-rendering vector-effect " +
  "marker-start marker-mid marker-end markerwidth markerheight markerunits refx refy orient clip-path clippathunits mask maskunits filter href xlink:href " +
  "offset stop-color stop-opacity gradientunits gradienttransform spreadmethod fx fy patterntransform patternunits patterncontentunits " +
  "stddeviation in in2 result mode values type operator k1 k2 k3 k4 flood-color flood-opacity display visibility overflow role name version").split(" "));
const attrAllowed = (name) => SVG_ATTRS.has(name) || name.startsWith("data-") || name.startsWith("aria-");
const BAD_CSS_VALUE = /url\s*\(\s*(?!["']?#)|expression\s*\(|javascript\s*:|vbscript\s*:|@import|behavior|-moz-binding|\\/i;
/** Keeps only declarations of allowlisted properties whose value reaches nothing outside the diagram. */
export function cleanDeclarations(text) {
  return text.split(";").map((d) => d.trim()).filter(Boolean).filter((d) => {
    const i = d.indexOf(":"); if (i < 1) return false;
    const prop = d.slice(0, i).trim().toLowerCase(), value = d.slice(i + 1).trim();
    return CSS_PROPS.has(prop) && value && !BAD_CSS_VALUE.test(value);
  }).join("; ");
}
const splitSelectors = (text) => { const out = []; let depth = 0, cur = ""; for (const ch of text) { if (ch === "(") depth++; if (ch === ")") depth--; if (ch === "," && depth === 0) { out.push(cur); cur = ""; } else cur += ch; } out.push(cur); return out.map((x) => x.trim()).filter(Boolean); };
/** A selector may only reach inside the diagram: it must start at the svg's own id, and may not use a sibling combinator (~ +), :has, :is, :where, :root or :host that could look outside it. */
export function selectorInScope(selector, rootId) {
  const sel = selector.trim(); if (!rootId || !sel.startsWith("#" + rootId)) return false;
  if (/^[\w-]/.test(sel.slice(rootId.length + 1))) return false;                  // "#d1x" is another id
  return !/[~+]|:has\(|:is\(|:where\(|:root|:host|\\|url\(|expression/i.test(sel);
}
/** A style element's text, rebuilt from its plain style rules only: no @import, @font-face, @keyframes, @media, no unknown property, no external url, and every selector scoped to the
 * diagram's own root id (`rootId`), so the styles of one diagram cannot restyle the page or another diagram. */
export function cleanStyleSheet(text, rootId) {
  if (typeof CSSStyleSheet !== "function" || !rootId) return "";                // no way to parse it or to scope it: drop the stylesheet, the diagram stays readable
  try {
    const sheet = new CSSStyleSheet(); sheet.replaceSync(text);
    const rules = [];
    for (const rule of sheet.cssRules) {
      if (rule.type !== 1) continue;
      const selectors = splitSelectors(rule.selectorText).filter((x) => selectorInScope(x, rootId));
      if (!selectors.length) continue;
      const decl = cleanDeclarations(rule.style.cssText.replace(/\n/g, " "));
      if (decl) rules.push(`${selectors.join(", ")}{${decl}}`);
    }
    return rules.join("\n");
  } catch { return ""; }
}

/** Takes the SVG text mermaid produced and returns a DOM node holding only allowlisted elements and attributes (or null). */
export function safeSvg(svgText) {
  const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return null;
  const clean = (el) => {
    for (const a of [...el.attributes]) {
      const name = a.name.toLowerCase(), v = a.value;
      if (!attrAllowed(name)) { el.removeAttribute(a.name); continue; }
      if (name === "href" || name === "xlink:href") { if (!v.trim().startsWith("#")) el.removeAttribute(a.name); continue; }
      if (name === "style") { const c = cleanDeclarations(v); if (c) el.setAttribute("style", c); else el.removeAttribute("style"); continue; }
      if (/javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i.test(v) || /url\s*\(\s*(?!["']?#)/i.test(v)) el.removeAttribute(a.name);
    }
  };
  for (const el of [root, ...root.querySelectorAll("*")]) {
    if (!SVG_ELEMENTS.has(el.localName.toLowerCase()) || (el.namespaceURI && el.namespaceURI !== "http://www.w3.org/2000/svg")) { if (el !== root) el.remove(); continue; }
    if (el.localName.toLowerCase() === "style") { const css = cleanStyleSheet(el.textContent, root.getAttribute("id")); if (css) el.textContent = css; else el.remove(); continue; }
    clean(el);
  }
  return document.importNode(root, true);
}

let cloneSeq = 0;
/** A copy of a drawn diagram for one place on the page. Mermaid's ids (the svg's own, markers, gradients) and every reference to them are renamed, so two copies of the same
 * diagram, and the enlarged view, never share an id: each keeps pointing at its own markers and its own style rules. */
export function instance(svg) {
  const copy = svg.cloneNode(true), ns = "r" + ++cloneSeq + "-";
  const ids = [...new Set([...(copy.id ? [copy.id] : []), ...[...copy.querySelectorAll("[id]")].map((e) => e.id)])].sort((a, b) => b.length - a.length);
  if (!ids.length) return copy;
  const rename = (text) => { let out = text; for (const id of ids) out = out.split("#" + id).join(`#${ns}${id}`).split(`[id="${id}"]`).join(`[id="${ns}${id}"]`); return out; };
  for (const el of [copy, ...copy.querySelectorAll("*")]) {
    if (el.id && ids.includes(el.id)) el.id = ns + el.id;
    for (const a of [...el.attributes]) if (a.name !== "id" && a.value.includes("#")) el.setAttribute(a.name, rename(a.value));
    if (el.localName === "style") el.textContent = rename(el.textContent);
  }
  return copy;
}

// ---- diagrams ----
let seq = 0;
const codeBlock = (text, note) => {
  const pre = document.createElement("pre"), code = document.createElement("code"); code.textContent = text; pre.append(code);
  if (!note) return pre;
  const wrap = document.createElement("div"), muted = document.createElement("div"); muted.className = "mermaid-note"; muted.textContent = note; wrap.append(pre, muted); return wrap;
};

function showResult(card, result, source) {
  const out = card.querySelector(".mermaid-out"), src = card.querySelector(".mermaid-src");
  card.dataset.theme = result.theme ?? "";
  if (result.error) {
    out.replaceChildren(codeBlock(source, "Could not draw the diagram: " + result.error));
    card.classList.add("mermaid-failed"); src.hidden = true;
    for (const b of card.querySelectorAll("[data-mermaid-toggle], [data-mermaid-zoom]")) b.hidden = true;
    return;
  }
  out.replaceChildren(instance(result.node)); card.classList.add("mermaid-done"); card.classList.remove("mermaid-failed");
  for (const b of card.querySelectorAll("[data-mermaid-toggle], [data-mermaid-zoom]")) b.hidden = false;
}

// Diagrams are drawn one at a time: mermaid measures text in a scratch element it adds to the page, and two renders at once (one of them failing) tear each other's down.
let drawing = Promise.resolve();
const oneAtATime = (fn) => { const run = drawing.then(fn, fn); drawing = run.catch(() => {}); return run; };

/** One real render per theme and source, however many cards ask for it: later askers wait for, or reuse, the same result. */
function renderOnce(key, source, dark) {
  const cached = diagramCache.get(key); if (cached) return Promise.resolve(cached);
  let p = inflight.get(key);
  if (!p) {
    p = oneAtATime(async () => {
      const id = "mmd" + (++seq);
      let result;
      try {
        const mermaid = await loadMermaid();
        mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default", flowchart: { htmlLabels: false }, htmlLabels: false, maxTextSize: MERMAID_MAX_BYTES, logLevel: "fatal" });
        const text = neutralizeHtml(source);
        await mermaid.parse(text);
        richStats.renders++;
        const { svg } = await mermaid.render(id, text);
        const node = safeSvg(svg);
        if (!node) throw new Error("the diagram could not be read");
        const vb = (node.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
        node.removeAttribute("style"); node.removeAttribute("width"); node.removeAttribute("height");
        if (vb.length === 4 && vb[2] > 0) { node.setAttribute("width", String(Math.round(vb[2]))); node.setAttribute("height", String(Math.round(vb[3]))); }
        node.classList.add("mermaid-svg");
        result = { node, theme: dark ? "dark" : "light" };
      } catch (e) {
        const lines = String((e && e.message) || e).split("\n").map((l) => l.trim()).filter(Boolean);       // mermaid: where it failed, a caret picture, and what it expected
        result = { error: (lines.length > 1 && !/^[-^]+$/.test(lines[lines.length - 1]) ? lines[0] + " " + lines[lines.length - 1] : lines[0] || "unknown error").slice(0, 240), theme: dark ? "dark" : "light" };
      } finally {
        document.getElementById("d" + id)?.remove();            // mermaid leaves its scratch element behind when it fails
      }
      lru(diagramCache, key, result);
      return result;
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}
async function drawDiagram(card, source) {
  if (!card.isConnected) return;                                // its message is gone: nothing to draw for
  const dark = isDark(), result = await renderOnce((dark ? "d" : "l") + source, source, dark);
  if (card.isConnected) showResult(card, result, source);
}

function enlarge(card) {
  const svg = card.querySelector(".mermaid-out svg"); if (!svg) return;
  const overlay = document.createElement("div"); overlay.className = "mermaid-overlay"; overlay.setAttribute("role", "dialog"); overlay.setAttribute("aria-modal", "true"); overlay.setAttribute("aria-label", "Diagram");
  const close = document.createElement("button"); close.type = "button"; close.className = "ghost mermaid-close"; close.textContent = "Close"; close.setAttribute("aria-label", "Close the diagram");
  const scroller = document.createElement("div"); scroller.className = "mermaid-big"; scroller.append(instance(svg));          // its own ids, so it never collides with the one in the chat
  overlay.append(close, scroller);
  const done = () => { overlay.remove(); document.removeEventListener("keydown", onKey, true); };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(); } };
  close.addEventListener("click", done); overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
  document.addEventListener("keydown", onKey, true); document.body.append(overlay); close.focus();
}

/** A mermaid fence. `budget.count` is how many diagrams the message already has. */
export function mermaidNode(source, budget = { count: 0 }) {
  if (new Blob([source]).size > MERMAID_MAX_BYTES) return codeBlock(source, "The diagram source is larger than 20 KB, so it is shown as code.");
  if (budget.count >= MERMAID_PER_MESSAGE) return codeBlock(source, `Only the first ${MERMAID_PER_MESSAGE} diagrams of a message are drawn.`);
  const problem = policyProblem(source);
  if (problem) return codeBlock(source, `Not drawn: ${problem}. Shown as code.`);
  budget.count++;
  const card = document.createElement("div"); card.className = "mermaid-card";
  const bar = document.createElement("div"); bar.className = "mermaid-bar";
  const btn = (label, attrs) => { const b = document.createElement("button"); b.type = "button"; b.className = "ghost"; b.textContent = label; for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v); return b; };
  const toggle = btn("Show source", { "data-mermaid-toggle": "" }), copy = btn("Copy", { "data-mermaid-copy": "" }), zoom = btn("Enlarge", { "data-mermaid-zoom": "" });
  const out = document.createElement("div"); out.className = "mermaid-out"; out.append(codeBlock(source));              // the source is the fallback until the drawing exists
  const src = document.createElement("pre"); src.className = "mermaid-src"; src.hidden = true; const code = document.createElement("code"); code.textContent = source; src.append(code);
  toggle.addEventListener("click", () => { src.hidden = !src.hidden; toggle.textContent = src.hidden ? "Show source" : "Hide source"; });
  copy.addEventListener("click", async () => { try { await navigator.clipboard.writeText(source); copy.textContent = "Copied"; } catch { copy.textContent = "Copy failed"; } setTimeout(() => { copy.textContent = "Copy"; }, 1500); });
  zoom.addEventListener("click", () => enlarge(card));
  out.addEventListener("click", (e) => { if (card.classList.contains("mermaid-done") && e.target.closest("svg")) enlarge(card); });
  toggle.hidden = zoom.hidden = true;
  bar.append(toggle, copy, zoom); card.append(bar, out, src);
  card.dataset.mermaid = "";
  card._source = source;
  const cached = diagramCache.get((isDark() ? "d" : "l") + source);
  if (cached) showResult(card, cached, source); else lazy(card, () => drawDiagram(card, source));
  return card;
}

/** Called when the theme changes: diagrams already drawn in the other theme are drawn again. */
export function redrawDiagrams(root = document) {
  const want = isDark() ? "dark" : "light";
  for (const card of root.querySelectorAll(".mermaid-card.mermaid-done")) if (card.dataset.theme !== want && card._source) drawDiagram(card, card._source);
}
