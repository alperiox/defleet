import { test, expect } from "bun:test";
import { parseMarkdown, parseInline } from "../ui/markdown.js";

const types = (blocks: any[]) => blocks.map((b) => b.t);

test("headings, paragraphs, rules and blank-line separation", () => {
  const b = parseMarkdown("# Title\n\nfirst line\nsecond line\n\n---\n\n### Small");
  expect(types(b)).toEqual(["h", "p", "hr", "h"]);
  expect(b[0].level).toBe(1);
  expect(b[3].level).toBe(3);
  expect(b[1].inl.some((n: any) => n.t === "br")).toBe(true);
});

test("bullet and numbered lists, with inline formatting inside items", () => {
  const b = parseMarkdown("- one\n- **two**\n\n1. a\n2. b");
  expect(types(b)).toEqual(["ul", "ol"]);
  expect(b[0].items.length).toBe(2);
  expect(b[0].items[1][0]).toEqual({ t: "b", c: [{ t: "text", v: "two" }] });
  expect(b[1].items.length).toBe(2);
});

test("fenced code keeps its text verbatim, including markdown and html", () => {
  const b = parseMarkdown("```ts\nconst a = **x** <b>hi</b>;\n```");
  expect(b).toEqual([{ t: "code", lang: "ts", text: "const a = **x** <b>hi</b>;" }]);
});

test("an unclosed fence does not swallow the rest as formatting", () => {
  const b = parseMarkdown("```\nstill code");
  expect(b[0].t).toBe("code");
  expect(b[0].text).toBe("still code");
});

test("inline: bold, italic, code and links", () => {
  const n = parseInline("a **b** and *c* and `d` and [e](https://x.dev/p)");
  expect(n.map((x: any) => x.t)).toEqual(["text", "b", "text", "i", "text", "code", "text", "a"]);
  expect(n[7].href).toBe("https://x.dev/p");
});

test("only http and https links become links; javascript: and data: stay as plain text", () => {
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "vbscript:x", "JaVaScRiPt:alert(1)"]) {
    const n = parseInline(`[click](${bad})`);
    expect(n.some((x: any) => x.t === "a")).toBe(false);
    expect(JSON.stringify(n)).toContain("click");
  }
});

test("raw html is never interpreted: it comes back as literal text nodes", () => {
  const n = parseInline('<img src=x onerror=alert(1)> <script>x</script>');
  expect(n.every((x: any) => x.t === "text")).toBe(true);
  expect(n.map((x: any) => x.v).join("")).toContain("<img src=x onerror=alert(1)>");
});

test("blockquotes and tables", () => {
  const b = parseMarkdown("> quoted *text*\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |");
  expect(types(b)).toEqual(["quote", "table"]);
  expect(b[1].head.length).toBe(2);
  expect(b[1].rows.length).toBe(2);
});

test("lone asterisks, underscores in words and empty input do not break or loop", () => {
  expect(parseMarkdown("")).toEqual([]);
  expect(parseInline("2 * 3 = 6 and snake_case_name").map((x: any) => x.t ?? "").every((t: string) => t === "text")).toBe(true);
  const huge = "*".repeat(5000) + "[" .repeat(2000) + "`".repeat(3000);
  expect(() => parseMarkdown(huge)).not.toThrow();
});

