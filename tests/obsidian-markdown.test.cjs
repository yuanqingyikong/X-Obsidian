"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { sanitizeFileName, transformObsidianMarkdown } = require("../obsidian-markdown.cjs");

test("strips Obsidian private comments while preserving comments inside code blocks and inline code", () => {
  const input = [
    "公开段落 %%私有备注%% 继续",
    "",
    "%%",
    "多行私有思考",
    "不应发布到博客",
    "%%",
    "",
    "行内代码 `%%保留%%` 应该保留。",
    "",
    "```md",
    "%%代码块内的注释也保留%%",
    "```",
  ].join("\n");

  const output = transformObsidianMarkdown(input);
  assert.ok(!output.includes("私有备注"));
  assert.ok(!output.includes("多行私有思考"));
  assert.ok(output.includes("公开段落  继续"));
  assert.ok(output.includes("`%%保留%%`"));
  assert.ok(output.includes("%%代码块内的注释也保留%%"));
});

test("converts wikilinks to Halo internal links when published, and plain text otherwise", () => {
  const input = "参考 [[已发布文章|这篇教程]]、[[已发布文章#核心原理|原理]] 以及 [[私有笔记]]，还有 `[[代码里的双链]]`。";
  const output = transformObsidianMarkdown(input, {
    resolveWikilink: (target, heading) => {
      if (target === "已发布文章") {
        return heading ? `/archives/published-guide#${encodeURIComponent(heading)}` : "/archives/published-guide";
      }
      return null;
    },
  });

  assert.ok(output.includes("[这篇教程](/archives/published-guide)"));
  assert.ok(output.includes(`[原理](/archives/published-guide#${encodeURIComponent("核心原理")})`));
  assert.ok(output.includes("以及 私有笔记，"));
  assert.ok(!output.includes("[[私有笔记]]"));
  assert.ok(output.includes("`[[代码里的双链]]`"));
});

test("converts Obsidian callouts and highlights without touching code blocks", () => {
  const input = [
    "> [!tip] 实用建议",
    "> 这里有 ==重点内容== 需要强调。",
    "",
    "> [!warning]",
    "> 默认标题提示。",
    "",
    "```markdown",
    "> [!tip] 代码示例不转换",
    "==不转换==",
    "```",
  ].join("\n");

  const output = transformObsidianMarkdown(input);
  assert.ok(output.includes("> **💡 实用建议**"));
  assert.ok(output.includes("<mark>重点内容</mark>"));
  assert.ok(output.includes("> **⚠️ 警告**"));
  assert.ok(output.includes("> [!tip] 代码示例不转换"));
  assert.ok(output.includes("==不转换=="));
});

test("leaves standard markdown without Obsidian syntax unchanged", () => {
  const plain = "# 标题\n\n普通段落与 ![图片](https://cdn.example.com/a.png)";
  assert.equal(transformObsidianMarkdown(plain), plain);
});

test("sanitizeFileName removes illegal filesystem characters", () => {
  assert.equal(sanitizeFileName('Halo: 教程 / "第一篇"?'), "Halo 教程 第一篇");
  assert.equal(sanitizeFileName("   "), "Halo 文章");
});


test("strips standalone hashtag lines, converts header-only callouts to H2, and cleans pasted image alt text", () => {
  const input = [
    "#ctf #web #bugku #暴力破解",
    "",
    "> [!note]+ 题目基本信息",
    "> ",
    "",
    "- 题目名称：测试",
    "![Pasted image 20250717101113.png](https://img.cdn.i0v0.cn/a.png)",
    "",
    "```bash",
    "#not-a-tag-in-code",
    "```",
  ].join("\n");

  const output = transformObsidianMarkdown(input);
  assert.ok(!output.includes("#ctf"));
  assert.ok(output.includes("## 题目基本信息"));
  assert.ok(!output.includes("> **📝 题目基本信息**"));
  assert.ok(output.includes("![](https://img.cdn.i0v0.cn/a.png)"));
  assert.ok(output.includes("#not-a-tag-in-code"));
});
