// Minimal, safe markdown for agent messages. It returns a tree of plain objects and never HTML,
// so the UI can build DOM with textContent only. Raw HTML in the source stays literal text.

const SAFE = ["http:", "https:"];
export function safeHref(u) {
  try { const x = new URL(u); return SAFE.includes(x.protocol) ? x.href : null; } catch { return null; }
}

const text = (v) => ({ t: "text", v });

// ---- LaTeX math (AGEN-102) ----
// Inline: $x$  \(x\)  and display $$x$$  \[x\]. The rules keep ordinary dollars out of it: "costs $5 and $10" is text. An opening $ must be followed by a
// non-space and not be glued to a word before it; the closing $ must follow a non-space and not be followed by a digit; digits-only content is a price.
// The result is a node; nothing here renders anything. Code spans and fences never reach this (they are parsed first).
export const MATH_MAX = 500, MATH_BLOCK_MAX = 5000;
const isSpace = (c) => c === undefined || /\s/.test(c);
function mathRaw(src, i) {
  if (src.startsWith("$$", i)) {
    const end = src.indexOf("$$", i + 2);
    if (end > i + 2 && end - i - 2 <= MATH_MAX && src.slice(i + 2, end).trim()) return { end: end + 2, tex: src.slice(i + 2, end).trim(), display: true };
    return null;
  }
  if (src.startsWith("\\(", i)) { const end = src.indexOf("\\)", i + 2); return end > i + 2 && end - i - 2 <= MATH_MAX && src.slice(i + 2, end).trim() ? { end: end + 2, tex: src.slice(i + 2, end).trim(), display: false } : null; }
  if (src.startsWith("\\[", i)) { const end = src.indexOf("\\]", i + 2); return end > i + 2 && end - i - 2 <= MATH_MAX && src.slice(i + 2, end).trim() ? { end: end + 2, tex: src.slice(i + 2, end).trim(), display: true } : null; }
  if (src[i] !== "$") return null;
  if (i > 0 && /[A-Za-z0-9]/.test(src[i - 1])) return null;                       // glued to a word: US$5
  if (isSpace(src[i + 1]) || src[i + 1] === "$") return null;                       // "$ 5", "$$" handled above
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === "\\") { j += 2; continue; }                                      // an escaped character, including \$
    if (src[j] === "$") break;
    j++;
  }
  if (j >= src.length) return null;
  const tex = src.slice(i + 1, j);
  if (!tex || tex.length > MATH_MAX || isSpace(tex[tex.length - 1]) || /^[\d\s.,]+$/.test(tex) || /[0-9]/.test(src[j + 1] ?? "")) return null;
  return { end: j + 1, tex, display: false };
}

// A formula never encloses a code span: `$a `b` c$` is text around a code span, not math that swallows it (code tokens are parsed first and stay whole).
function mathAt(src, i) {
  const m = mathRaw(src, i);
  return m && !m.tex.includes("`") ? m : null;
}

// A "*" right after "/" and not followed by a letter or digit is a glob ("refs/heads/*"), never an emphasis mark.
const globStar = (src, k) => src[k - 1] === "/" && !/[A-Za-z0-9]/.test(src[k + 1] ?? "");

