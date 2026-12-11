"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { HaloClient, HaloSync, mergeProperties, template } = require("../halo-sync.cjs");

test("Halo tags come from Obsidian properties and native inline hashtags", async () => {
  const fakeApp = { metadataCache: { getFileCache: () => ({ tags: [{ tag: "#日志/工作" }, { tag: "#生活" }] }) } };
  const sync = new HaloSync({ app: fakeApp, settings: {} }, {}, async () => "");
  const client = {
    base: "https://halo.example",
    all: async () => [{ metadata: { name: "tag-existing" }, spec: { displayName: "生活", slug: "life" } }],
    createTag: async (name) => {
      assert.equal(name, "日志/工作");
      return "obsidian-tag-created";
    },
  };
  const details = await sync.localProperties({ path: "note.md" }, { tags: ["生活"], haloCategories: [] }, {}, client, true);
  assert.deepEqual(details.meta.tags, ["tag-existing", "obsidian-tag:日志/工作"]);
  const final = await sync.materialize(details.meta, undefined, client);
  assert.deepEqual(final.tags, ["tag-existing", "obsidian-tag-created"]);
  const { changes, tagBindings } = sync.localChanges("post", details.meta, details, final.cover, final.tags);
  assert.deepEqual(changes.tags, ["生活"]);
  assert.equal(changes.haloTags, undefined);
  assert.equal(tagBindings["日志/工作"], "obsidian-tag-created");
});

test("a native tag gets a stable Halo ID and keeps its Obsidian spelling", async () => {
  let created;
  const requests = [];
  const client = new HaloClient({ haloUrl: "https://halo.example", haloToken: "fake-token" }, async (url, init) => {
    requests.push({ url, method: init.method });
    if (init.method === "GET") return created ? Response.json(created) : new Response(null, { status: 404 });
    created = JSON.parse(init.body);
    assert.equal(created.spec.displayName, "博客/记录");
    assert.match(created.spec.slug, /^博客-记录-[0-9a-f]+$/);
    return Response.json(created);
  });
  const id = await client.createTag("博客/记录");
  assert.equal(await client.createTag("博客/记录"), id);
  assert.equal(requests.filter(({ method }) => method === "POST").length, 1);
});

test("migrating an article retains its native tags and decodes legacy Halo tag IDs", async () => {
  const frontmatter = { tags: ["工作"], haloTags: ["tag-12345678"] };
  const plugin = {
    settings: { haloUrl: "https://halo.example", haloToken: "fake-token" },
    app: { fileManager: { processFrontMatter: async (_file, update) => update(frontmatter) } },
  };
  const sync = new HaloSync(plugin, {}, async () => "");
  sync.read = async () => ({ frontmatter: { ...frontmatter } });
  sync.taxonomy = async () => [{ id: "tag-12345678", nativeName: "生活" }];
  await sync.ensureNativeTags({});
  assert.deepEqual(frontmatter, { tags: ["工作", "生活"] });
});

test("pull combines a changed Halo cover with changed local tags", async () => {
  const before = { cover: "old", categories: ["category-a"], tags: ["tag-a"] };
  const remote = { ...before, cover: "new" };
  const local = { ...before, tags: ["tag-b"] };
  const merged = await mergeProperties(local, remote, before, () => assert.fail("unexpected conflict"));
  assert.deepEqual(merged, { cover: "new", categories: ["category-a"], tags: ["tag-b"] });
});

test("a cover edited on both sides requires a choice", async () => {
  const calls = [];
  const merged = await mergeProperties({ cover: "local" }, { cover: "online", categories: [], tags: [] },
    { cover: "before" }, (field, local, remote) => {
      calls.push([field, local, remote]);
      return remote;
    });
  assert.equal(merged.cover, "online");
  assert.deepEqual(calls, [["cover", "local", "online"]]);
});