// AGEN-100: a bare http(s) URL in a message is clickable, like a markdown link.
const anchors = (nodes: any[]): string[] => nodes.flatMap((x) => (x.t === "a" ? [x.href] : x.c ? anchors(x.c) : []));
const links = (s: string) => anchors(parseInline(s) as any[]);
test("bare http and https URLs become links; the label is the URL as written", () => {
  const n: any[] = parseInline("see https://hub.example.com/#/task/AGEN-1 now");
  expect(n.map((x) => x.t)).toEqual(["text", "a", "text"]);
  expect(n[1].href).toBe("https://hub.example.com/#/task/AGEN-1");
  expect(n[1].c[0].v).toBe("https://hub.example.com/#/task/AGEN-1");
  expect(links("http://127.0.0.1:8787/x?a=1&b=2")).toEqual(["http://127.0.0.1:8787/x?a=1&b=2"]);
});
test("trailing punctuation and closing brackets are not part of the link", () => {
  expect(links("(see https://a.dev/x).")).toEqual(["https://a.dev/x"]);
  expect(links("Done: https://a.dev/x, then https://b.dev/y!")).toEqual(["https://a.dev/x", "https://b.dev/y"]);
  expect(links("https://en.wikipedia.org/wiki/Foo_(bar)")).toEqual(["https://en.wikipedia.org/wiki/Foo_(bar)"]);
  expect(links("what about https://a.dev/x?")).toEqual(["https://a.dev/x"]);
});
test("URLs inside code spans and markdown links are not linked twice; other schemes stay plain text", () => {
  expect(links("`https://a.dev/x`")).toEqual([]);
  expect(links("[docs](https://a.dev/x)")).toEqual(["https://a.dev/x"]);
  expect(links("javascript:alert(1) and data:text/html,x and ftp://a.dev/x and mailto:a@b.c")).toEqual([]);
  expect(links("xhttps://a.dev/x")).toEqual([]);
});
test("autolinked URLs never carry markup: label is text, html around it stays literal", () => {
  const n: any[] = parseInline('<b>https://a.dev/x</b>"');
  expect(n.filter((x) => x.t === "a").length).toBe(1);
  expect(JSON.stringify(n)).not.toContain("<script");
  expect(links('https://a.dev/x"onmouseover="alert(1)')).toEqual(["https://a.dev/x"]);
});
test("a markdown link whose label is a URL does not nest a second link", () => {
  const n: any[] = parseInline("[https://a.dev](https://a.dev/x)");
  expect(n.length).toBe(1);
  expect(n[0].t).toBe("a");
  expect(JSON.stringify(n[0].c)).not.toContain('"t":"a"');
});

// AGEN-100 review (m4-codex): suppression must reach nested formatting, scheme match is case-insensitive, short hosts are valid, trimming is linear.
const hasNestedAnchor = (nodes: any[]): boolean => nodes.some((x) => x.t === "a" && JSON.stringify(x.c).includes('"t":"a"'));
test("no anchor inside an anchor, through bold, italic or a nested markdown link", () => {
  for (const s of ["[**https://a.dev**](https://b.dev)", "[*https://a.dev*](https://b.dev)", "[**_https://a.dev_**](https://b.dev)", "[x [y](https://c.dev)](https://b.dev)", "[a **b [c](https://c.dev)**](https://b.dev)"]) {
    const n = parseInline(s) as any[];
    expect(hasNestedAnchor(n)).toBe(false);
  }
  // formatting inside a label: exactly one link, to the markdown target
  for (const s of ["[**https://a.dev**](https://b.dev)", "[*https://a.dev*](https://b.dev)", "[**_https://a.dev_**](https://b.dev)"]) expect(links(s)).toEqual(["https://b.dev/"]);
});
test("scheme match is case-insensitive and any valid host is linked; safeHref decides", () => {
  expect(links("HTTPS://example.org/x")).toEqual(["https://example.org/x"]);
  expect(links("Http://Example.org")).toEqual(["http://example.org/"]);
  expect(links("http://a")).toEqual(["http://a/"]);
  expect(links("http://")).toEqual([]);
  expect(links("https://")).toEqual([]);
});
test("bold and italic around a URL still link it once", () => {
  expect(links("**https://a.dev/x**")).toEqual(["https://a.dev/x"]);
  expect(links("*https://a.dev/x*")).toEqual(["https://a.dev/x"]);
});
test("trailing-bracket trimming is linear in the URL length", () => {
  const time = (n: number) => { const s = "https://a.dev/" + "p".repeat(n) + ")".repeat(n); const t = performance.now(); parseInline(s); return performance.now() - t; };
  time(1000); // warm up
  const small = time(4000), big = time(64000);
  expect(big).toBeLessThan(100); // quadratic trimming took >100 ms at 32k per segment
  expect(big).toBeLessThan(small * 60 + 20);
});

// ---- AGEN-102: math and diagrams ----
const inline = (s: string) => parseInline(s).map((n: any) => (n.t === "math" ? ["math", n.tex, n.display] : n.t === "text" ? n.v : n.t));

