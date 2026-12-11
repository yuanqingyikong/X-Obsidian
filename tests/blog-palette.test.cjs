"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { blogSource, parsePalette, safePalette } = require("../blog-palette.cjs");

const exampleCss = [
  "body {",
  "--xhalo-base-color: var(--theme-color, #2289a0);",
  "--xhalo-accent: color-mix(in srgb, var(--xhalo-base-color) 50%, #000);",
  "--xhalo-soft: color-mix(in srgb, var(--xhalo-accent) 6%, var(--xhalo-surface));",
  "--xhalo-wash: #eaf8fb; --xhalo-line: #b8e1ea;",
  "--xhalo-ink: #444; --xhalo-muted: #6b6b6b;",
  "--xhalo-page-bg: #eee; --xhalo-surface: white;",
  "--xhalo-gold: #c9a45c; --xhalo-gold-text: #806125; --xhalo-action-text: white;",
  "--xhalo-selection: #f1e7d5; --xhalo-selection-ink: var(--xhalo-ink);",
  "}",
  ".dark body, body.dark { --xhalo-accent: #5cbad0; --xhalo-surface: #272b30; --xhalo-action-text: #21252b; }",
  'body[data-xhalo-palette="default"] { --xhalo-accent: #137186; }',
  '.dark body[data-xhalo-palette="default"], body.dark[data-xhalo-palette="default"] { --xhalo-accent: #6cc4d6; }',
].join("\n");

test("reads the active theme and its palette stylesheet from the configured domain", () => {
  const site = "https://blog.example";
  const html = "<meta content='#2289a0' name='theme-color'>"
    + "<link rel='stylesheet' href='https://other.example/themes/sakura/assets/xhalo/palette.css'>"
    + "<link href='/themes/theme-xhalo-sakura/assets/xhalo/palette.css?v=2' rel='stylesheet'>"
    + "<body data-xhalo-palette='default'>";
  assert.deepEqual(blogSource(html, site), {
    base: "#2289a0", css: site + "/themes/theme-xhalo-sakura/assets/xhalo/palette.css?v=2", usesDefault: true,
  });
  assert.throws(() => blogSource("<link rel='stylesheet' href='https://other.example/themes/sakura/assets/xhalo/palette.css'>", site));
});

test("keeps light and dark overrides independently", () => {
  const result = parsePalette(exampleCss, { usesDefault: true, base: "#2289a0" });
  assert.equal(result.light.accent, "#137186");
  assert.equal(result.dark.accent, "#6cc4d6");
  assert.equal(result.light.surface, "#ffffff");
  assert.equal(result.dark.surface, "#272b30");
});

test("recomputes derived colors when the configured blog base color changes", () => {
  const previous = parsePalette(exampleCss, { usesDefault: false, base: "#2088a0" });
  const next = parsePalette(exampleCss, { usesDefault: false, base: "#f47830" });
  assert.equal(previous.light.accent, "#104450");
  assert.equal(next.light.accent, "#7a3c18");
  assert.notEqual(previous.light.soft, next.light.soft);
});

test("untrusted declarations and cached values cannot be emitted as styles", () => {
  assert.throws(() => parsePalette(exampleCss.replace("--xhalo-surface: white", "--xhalo-surface: url(https://other.example/css)"), {}));
  const palette = parsePalette(exampleCss, {});
  palette.dark.surface = "red; background: url(https://other.example/css)";
  assert.equal(safePalette(palette), null);
});