test("empty selections clear tags while absent properties retain their remote values", async () => {
  const server = { cover: "old", categories: ["category-a"], tags: ["tag-a"] };
  const merged = await mergeProperties({ tags: [] }, server, server, () => assert.fail("unexpected conflict"));
  assert.deepEqual(merged, { ...server, tags: [] });
});

test("article settings use a PUT with the existing ID, version and content snapshots", async () => {
  const calls = [];
  const client = new HaloClient({ haloUrl: "https://halo.example", haloToken: "fake-token" }, async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return Response.json(JSON.parse(init.body));
  });
  const post = {
    metadata: { name: "post-existing", version: 8 },
    spec: { tags: ["tag-a"], owner: "author", headSnapshot: "head", releaseSnapshot: "release", publish: true },
  };
  await client.saveSettings(post);
  assert.deepEqual(calls, [{
    url: "https://halo.example/apis/content.halo.run/v1alpha1/posts/post-existing",
    method: "PUT", body: post,
  }]);
});

test("first publish saves a Beijing-time slug, recovers after a lost response, and numbers same-second posts", async (t) => {
  const midnightInBeijing = new Date("2026-12-31T16:00:05Z");
  t.mock.timers.enable({ apis: ["Date"], now: midnightInBeijing });
  const stored = new Map();
  const publishIds = [];
  const lookups = [];
  const settings = {};
  const sync = new HaloSync({
    settings,
    resolvePublishedPostName: (_file, frontmatter) => frontmatter.haloPostId,
    resolvePublishFlag: () => true,
    getCategories: () => [],
    normalizeVisibility: () => "PUBLIC",
    saveSettings: async () => {},
    addToPublishHistory: () => {},
  }, {}, async (raw) => `<p>${raw}</p>`);
  let loseResponse = true;
  Object.defineProperty(sync, "client", { value: {
    base: "https://halo.example",
    getPost: async (id) => stored.get(id)?.post,
    getContent: async (id) => stored.get(id)?.content,
    all: async (_path, { fieldSelector }) => {
      const slug = fieldSelector.slice("spec.slug=".length);
      lookups.push(slug);
      return [...stored.values()].map(({ post }) => post).filter((post) => post.spec.slug === slug);
    },
    writePost: async (post, content, create) => {
      assert.equal(create, true);
      assert.equal(stored.has(post.metadata.name), false);
      stored.set(post.metadata.name, { post, content });
      if (loseResponse) {
        loseResponse = false;
        throw new Error("Connection lost after POST");
      }
      return post;
    },
    publish: async (id) => {
      publishIds.push(id);
      stored.get(id).post.spec.publish = true;
    },
  } });
  sync.createPublishProgress = () => ({ step() {}, done() {}, fail() {} });
  sync.read = async (file) => ({ frontmatter: { ...file.frontmatter }, content: "正文" });
  sync.write = async (file, changes) => Object.assign(file.frontmatter, changes);

  const first = { basename: "中文标题", name: "中文标题.md", path: "中文标题.md", frontmatter: { slug: "" } };
  await assert.rejects(sync.publish(first), /Connection lost/);
  assert.equal(first.frontmatter.slug, "");
  t.mock.timers.setTime(midnightInBeijing.getTime() + 1000);
  await sync.publish(first);
  assert.equal(first.frontmatter.slug, "20270101000005");
  assert.equal(first.frontmatter.title, "中文标题");
  assert.equal(stored.size, 1);
  assert.deepEqual(lookups, ["20270101000005"]);

  t.mock.timers.setTime(midnightInBeijing.getTime());
  for (const suffix of [2, 3]) {
    const title = `同一秒的文章 ${suffix}`;
    const file = { basename: title, name: `${title}.md`, path: `${title}.md`, frontmatter: {} };
    await sync.publish(file);
    assert.equal(file.frontmatter.slug, `20270101000005-${suffix}`);
    assert.equal(stored.get(file.frontmatter.haloPostId).post.spec.slug, file.frontmatter.slug);
  }

  const explicit = { basename: "手填别名", name: "手填别名.md", path: "手填别名.md", frontmatter: { slug: "manual-slug" } };
  await sync.publish(explicit);
  assert.equal(explicit.frontmatter.slug, "manual-slug");
  assert.equal(stored.get(explicit.frontmatter.haloPostId).post.spec.slug, "manual-slug");
  assert.equal(publishIds.length, 4);
});

