// Markdown section splitter for document review mode (#233).
//
// A document lens reviews one changed SECTION at a time: a heading, its body up
// to the next heading of any level, and the chain of parent headings it sits
// under (carried as context, not as part of the section). Findings cite
// `path:line` on an ADDED line, so each section also carries the added line
// numbers that fall inside it.
//
// The splitter follows CommonMark closely enough for the shapes specs and
// knowledge bases actually use: ATX and setext headings, YAML (---) and TOML
// (+++) front matter, backtick and tilde fences (whose `#` lines are code, not
// headings), indented code, and headings inside blockquotes and list items.
// It is not a full Markdown parser: HTML blocks, link reference definitions and
// lazy continuation lines inside lists are read as ordinary paragraph text.
//
// CommonJS so the same module can be required from an Actions github-script
// step as well as imported by the local runners. Pure: no filesystem access;
// file contents arrive through the `readFile` callback.

"use strict";

// ───────────────────────────── splitting ─────────────────────────────

const toLines = (text) => {
  const t = String(text ?? "").replace(/^\uFEFF/, "");
  if (t === "") return [];
  const lines = t.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop(); // a trailing newline ends the last line; it is not a new one
  return lines;
};

const expandTabs = (s) => s.replace(/^[ \t]+/, (lead) => lead.replace(/\t/g, "    "));
const indentOf = (s) => s.match(/^ */)[0].length;

/** `---`…`---`/`...` (YAML) or `+++`…`+++` (TOML), only when it opens on line 1 and closes. */
function findFrontMatter(lines) {
  const first = (lines[0] ?? "").trimEnd();
  const format = first === "---" ? "yaml" : first === "+++" ? "toml" : null;
  if (!format) return null;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i].trimEnd();
    if (format === "yaml" ? l === "---" || l === "..." : l === "+++") return { format, start: 1, end: i + 1 };
  }
  return null; // unterminated: not front matter, read the file as Markdown
}

const ATX = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_MARKER = /^( {0,3})([-*+]|\d{1,9}[.)])( {1,4}(?! )|[ \t]*$)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function atxText(raw) {
  let t = raw.trim();
  // A closing sequence is a run of # preceded by a space (or the whole content).
  t = /^#+$/.test(t) ? "" : t.replace(/[ \t]+#+[ \t]*$/, "");
  return t.trim();
}

/**
 * Split Markdown into sections.
 *
 * Returns { frontMatter: {format,start,end}|null, sections: [...] }, where each
 * section is { kind: "front_matter"|"preamble"|"section", level (0 for the
 * pseudo-sections), heading (null for them), headingLine, start, end,
 * container: null|"blockquote"|"list", parents: [{level, heading, line}] }.
 * Line numbers are 1-based and inclusive.
 */