export function parseInline(src, auto = true) {
  const out = [];
  let buf = "";
  const flush = () => { if (buf) { out.push(text(buf)); buf = ""; } };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1) { flush(); out.push({ t: "code", v: src.slice(i + 1, end) }); i = end + 1; continue; }
    }
    if (ch === "\\" && src[i + 1] === "\\") { buf += "\\\\"; i += 2; continue; }       // an escaped backslash: the second one must not open "\\(" or "\\["
    if (ch === "\\" && src[i + 1] === "$") { buf += "$"; i += 2; continue; }       // \$ is a literal dollar sign
    if (ch === "$" || ch === "\\") {
      const mt = mathAt(src, i);
      if (mt) { flush(); out.push({ t: "math", tex: mt.tex, display: mt.display, src: src.slice(i, mt.end) }); i = mt.end; continue; }
    }
    if (ch === "*" && src[i + 1] === "*") {
      const end = src.indexOf("**", i + 2);
      if (end > i + 2) { flush(); out.push({ t: "b", c: parseInline(src.slice(i + 2, end), auto) }); i = end + 2; continue; }
    }
    if (ch === "*" && src[i + 1] !== " " && src[i + 1] !== "*" && !globStar(src, i)) {
      let end = src.indexOf("*", i + 1);
      while (end > i && globStar(src, end)) end = src.indexOf("*", end + 1);   // "refs/heads/gl/*" is a path, not a closing mark
      if (end > i + 1 && src[end - 1] !== " ") { flush(); out.push({ t: "i", c: parseInline(src.slice(i + 1, end), auto) }); i = end + 1; continue; }
    }
    if (auto && (ch === "h" || ch === "H") && (i === 0 || !/[A-Za-z0-9]/.test(src[i - 1])) && /^https?:\/\//i.test(src.slice(i, i + 8))) {
      const m = /^https?:\/\/[^\s<>"'`]+/i.exec(src.slice(i));
      if (m) {
        // Trailing punctuation belongs to the sentence, not the link. A ")" stays only when the URL opened a matching "(".
        // Counted once and trimmed by index, so a long run of ")" is linear, not quadratic.
        let end = m[0].length, open = 0, close = 0;
        for (let k = 0; k < end; k++) { if (m[0][k] === "(") open++; else if (m[0][k] === ")") close++; }
        while (end > 0) {
          const last = m[0][end - 1];
          if (/[.,;:!?'"\]}]/.test(last)) end--;
          else if (last === ")" && close > open) { close--; end--; }
          else break;
        }
        const url = m[0].slice(0, end), href = safeHref(url);
        if (href) { flush(); out.push({ t: "a", href, c: [text(url)] }); i += end; continue; }
      }
    }
    if (auto && ch === "[") {
      const close = src.indexOf("](", i + 1);
      const paren = close > i ? src.indexOf(")", close + 2) : -1;
      if (close > i && paren > close) {
        const label = src.slice(i + 1, close), href = safeHref(src.slice(close + 2, paren).trim());
        if (href) { flush(); out.push({ t: "a", href, c: parseInline(label, false) }); i = paren + 1; continue; }
        flush(); out.push(text(label)); i = paren + 1; continue; // unsafe target: keep the label, drop the link
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes("-");
const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => parseInline(c.trim()));

function paragraph(lines) {
  const inl = [];
  lines.forEach((l, k) => { if (k) inl.push({ t: "br" }); inl.push(...parseInline(l)); });
  return { t: "p", inl };
}

export function parseMarkdown(src) {
  const lines = String(src).replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let para = [];
  const endPara = () => { if (para.length) { blocks.push(paragraph(para)); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = /^```\s*([\w+-]*)\s*$/.exec(line))) {
      endPara();
      const body = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++]);
      blocks.push({ t: "code", lang: m[1], text: body.join("\n") });
      continue;
    }
    if (!line.trim()) { endPara(); continue; }
    // block math: "$$ x $$" or "\\[ x \\]" on one line, or a "$$" / "\\[" line, the formula, and a closing line
    if ((m = /^\s*\$\$(.+)\$\$\s*$/.exec(line) || /^\s*\\\[(.+)\\\]\s*$/.exec(line)) && m[1].trim() && m[1].length <= MATH_BLOCK_MAX && !m[1].includes("`") && !/^\s*\$\$\s*$/.test(line)) {      // a formula never encloses a code span, here either
      endPara(); blocks.push({ t: "math", display: true, tex: m[1].trim(), src: line.trim() }); continue;
    }
    if (/^\s*(\$\$|\\\[)\s*$/.test(line)) {
      const closeRe = /^\s*\$\$\s*$/.test(line) ? /^\s*\$\$\s*$/ : /^\s*\\\]\s*$/;
      let k = i + 1, size = 0; const body = [];
      // a code fence ends the search: the opener is then plain text and the fence stays a fence
      while (k < lines.length && !closeRe.test(lines[k]) && !/^\s*```/.test(lines[k]) && body.length < 200 && size <= MATH_BLOCK_MAX) { body.push(lines[k]); size += lines[k].length + 1; k++; }
      if (k < lines.length && closeRe.test(lines[k]) && body.join("").trim() && !body.join("\n").includes("`") && size <= MATH_BLOCK_MAX) {      // a formula never encloses a code span, in the multi-line form either
        endPara(); blocks.push({ t: "math", display: true, tex: body.join("\n").trim(), src: [line.trim(), ...body, lines[k].trim()].join("\n") }); i = k; continue;
      }
    }
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) { endPara(); blocks.push({ t: "h", level: m[1].length, inl: parseInline(m[2]) }); continue; }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { endPara(); blocks.push({ t: "hr" }); continue; }
    if (/^\s*>/.test(line)) {
      endPara();
      const q = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
      i--;
      blocks.push({ t: "quote", blocks: parseMarkdown(q.join("\n")) });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      endPara();
      const head = cells(line), rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      i--;
      blocks.push({ t: "table", head, rows });
      continue;
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line), ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      endPara();
      const kind = ul ? "ul" : "ol", re = ul ? /^\s*[-*+]\s+(.*)$/ : /^\s*\d+[.)]\s+(.*)$/;
      const items = [];
      while (i < lines.length && (m = re.exec(lines[i]))) { items.push(parseInline(m[1])); i++; }
      i--;
      blocks.push({ t: kind, items });
      continue;
    }
    para.push(line);
  }
  endPara();
  return blocks;
}