test("publishing revised content keeps the existing permalink even if the local slug is stale", async () => {
  const sync = new HaloSync({ settings: {} }, {}, async () => "<p>Revised</p>");
  sync.ui.confirm = async () => true;
  const current = {
    metadata: { name: "post-existing", version: 8 },
    spec: { title: "Original", slug: "current-permalink", categories: [], tags: [], headSnapshot: "head" },
  };
  const client = {
    base: "https://halo.example",
    getContent: async () => ({ raw: "Original", rawType: "markdown" }),
    writePost: async (post, content, create) => {
      assert.equal(create, false);
      assert.equal(post.metadata.name, current.metadata.name);
      assert.equal(post.metadata.version, 8);
      assert.equal(post.spec.headSnapshot, "head");
      assert.equal(post.spec.slug, current.spec.slug);
      assert.equal(content.raw, "Revised");
      return post;
    },
  };
  await sync.writeArticle({
    file: { basename: "Local note" }, frontmatter: { slug: "old-local-value" }, raw: "Revised",
    current, id: "post-existing", client, answers: new Map(), confirmedHeads: new Set(),
  });
});

test("cover upload uses Halo local storage and keeps the source bytes", async () => {
  const requests = [];
  const bytes = Uint8Array.of(1, 2, 3).buffer;
  const client = new HaloClient({ haloUrl: "https://halo.example", haloToken: "fake-token" }, async (url, init) => {
    requests.push(url);
    if (url.includes("/policies")) return Response.json({ total: 2, items: [
      { metadata: { name: "r2-gallery" }, spec: { templateName: "s3os" } },
      { metadata: { name: "default-policy" }, spec: { templateName: "local" } },
    ] });
    if (url.endsWith("/upload")) {
      assert.equal(init.body.get("policyName"), "default-policy");
      assert.deepEqual(new Uint8Array(await init.body.get("file").arrayBuffer()), new Uint8Array([1, 2, 3]));
      return Response.json({ status: { permalink: "/upload/cover.png" } });
    }
    return Response.json({ total: 0, items: [] });
  });
  const image = { file: { extension: "png" }, bytes, digest: "1234" };
  assert.equal(await client.uploadCover(image), "https://halo.example/upload/cover.png");
  assert.equal(await client.uploadCover(image), "https://halo.example/upload/cover.png");
  assert.equal(requests.filter((url) => url.endsWith("/upload")).length, 1);
  assert.deepEqual(new Uint8Array(bytes), new Uint8Array([1, 2, 3]));
  assert.equal(template.publish, false);
});


test("categories match case-insensitively and auto-create missing Halo categories on materialize", async () => {
  const sync = new HaloSync({ app: {}, settings: {} }, {}, async () => "");
  const existingOptions = [
    { id: "category-web", name: "Web安全", slug: "web-sec" },
  ];
  const resolved = sync.resolveTaxonomy(["web安全", "全新分类"], existingOptions, "categories");
  assert.deepEqual(resolved, ["category-web", "obsidian-category:全新分类"]);

  const created = [];
  const client = {
    createCategory: async (name) => {
      created.push(name);
      return "obsidian-category-new";
    },
    createTag: async (name) => "obsidian-tag-" + name,
  };
  const final = await sync.materialize(
    { cover: "", categories: resolved, tags: ["obsidian-tag:CTF"] },
    null,
    client
  );
  assert.deepEqual(created, ["全新分类"]);
  assert.deepEqual(final.categories, ["category-web", "obsidian-category-new"]);
  assert.deepEqual(final.tags, ["obsidian-tag-CTF"]);
});