function splitSections(text) {
  const lines = toLines(text);
  const frontMatter = findFrontMatter(lines);
  const bodyStart = frontMatter ? frontMatter.end : 0; // 0-based index of the first body line
  const found = []; // { level, heading, headingLine, start, container }

  let fence = null;       // { char, len, quote, listDepth }
  let para = null;        // { start, lines: [], ctx, container }
  let listCols = [];      // content columns of the open list items, at the current quote depth
  let quoteDepthPrev = 0;

  for (let i = bodyStart; i < lines.length; i++) {
    const lineNo = i + 1;
    // ── containers: blockquote markers, then list item columns ──
    let rest = expandTabs(lines[i]);
    let quote = 0;
    for (let m; (m = rest.match(/^ {0,3}>[ ]?/)); ) { rest = expandTabs(rest.slice(m[0].length)); quote++; }
    if (quote !== quoteDepthPrev) { listCols = []; quoteDepthPrev = quote; }
    const blank = rest.trim() === "";
    let inList = false;
    if (!blank) {
      const ind = indentOf(rest);
      while (listCols.length && ind < listCols.at(-1)) listCols.pop();
      if (listCols.length) { rest = rest.slice(listCols.at(-1)); inList = true; }
    } else if (listCols.length) inList = true;
    const container = quote ? "blockquote" : inList ? "list" : null;

    // ── inside a fence: only a matching closer (or leaving its container) ends it ──
    if (fence) {
      const left = quote < fence.quote || (fence.listDepth > 0 && !blank && listCols.length < fence.listDepth);
      if (!left) {
        const close = rest.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
        continue;
      }
      fence = null; // the container closed under it; fall through and read the line normally
    }

    const ctx = `${quote}:${listCols.length}`;
    if (blank) { para = null; continue; }

    // Indented code: four spaces (inside whatever container) that cannot continue a paragraph.
    if (indentOf(rest) >= 4 && !(para && para.ctx === ctx)) { para = null; continue; }

    const open = rest.match(FENCE_OPEN);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { char: open[1][0], len: open[1].length, quote, listDepth: listCols.length };
      para = null;
      continue;
    }

    const atx = rest.match(ATX);
    if (atx) {
      found.push({ level: atx[1].length, heading: atxText(atx[2]), headingLine: lineNo, start: lineNo, container });
      para = null;
      continue;
    }

    const setext = rest.match(SETEXT);
    if (setext && para && para.ctx === ctx) {
      found.push({
        level: setext[1][0] === "=" ? 1 : 2,
        heading: para.lines.join(" ").replace(/\s+/g, " ").trim(),
        headingLine: para.start, start: para.start, container: para.container,
      });
      para = null;
      continue;
    }

    if (THEMATIC.test(rest)) { para = null; continue; }

    const marker = rest.match(LIST_MARKER);
    if (marker) {
      // A list item opens a new container level; its content may itself be a heading.
      const width = marker[0].length || 1;
      const base = listCols.length ? listCols.at(-1) : 0;
      listCols.push(base + width);
      rest = rest.slice(marker[0].length);
      const inner = rest.match(ATX);
      if (inner) {
        found.push({ level: inner[1].length, heading: atxText(inner[2]), headingLine: lineNo, start: lineNo, container: quote ? "blockquote" : "list" });
        para = null;
        continue;
      }
      const innerFence = rest.match(FENCE_OPEN);
      if (innerFence && !(innerFence[1][0] === "`" && innerFence[2].includes("`"))) {
        fence = { char: innerFence[1][0], len: innerFence[1].length, quote, listDepth: listCols.length };
        para = null;
        continue;
      }
      // The item's text opens a paragraph inside the item: an underline indented
      // into the item makes it a setext heading, one at the margin does not.
      para = { start: lineNo, lines: [rest.trim()], ctx: `${quote}:${listCols.length}`, container: quote ? "blockquote" : "list" };
      continue;
    }

    if (para && para.ctx === ctx) para.lines.push(rest.trim());
    else para = { start: lineNo, lines: [rest.trim()], ctx, container };
  }

  // ── sections from headings ──
  const sections = [];
  if (frontMatter) {
    sections.push({ kind: "front_matter", level: 0, heading: null, headingLine: null, start: frontMatter.start, end: frontMatter.end, container: null, parents: [] });
  }
  const firstStart = found.length ? found[0].start : lines.length + 1;
  const preambleHasText = lines.slice(bodyStart, firstStart - 1).some((l) => l.trim() !== "");
  if (preambleHasText) {
    sections.push({ kind: "preamble", level: 0, heading: null, headingLine: null, start: bodyStart + 1, end: firstStart - 1, container: null, parents: [] });
  }
  const stack = [];
  found.forEach((h, k) => {
    while (stack.length && stack.at(-1).level >= h.level) stack.pop();
    const end = k + 1 < found.length ? found[k + 1].start - 1 : lines.length;
    sections.push({ kind: "section", level: h.level, heading: h.heading, headingLine: h.headingLine, start: h.start, end, container: h.container, parents: stack.map((p) => ({ ...p })) });
    stack.push({ level: h.level, heading: h.heading, line: h.headingLine });
  });
  return { frontMatter, sections };
}

// ───────────────────────────── diff parsing ─────────────────────────────