test("inline and display math are recognised", () => {
  expect(inline("let $x^2$ be")).toEqual(["let ", ["math", "x^2", false], " be"]);
  expect(inline("a \\(b+c\\) d")).toEqual(["a ", ["math", "b+c", false], " d"]);
  expect(inline("$$a+b$$ inline")).toEqual([["math", "a+b", true], " inline"]);
  expect(inline("see \\[y\\] here")).toEqual(["see ", ["math", "y", true], " here"]);
  expect(inline("$\\frac{a}{b}$ and $\\sigma(z)_i$")).toEqual([["math", "\\frac{a}{b}", false], " and ", ["math", "\\sigma(z)_i", false]]);
  expect(inline("$a*b*c$ end")).toEqual([["math", "a*b*c", false], " end"]);            // the stars are math, not emphasis
});

test("ordinary dollars are never math: prices, glued words, spaces, escapes", () => {
  for (const s of ["costs $5 and $10 total", "price $5.00 and $10.50", "$5$", "US$5 or more", "$ 5 $", "$x $", "$$", "$x$5", "only $ one", "$100"]) {
    expect(parseInline(s).some((n: any) => n.t === "math")).toBe(false);
  }
  expect(inline("use \\$ and $a$")).toEqual(["use $ and ", ["math", "a", false]]);            // \$ is a literal dollar sign
  expect(inline("US$5 or $x$")).toEqual(["US$5 or ", ["math", "x", false]]);
});

test("code spans and fenced code are untouched, and mermaid fences stay code blocks the UI draws", () => {
  expect(inline("also `$x$` code")).toEqual(["also ", "code", " code"]);
  const b = parseMarkdown("```\n$x$ and $$y$$\n```\n\n```mermaid\nflowchart LR\n A --> B\n```");
  expect(b.map((x: any) => x.t)).toEqual(["code", "code"]); expect(b[0].text).toBe("$x$ and $$y$$"); expect(b[1].lang).toBe("mermaid");
  expect(b[1].text).toBe("flowchart LR\n A --> B");
});

test("block math: one line, fenced by $$ or \\[ \\], and an unterminated one is just text", () => {
  const b = parseMarkdown("before\n$$\nx = \\frac{a}{b}\n$$\nafter\n\n$$a+b$$\n\n\\[ y \\]\n\n$$\nunterminated\n\ntext");
  expect(b.map((x: any) => x.t)).toEqual(["p", "math", "p", "math", "math", "p", "p"]);
  expect(b[1]).toMatchObject({ display: true, tex: "x = \\frac{a}{b}" }); expect(b[3].tex).toBe("a+b"); expect(b[4].tex).toBe("y");
  expect(parseMarkdown("$$\nnever closed").map((x: any) => x.t)).toEqual(["p"]);
});

test("math has size limits", () => {
  expect(parseInline("$" + "x".repeat(600) + "$").some((n: any) => n.t === "math")).toBe(false);
  expect(parseMarkdown("$$" + "x".repeat(6000) + "$$").some((b: any) => b.t === "math")).toBe(false);
  expect(parseMarkdown("$$\n" + "x\n".repeat(300) + "$$").some((b: any) => b.t === "math")).toBe(false);
});

test("the parser never returns HTML: formula text and diagram source stay plain strings", () => {
  const b = parseMarkdown("$<img src=x onerror=alert(1)>$\n\n```mermaid\nflowchart LR\n A[\"<script>alert(1)</script>\"] --> B\n```");
  expect(JSON.stringify(b)).not.toMatch(/<\/?(?:p|div|span)>/);
  expect((b[0].inl[0] as any).tex).toBe("<img src=x onerror=alert(1)>");               // plain text for the renderer to hand to KaTeX, never to innerHTML
});

