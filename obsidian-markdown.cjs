"use strict";

const CALLOUT_LABELS = {
  note: "📝 笔记",
  abstract: "📋 摘要",
  summary: "📋 摘要",
  tldr: "📋 摘要",
  info: "ℹ️ 信息",
  todo: "☑️ 待办",
  tip: "💡 提示",
  hint: "💡 提示",
  important: "❗ 重要",
  success: "✅ 成功",
  check: "✅ 完成",
  done: "✅ 完成",
  question: "❓ 问题",
  help: "❓ 帮助",
  faq: "❓ 常见问题",
  warning: "⚠️ 警告",
  caution: "⚠️ 注意",
  attention: "⚠️ 注意",
  failure: "❌ 失败",
  fail: "❌ 失败",
  missing: "❌ 缺失",
  danger: "🚨 危险",
  error: "🚨 错误",
  bug: "🐛 缺陷",
  example: "📌 示例",
  quote: "💬 引用",
  cite: "💬 引用",
};

const TAG_ONLY_LINE_RE = /^\s*(?:#[\p{L}\p{M}\p{N}\p{Extended_Pictographic}_/\u200d\uFE0F-]+(?:\s+|$))+$/u;
const CALLOUT_HEADER_RE = /^(\s*>\s*)\[!([a-zA-Z0-9_-]+)\]([+-])?(?:\s+(.*))?$/;

function splitFencedCodeBlocks(markdown) {
  const lines = markdown.split("\n");
  const segments = [];
  let buffer = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flush = (isCode) => {
    if (buffer.length > 0) {
      segments.push({ isCode, text: buffer.join("\n") });
      buffer = [];
    }
  };

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (openMatch) {
        flush(false);
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        buffer.push(line);
        continue;
      }
      buffer.push(line);
    } else {
      buffer.push(line);
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        flush(true);
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  flush(inFence);
  return segments;
}

function transformInlineOutsideCode(text, transformFn) {
  let out = "";
  let i = 0;
  let plainStart = 0;

  while (i < text.length) {
    if (text[i] === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const delimiter = "`".repeat(ticks);
      const closeIdx = text.indexOf(delimiter, i + ticks);
      if (closeIdx !== -1) {
        if (i > plainStart) out += transformFn(text.slice(plainStart, i));
        out += text.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        plainStart = i;
        continue;
      }
    }
    i++;
  }

  if (plainStart < text.length) {
    out += transformFn(text.slice(plainStart));
  }
  return out;
}

function convertCallouts(text) {
  const lines = text.split("\n");
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(CALLOUT_HEADER_RE);
    if (!match) {
      out.push(lines[i]);
      continue;
    }

    const [, prefix, rawType, , customTitle] = match;
    const key = rawType.toLowerCase();
    const fallback = CALLOUT_LABELS[key] || `📌 ${rawType}`;
    const trimmedTitle = (customTitle || "").trim();

    // Collect contiguous blockquote lines belonging to this callout
    const bodyLines = [];
    let j = i + 1;
    while (j < lines.length && /^\s*>/.test(lines[j])) {
      bodyLines.push(lines[j]);
      j++;
    }
    const hasBodyContent = bodyLines.some((l) => l.replace(/^\s*>\s*/, "").trim().length > 0);

    if (!hasBodyContent && trimmedTitle) {
      // Header-only callouts (e.g., "> [!note]+ Section Title\n>") are used as section dividers in Obsidian.
      // Convert them to standard H2 headings so Halo renders clean hierarchy and Table of Contents.
      out.push(`## ${trimmedTitle}`);
    } else {
      const icon = fallback.split(" ")[0];
      const heading = trimmedTitle ? `${icon} ${trimmedTitle}` : fallback;
      out.push(`${prefix}**${heading}**`);
      for (const bl of bodyLines) out.push(bl);
    }
    i = j - 1;
  }

  return out.join("\n");
}

function stripStandaloneTagLines(text) {
  return text
    .split("\n")
    .filter((line) => !TAG_ONLY_LINE_RE.test(line))
    .join("\n");
}

function sanitizeFileName(name) {
  return String(name || "Halo 文章")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "Halo 文章";
}

function transformObsidianMarkdown(markdown, options = {}) {
  if (typeof markdown !== "string" || !markdown) return "";
  const resolveWikilink = typeof options.resolveWikilink === "function" ? options.resolveWikilink : null;
  const segments = splitFencedCodeBlocks(markdown.replace(/\r\n/g, "\n"));

  const transformed = segments.map((seg) => {
    if (seg.isCode) return seg.text;

    // 1. Strip Obsidian private comments %% ... %% (outside inline code)
    let text = transformInlineOutsideCode(seg.text, (chunk) =>
      chunk.replace(/%%[\s\S]*?%%/g, "")
    );

    // 2. Strip standalone #tag lines (already synced to Halo tags; avoids noise in body & excerpt)
    text = stripStandaloneTagLines(text);

    // 3. Convert Obsidian Callouts (header-only -> H2 heading; with body -> clean blockquote)
    text = convertCallouts(text);

    // 4. Convert non-embed Wikilinks [[Target#Heading|Alias]], Highlights ==text==, and clean auto screenshot alt text
    text = transformInlineOutsideCode(text, (chunk) => {
      let next = chunk.replace(/(?<!!)\[\[([^\[\]\n]+)\]\]/g, (_full, inner) => {
        const pipeIdx = inner.indexOf("|");
        const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
        const alias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : "";
        const hashIdx = rawTarget.indexOf("#");
        const noteTarget = (hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget).trim();
        const heading = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1).trim() : "";
        const display = alias || (noteTarget ? (heading ? `${noteTarget} > ${heading}` : noteTarget) : heading);

        if (resolveWikilink && noteTarget) {
          const url = resolveWikilink(noteTarget, heading);
          if (url) return `[${display}](${url})`;
        }
        return display;
      });

      next = next.replace(/==([^=\n](?:[^=\n]*?[^=\n])?)==/g, "<mark>$1</mark>");
      next = next.replace(/!\[(?:Pasted image|PixPin_)[^\]\n]*\]\(([^)\n]+)\)/gi, "![]($1)");
      return next;
    });

    return text;
  });

  const hasTrailingNewline = /\r?\n$/.test(markdown);
  const joined = transformed.join("\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n");
  return hasTrailingNewline ? joined : joined.replace(/\n+$/, "");
}

module.exports = {
  CALLOUT_LABELS,
  sanitizeFileName,
  transformObsidianMarkdown,
};