/** Decode one of git's C-quoted path strings ("caf\303\251.md"). */
function unquote(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== "\\") { bytes.push(...Buffer.from(c, "utf8")); continue; }
    const n = s[++i];
    if (/[0-7]/.test(n)) { bytes.push(parseInt(s.slice(i, i + 3), 8)); i += 2; continue; }
    bytes.push(({ n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, "\\": 92 })[n] ?? n.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

// The source/destination prefixes git can write. a/ b/ by default;
// diff.mnemonicPrefix uses i/ (index), w/ (worktree), c/ (commit) and o/
// (object), in either order with -R; --no-index uses 1/ 2/. diff.noprefix
// writes none, which is the pair ["", ""].
const PREFIX_PAIRS = [
  ["a/", "b/"], ["i/", "w/"], ["c/", "w/"], ["c/", "i/"], ["o/", "w/"], ["1/", "2/"],
  ["b/", "a/"], ["w/", "i/"], ["w/", "c/"], ["i/", "c/"], ["w/", "o/"], ["2/", "1/"],
];
const NO_PREFIX = ["", ""];

/** A path token from a ---/+++ line: quoted or not, /dev/null, minus this file's prefix. */
function diffPath(token, prefix = "") {
  let t = token.replace(/\t.*$/, "");
  if (t.startsWith('"') && t.endsWith('"')) t = unquote(t.slice(1, -1));
  if (t === "/dev/null") return null;
  return prefix && t.startsWith(prefix) ? t.slice(prefix.length) : t;
}

/**
 * The old and new paths of a `diff --git` header, and the prefix pair it uses:
 * { paths: [old, new], prefix: [src, dst] }. A pair whose stripped paths agree
 * wins; then equal unprefixed paths (diff.noprefix, which may itself start
 * "a/"); then, for a rename or copy, the first pair both sides carry.
 */
function headerPaths(rest) {
  const pick = (a, b) => {
    for (const p of PREFIX_PAIRS) if (a.startsWith(p[0]) && b.startsWith(p[1]) && a.slice(2) === b.slice(2)) return { paths: [a.slice(2), b.slice(2)], prefix: p };
    if (a === b) return { paths: [a, b], prefix: NO_PREFIX };
    return null;
  };
  // One side C-quoted: split at the quoted token's boundary, never at a space
  // inside the other, unquoted path ("a/a b.md" next to "b/caf\303\251.md").
  const Q = '"((?:[^"\\\\]|\\\\.)*)"';
  const lead = rest.match(new RegExp(`^${Q} (.*)$`));
  const tail = !lead && rest.match(new RegExp(`^(.*) ${Q}$`));
  if (lead || tail) {
    const side = (t) => (t.startsWith('"') && t.endsWith('"') && t.length > 1 ? unquote(t.slice(1, -1)) : t);
    const [a, b] = lead ? [unquote(lead[1]), side(lead[2])] : [tail[1], unquote(tail[2])];
    const same = pick(a, b);
    if (same) return same;
    const p = PREFIX_PAIRS.find(([s, d]) => a.startsWith(s) && b.startsWith(d)) ?? NO_PREFIX;
    return { paths: [a.slice(p[0].length), b.slice(p[1].length)], prefix: p };
  }
  // Unquoted paths may contain spaces; when old and new are the same path the
  // header is "<src>P <dst>P", which splits exactly in half.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " ") {
    const same = pick(rest.slice(0, half), rest.slice(half + 1));
    if (same) return same;
  }
  for (const p of PREFIX_PAIRS) {
    if (!rest.startsWith(p[0])) continue;
    const cut = rest.indexOf(` ${p[1]}`, p[0].length);
    if (cut !== -1) return { paths: [rest.slice(p[0].length, cut), rest.slice(cut + 1 + p[1].length)], prefix: p };
  }
  // No prefix and different paths: a noprefix rename. The rename lines that
  // follow carry the exact paths.
  const cut = rest.indexOf(" ");
  return { paths: cut === -1 ? [rest, rest] : [rest.slice(0, cut), rest.slice(cut + 1)], prefix: NO_PREFIX };
}

/**
 * Parse a unified `git diff` into per-file records:
 *   { path, oldPath, status: added|deleted|renamed|modified, binary,
 *     added: [new-file line numbers], removedAt: [new-file line each removal precedes],
 *     addedCount, removedCount, newLines: Map<lineNo, text> }
 * `newLines` holds every new-side line the hunks show (added and context), which
 * is what a partial section split is built from when the file is not on disk.
 */