test("precedence: a formula never swallows a code span, a code fence ends a block-math search, and an escaped backslash does not open math", () => {
  // inline: the code span stays whole whichever way the dollars fall around it
  expect(inline("$a `b` c$ end")).toEqual(["$a ", "code", " c$ end"]);
  expect(inline("cost $5 `a$b` end")).toEqual(["cost $5 ", "code", " end"]);
  expect(inline("$$x `y` z$$")).toEqual(["$$x ", "code", " z$$"]);
  expect(inline("\\(a `b` c\\)")).toEqual(["\\(a ", "code", " c\\)"]);
  // block: "$$" ... fenced code ... "$$" is two plain paragraphs and a code block, not a formula that ate the code
  const b = parseMarkdown("$$\n```\ncode $x$\n```\n$$");
  expect(b.map((x: any) => x.t)).toEqual(["p", "code", "p"]); expect(b[1].text).toBe("code $x$");
  expect(parseMarkdown("\\[\nx\n```js\ny\n```\n\\]").map((x: any) => x.t)).toEqual(["p", "code", "p"]);
  expect(parseMarkdown("$$\nx\n$$").map((x: any) => x.t)).toEqual(["math"]);                       // and an ordinary block still is one
  // the one-line block forms obey the same rule: a code span inside makes it a paragraph with a code token
  for (const line of ["$$x `code` y$$", "\\[x `code` y\\]"]) { const blocks = parseMarkdown(line); expect(blocks.map((x: any) => x.t)).toEqual(["p"]); expect(blocks[0].inl.some((n: any) => n.t === "code" && n.v === "code")).toBe(true); }
  // and so does the multi-line form, with either delimiter: the lines stay text, the code span stays a code token
  for (const [open, close] of [["$$", "$$"], ["\\[", "\\]"]]) {
    const blocks = parseMarkdown(`${open}\nx \`code\` y\n${close}`);
    expect(blocks.some((x: any) => x.t === "math")).toBe(false);
    expect(blocks.flatMap((x: any) => x.inl ?? []).some((n: any) => n.t === "code" && n.v === "code")).toBe(true);
    expect(parseMarkdown(`${open}\nx + y\n${close}`).map((x: any) => x.t)).toEqual(["math"]);                       // the same block without code is still math
  }
  expect(parseMarkdown("$$x + y$$").map((x: any) => x.t)).toEqual(["math"]); expect(parseMarkdown("\\[x + y\\]").map((x: any) => x.t)).toEqual(["math"]);
  // escapes: "\\(" is an escaped backslash followed by a parenthesis, not a math opener
  expect(inline("\\\\(x\\\\)")).toEqual(["\\\\(x\\\\)"]);
  expect(inline("\\(x\\)")).toEqual([["math", "x", false]]);
  expect(inline("ok \\\\$y$")).toEqual(["ok \\\\", ["math", "y", false]]);                          // an escaped backslash, then a real formula
});

// AGEN-128: a literal "*" is not emphasis. Partition: after "/" (glob), before space, intraword, doubled, in a code span, bullet marker, real italic/bold.
const flat = (n: any[]): string => n.map((x) => (x.c ? flat(x.c) : x.v ?? "")).join("");
const hasType = (n: any[], t: string): boolean => n.some((x) => x.t === t || (x.c && hasType(x.c, t)));
test("two glob-style asterisks in one sentence stay literal text (the reported sentence)", () => {
  const s = "an agent may push only refs/heads/<its-own-name>/*. To allow (1) a shared branch or (2) refs/heads/gl/* for claude-manager, ask the owner.";
  const inl = parseInline(s);
  expect(hasType(inl, "i")).toBe(false);
  expect(flat(inl)).toBe(s);
  expect(flat(parseMarkdown(s)[0].inl)).toBe(s);
});
test("a lone or spaced asterisk stays literal", () => {
  for (const s of ["5 * 3 * 2", "glob a/* and done", "rate* of change", "a * b"]) {
    const inl = parseInline(s);
    expect(hasType(inl, "i")).toBe(false);
    expect(flat(inl)).toBe(s);
  }
});
test("real emphasis still works, also next to a glob", () => {
  expect(parseInline("*italic* text")[0]).toEqual({ t: "i", c: [{ t: "text", v: "italic" }] });
  expect(parseInline("**bold** text")[0]).toEqual({ t: "b", c: [{ t: "text", v: "bold" }] });
  expect(parseInline("*a**b*").length).toBeGreaterThan(0);
  const mixed = parseInline("push to src/* but *really* only there");
  expect(mixed.filter((x: any) => x.t === "i").length).toBe(1);
  expect(flat(mixed)).toBe("push to src/* but really only there");
  expect(hasType(parseInline("intra*word*emphasis"), "i")).toBe(true);
});
test("asterisks inside a code span and bullet markers are untouched", () => {
  expect(parseInline("`refs/heads/*` and `x/*`")).toEqual([{ t: "code", v: "refs/heads/*" }, { t: "text", v: " and " }, { t: "code", v: "x/*" }]);
  const b = parseMarkdown("* one refs/gl/*\n* two");
  expect(types(b)).toEqual(["ul"]);
  expect(b[0].items.length).toBe(2);
  expect(flat(b[0].items[0])).toBe("one refs/gl/*");
});
