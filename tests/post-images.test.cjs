"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { collectImages, preparePostImages, uploadToUpyun, verifyUpyun } = require("../post-images.cjs");
const { HaloSync } = require("../halo-sync.cjs");

let markdown;
test.before(async () => {
  markdown = (await import("marked")).marked;
});
const lexer = (source) => markdown.lexer(source);
const settings = {
  upyunBucket: "blog-pictures", upyunOperator: "test-user", upyunPassword: "mock",
  upyunDomain: "https://images.example", upyunPath: "/posts/",
};
const file = { name: "figure (1).png", path: "assets/figure (1).png", extension: "png" };
const bytes = Uint8Array.of(7, 8, 9).buffer;

test("finds Obsidian and Markdown images while preserving code and escaped syntax", () => {
  const note = [
    "![[Pasted image 20261210170541.png|240]]",
    '![说明](<assets/figure (1).png> "图注")',
    "> ![相同图片][photo] 和 \`![[not-an-image.png]]\`",
    "- ![[path/real.webp|标题]]",
    "",
    "\\![[escaped.png]]",
    "",
    "\`\`\`markdown",
    "![[Pasted image 20261210170541.png|240]]",
    '![说明](<assets/figure (1).png> "图注")',
    "\`\`\`",
    "",
    "[photo]: <assets/figure (1).png>",
  ].join("\n");
  const images = collectImages(note, lexer);
  assert.deepEqual(images.map(({ path }) => path), [
    "Pasted image 20261210170541.png", "assets/figure (1).png", "assets/figure (1).png", "path/real.webp",
  ]);
  assert.equal(images[0].alt, "Pasted image 20261210170541.png");
  assert.equal(images[1].title, "图注");
  for (const image of images) assert.equal(note.slice(image.offset, image.offset + image.raw.length), image.raw);
});

test("missing Upyun settings prevent a local-image publish before sending any bytes", async () => {
  await assert.rejects(preparePostImages("![[figure (1).png]]", {
    lexer, findFile: () => file, settings: {},
    readFile: () => assert.fail("must not read or upload until configured"),
  }), { needsUpyun: true });
});