function parseDiffFiles(diff) {
  const files = [];
  let f = null, oldLeft = 0, newLeft = 0, newNo = 0;
  const finish = () => { if (f) { f.removedAt = [...new Set(f.removedAt)]; files.push(f); } };
  // A diff saved by an editor or shell that writes a byte-order mark.
  for (const line of String(diff ?? "").replace(/^\uFEFF/, "").split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      // Inside a hunk body: the counts, not the prefix, say where it ends — an
      // added line whose text begins "++" renders as "+++…" and is content.
      if (line.startsWith("\\")) continue;
      const tag = line[0];
      const text = line.slice(1);
      if (tag === "+") { f.added.push(newNo); f.addedCount++; f.newLines.set(newNo, text); newNo++; newLeft--; }
      else if (tag === "-") { f.removedAt.push(newNo); f.removedCount++; oldLeft--; }
      else { f.newLines.set(newNo, text); newNo++; oldLeft--; newLeft--; }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      finish();
      const { paths: [a, b], prefix } = headerPaths(line.slice("diff --git ".length));
      f = { path: b, oldPath: a, prefix, status: "modified", binary: false, added: [], removedAt: [], addedCount: 0, removedCount: 0, newLines: new Map() };
      continue;
    }
    if (!f) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      oldLeft = hunk[2] == null ? 1 : Number(hunk[2]);
      newLeft = hunk[4] == null ? 1 : Number(hunk[4]);
      newNo = Number(hunk[3]);
      if (newLeft === 0) newNo++; // "+0,0": a removal at the top precedes new line 1
      continue;
    }
    if (line.startsWith("new file mode")) f.status = "added";
    else if (line.startsWith("deleted file mode")) f.status = "deleted";
    else if (line.startsWith("rename from ")) { f.status = "renamed"; f.oldPath = diffPath(line.slice(12)); }
    else if (line.startsWith("rename to ")) { f.status = "renamed"; f.path = diffPath(line.slice(10)); }
    else if (line.startsWith("copy from ")) { f.status = "copied"; f.oldPath = diffPath(line.slice(10)); }
    else if (line.startsWith("copy to ")) { f.status = "copied"; f.path = diffPath(line.slice(8)); }
    // The rename and copy lines carry exact, unprefixed paths; they win over ---/+++.
    else if (line.startsWith("--- ")) { const p = diffPath(line.slice(4), f.prefix[0]); if (p && f.status !== "renamed" && f.status !== "copied") f.oldPath = p; }
    else if (line.startsWith("+++ ")) { const p = diffPath(line.slice(4), f.prefix[1]); if (f.status === "renamed" || f.status === "copied") continue; if (p) f.path = p; else f.path = f.oldPath; }
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") f.binary = true;
  }
  finish();
  return files;
}

// ───────────────────────────── mapping ─────────────────────────────

/** Does the text on disk agree with every new-side line the diff shows? */
function agrees(lines, newLines) {
  // toLines drops a leading BOM from the file; drop it from the diff's line 1 too.
  const norm = (n, t) => (n === 1 ? t.replace(/^\uFEFF/, "") : t).replace(/\r$/, "");
  for (const [n, text] of newLines) {
    if (n < 1 || n > lines.length || norm(n, lines[n - 1]) !== norm(n, text)) return false;
  }
  return true;
}

/** Rebuild what the hunks show of the new file; unseen lines are blank. */
function fromHunks(newLines) {
  let max = 0; // a loop, not Math.max(...keys): a spread of 100k+ keys overflows the stack
  for (const n of newLines.keys()) if (n > max) max = n;
  const out = [];
  for (let n = 1; n <= max; n++) out.push(newLines.get(n) ?? "");
  return out.join("\n");
}

/**
 * The changed Markdown sections of a diff.
 *
 *   diff        a unified git diff
 *   readFile    (path) => the file's NEW text, or null when unavailable
 *   isDocument  (path) => whether this path is reviewed as a document
 *
 * Returns [{ path, oldPath, status, partial, sections: [section + { addedLines,
 * removedNear }] }]. `partial` is true when the file text was unavailable or
 * disagreed with the diff, so the split was built from the hunks alone. Only
 * sections with an added line or a removal are listed. `removedNear` is the
 * surviving line just before each removal — the line a finding about deleted
 * text should cite.
 */
function changedSections({ diff, readFile, isDocument }) {
  const out = [];
  for (const file of parseDiffFiles(diff)) {
    if (!file.path || !isDocument(file.path) || file.binary) continue;
    const record = { path: file.path, oldPath: file.oldPath, status: file.status, partial: false, sections: [] };
    out.push(record);
    if (file.status === "deleted") continue;
    let text = null;
    try { text = readFile(file.path); } catch { text = null; }
    if (typeof text !== "string" || !agrees(toLines(text), file.newLines)) {
      text = fromHunks(file.newLines);
      record.partial = true;
    }
    const { sections } = splitSections(text);
    const lastLine = toLines(text).length;
    const owner = (n) => sections.find((s) => n >= s.start && n <= s.end);
    const added = new Map(), removed = new Map();
    for (const n of file.added) { const s = owner(n); if (s) (added.get(s) ?? added.set(s, []).get(s)).push(n); }
    for (const at of file.removedAt) {
      const near = Math.min(Math.max(at - 1, 1), Math.max(lastLine, 1));
      const s = owner(near) ?? sections[0];
      if (s) (removed.get(s) ?? removed.set(s, []).get(s)).push(near);
    }
    if (!sections.length && file.removedAt.length) {
      // Every line removed but the file kept: no section survives to own the
      // removal, so record the file as emptied rather than drop it.
      record.sections.push({ kind: "emptied", level: 0, heading: null, headingLine: null, start: 1, end: 1, container: null, parents: [], addedLines: [], removedNear: [1] });
    }
    for (const s of sections) {
      if (!added.has(s) && !removed.has(s)) continue;
      record.sections.push({ ...s, addedLines: added.get(s) ?? [], removedNear: [...new Set(removed.get(s) ?? [])] });
    }
  }
  return out;
}

// ───────────────────────────── rendering ─────────────────────────────

const ranges = (nums) => {
  const out = [];
  for (const n of [...nums].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last && n === last[1] + 1) last[1] = n; else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
};

// File names come from the diff, so they are untrusted too: anything outside a
// conservative character set is rendered JSON-quoted rather than raw.
// Bare only when plainly a path; anything else (spaces included) is quoted, so
// an instruction-shaped file name reads as one string literal.
const safePath = (p) => (/^[A-Za-z0-9._\/-]{1,300}$/.test(p) ? p : JSON.stringify(p));

/**
 * A compact index of the changed sections for a lens prompt: location, level
 * and added lines only. Heading text is untrusted document content, so it is
 * NOT rendered here; it stays in the JSON file the lens reads through a tool.
 */
function renderSectionIndex(files) {
  const rows = [];
  for (const f of files) {
    if (f.status === "deleted") { rows.push(`- ${safePath(f.path)} (deleted)`); continue; }
    if (!f.sections.length) { rows.push(`- ${safePath(f.path)} (${f.status}; no changed sections)`); continue; }
    for (const s of f.sections) {
      const what = s.kind === "front_matter" ? "front matter" : s.kind === "preamble" ? "preamble" : s.kind === "emptied" ? "emptied" : `h${s.level}${s.container ? ` in ${s.container}` : ""}`;
      const bits = [what];
      if (s.addedLines.length) bits.push(`added ${ranges(s.addedLines)}`);
      if (s.removedNear.length) bits.push(`removal after ${ranges(s.removedNear)}`);
      rows.push(`- ${safePath(f.path)}:${s.start}-${s.end} (${bits.join(", ")})${f.partial ? " [partial: split from the diff hunks only]" : ""}`);
    }
  }
  return rows.length ? rows.join("\n") : "No changed Markdown sections.";
}

// ───────────────────────────── context providers ─────────────────────────────

/**
 * The interface source-context work plugs into (#234 existing work, #237
 * evidence). A provider is { name, forSection({ file, section }) => item[] };
 * each section gains `context[name]` = the provider's items. Items are data
 * for the lens (path, line, excerpt, why), never instructions. With no
 * provider attached, the evidence and existing-work lenses report "cannot
 * check" leads instead of guessing.
 */
function attachContext(files, providers) {
  for (const p of providers) {
    if (!p || typeof p.name !== "string" || !/^[a-z][a-z0-9_]*$/.test(p.name)) throw new Error("a context provider needs a snake_case name");
    if (typeof p.forSection !== "function") throw new Error(`context provider ${p.name} needs a forSection function`);
  }
  for (const file of files) {
    for (const section of file.sections) {
      section.context ??= {};
      for (const p of providers) {
        const items = p.forSection({ file, section });
        if (!Array.isArray(items)) throw new Error(`context provider ${p.name} must return an array`);
        section.context[p.name] = items;
      }
    }
  }
  return files;
}

module.exports = { splitSections, parseDiffFiles, headerPaths, diffPath, changedSections, renderSectionIndex, attachContext };