test("creates stable Upyun URLs and rewrites only the outgoing Markdown", async () => {
  const note = "本地 ![[figure (1).png]]\n\n![说明](<assets/figure (1).png>)\n\n![线上](https://site.example/photo.png)";
  const calls = [];
  const result = await preparePostImages(note, {
    lexer, findFile: () => file, readFile: async () => bytes, settings,
    request: async (options) => { calls.push(options); return { status: 200 }; },
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/v0\.api\.upyun\.com\/blog-pictures\/posts\/post-[0-9a-f]{64}\.png$/);
  assert.equal(calls[0].contentType, "image/png");
  assert.equal(calls[0].headers["Content-Length"], "3");
  assert.equal(calls[0].body, bytes);
  assert.match(result, /!\[figure \(1\)\.png\]\(<https:\/\/images\.example\/posts\/post-[0-9a-f]{64}\.png>\)/);
  assert.match(result, /!\[说明\]\(<https:\/\/images\.example\/posts\/post-[0-9a-f]{64}\.png>\)/);
  assert.ok(result.includes("![线上](https://site.example/photo.png)"));
  assert.ok(note.includes("![[figure (1).png]]"));
});

test("asks the author to fix missing images or upload errors instead of sending broken links", async () => {
  await assert.rejects(preparePostImages("![[missing.png]]", {
    lexer, findFile: () => null, settings,
    request: () => assert.fail("must not upload any images from an unresolved article"),
  }), /找不到正文图片/);
  await assert.rejects(preparePostImages("![[figure (1).png]]", {
    lexer, findFile: () => file, settings, readFile: async () => bytes,
    request: async () => ({ status: 403 }),
  }), /没有上传成功.*HTTP 403/);
});

test("signs exactly the request path, date, and byte length for the Upyun REST endpoint", async () => {
  const date = "Thu, 10 Dec 2026 08:00:00 GMT";
  await uploadToUpyun(bytes, "webp", verifyUpyun(settings), async ({ url, headers, method, contentType }) => {
    const md5 = (text) => require("node:crypto").createHash("md5").update(text).digest("hex");
    const path = new URL(url).pathname;
    const signature = md5([method, path, date, "3", md5("mock")].join("&"));
    assert.equal(headers.Authorization, "UPYUN test-user:" + signature);
    assert.equal(headers.Date, date);
    assert.equal(contentType, "image/webp");
    return { status: 201 };
  }, date);
});

test("publishing local images can use Halo's editor storage without local Upyun credentials", async () => {
  const { HaloClient } = require("../halo-sync.cjs");
  const body = "![A photo](<figure (1).png>)";
  const uploaded = "https://images.example/posts/picture.png";
  const storage = "upyun-post-images";
  let uploads = 0;
  const client = new HaloClient({ haloUrl: "https://halo.example", haloToken: "test" }, async (url, init) => {
    if (url.endsWith("/configmaps/system")) {
      return Response.json({ data: { attachment: JSON.stringify({ console: { policyName: storage } }) } });
    }
    if (url.includes("/attachments?")) return Response.json({ total: 0, items: [] });
    assert.match(url, /\/attachments\/upload$/);
    assert.equal(init.method, "POST");
    assert.equal(init.body.get("policyName"), storage);
    const attachment = init.body.get("file");
    assert.match(attachment.name, /^obsidian-post-[0-9a-f]{64}\.png$/);
    assert.equal(attachment.type, "image/png");
    assert.deepEqual(new Uint8Array(await attachment.arrayBuffer()), new Uint8Array(bytes));
    uploads++;
    return Response.json({ status: { permalink: uploaded } });
  });
  const rendered = await preparePostImages(body, {
    lexer: markdown.lexer.bind(markdown),
    findFile: () => ({ path: "figure (1).png", name: "figure (1).png", extension: "png" }),
    readFile: async () => bytes,
    settings: {},
    request: () => assert.fail("The upload should use Halo."),
    resolveUpload: () => client.postImageUploader(),
  });
  assert.equal(rendered, "![A photo](<" + uploaded + ">)");
  assert.equal(uploads, 1);
});

test("publishing the imported article sends rendered Upyun images to the original article ID", async () => {
  class TFile {
    constructor(path) {
      this.path = path;
      this.name = path.split("/").at(-1);
      this.basename = this.name.replace(/\.[^.]+$/, "");
      this.extension = this.name.split(".").at(-1);
    }
  }
  const note = new TFile("收集箱/测试文章.md");
  const original = new TFile("附件/Pasted image 20261210170541.png");
  const raw = "原文\n\n![[Pasted image 20261210170541.png]]";
  const frontmatter = { haloPostId: "post-original", title: "测试文章", publish: false };
  const originalPost = {
    metadata: { name: "post-original", version: 4 },
    spec: { title: "测试文章", slug: "original-slug", categories: [], tags: [], publish: false, headSnapshot: "head" },
  };
  const plugin = {
    settings: { ...settings, publishHistory: [] },
    app: {
      vault: { read: async () => raw, readBinary: async (file) => { assert.equal(file, original); return bytes; } },
      metadataCache: { getFileCache: () => null, getFirstLinkpathDest: (value) => value === original.name ? original : null },
      fileManager: { processFrontMatter: async (_file, update) => update(frontmatter) },
    },
    parseFrontmatter: (raw) => ({ frontmatter: { ...frontmatter }, content: raw }),
    resolvePublishedPostName: async (_file, props) => props.haloPostId,
    resolvePublishFlag: (props) => props.publish, saveSettings: async () => {}, addToPublishHistory: () => {},
  };
  const sync = new HaloSync(plugin, { TFile, Notice: class {}, requestUrl: async () => ({ status: 200 }) }, markdown);
  sync.ui.confirm = async () => true;
  let changes;
  Object.defineProperty(sync, "client", { value: {
    base: "https://halo.example", getPost: async () => originalPost, getContent: async () => ({ raw }),
    writePost: async (post, content, creating) => {
      assert.equal(creating, false);
      assert.equal(post.metadata.name, originalPost.metadata.name);
      changes = content;
      return post;
    },
  } });
  await sync.publish(note);
  assert.match(changes.raw, /https:\/\/images\.example\/posts\/post-[0-9a-f]{64}\.png/);
  assert.match(changes.content, /<img src="https:\/\/images\.example\/posts\//);
  assert.equal(await plugin.app.vault.read(note), raw);
});
