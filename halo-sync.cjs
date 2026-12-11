"use strict";

const { createHash, randomUUID } = require("node:crypto");
const posix = require("node:path").posix;
const { BlogPalette } = require("./blog-palette.cjs");
const { preparePostImages } = require("./post-images.cjs");
const { sanitizeFileName, transformObsidianMarkdown } = require("./obsidian-markdown.cjs");

const posts = "/apis/content.halo.run/v1alpha1/posts";
const consolePosts = "/apis/api.console.halo.run/v1alpha1/posts";
const attachments = "/apis/api.console.halo.run/v1alpha1/attachments";
const policies = "/apis/storage.halo.run/v1alpha1/policies";
const tagApi = "/apis/content.halo.run/v1alpha1/tags";
const categoryApi = "/apis/content.halo.run/v1alpha1/categories";
const pendingTag = "obsidian-tag:";
const pendingCategory = "obsidian-category:";
const noteAnnotation = "x-obsidian.io/note-id";
const mime = {
  avif: "image/avif", bmp: "image/bmp", gif: "image/gif", ico: "image/x-icon",
  jpeg: "image/jpeg", jpg: "image/jpeg", png: "image/png", webp: "image/webp",
};
const labels = { cover: "封面", categories: "分类", tags: "标签" };
const fields = Object.keys(labels);
const template = {
  haloTemplate: 1, title: "", slug: "", publish: false,
  haloCover: "", haloCoverFile: "", haloCategories: [], tags: [],
};
const haloKeys = ["haloCover", "haloCoverFile", "haloCategories", "haloTags"];
const managedKeys = [...haloKeys, "tags"];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const list = (value) => [...new Set((Array.isArray(value) ? value : [value])
  .filter((entry) => typeof entry === "string" && entry.trim())
  .map((entry) => entry.trim()))];
const comparable = (value) => JSON.stringify(Array.isArray(value) ? [...value].sort() : value);
const equal = (a, b) => comparable(a) === comparable(b);
const webCover = (value) => /^(https?:\/\/|\/)/i.test(value);

const postSlugClock = new Intl.DateTimeFormat("en", {
  timeZone: "Asia/Shanghai", calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

async function availablePostSlug(client, id, requestedSlug, startedAt) {
  let base = requestedSlug;
  if (!base) {
    const parts = Object.fromEntries(postSlugClock.formatToParts(startedAt).map(({ type, value }) => [type, value]));
    base = [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second].join("");
  }
  for (let suffix = 1; ; suffix++) {
    const slug = suffix === 1 ? base : `${base}-${suffix}`;
    const matches = await client.all(posts, { fieldSelector: "spec.slug=" + slug });
    if (!matches.some((item) => item.spec.slug === slug && item.metadata.name !== id && !item.spec.deleted)) return slug;
    if (requestedSlug) throw new Error("Halo 已有相同别名的文章。请先使用「关联 Halo 文章」，或更换别名。");
  }
}

function nativeTagName(value) {
  const name = String(value).trim().replace(/^#+/, "").normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}_/\u200d\uFE0F-]+/gu, "-")
    .replace(/^[-/]+|[-/]+$/g, "").replace(/\/+/g, "/");
  return /^\p{N}+$/u.test(name) ? "tag-" + name : name;
}

function uniqueTags(values) {
  const seen = new Set();
  return values.map(nativeTagName).filter((name) => {
    const key = name.toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function nativeTagCatalog(items) {
  const seen = new Set();
  return [...items].sort((a, b) => a.id.localeCompare(b.id)).map((item) => {
    const name = nativeTagName(item.name);
    const slug = nativeTagName(item.slug || "");
    const suffix = hash(item.id).slice(0, 10);
    const nativeName = [name, slug, (name || "tag") + "-" + suffix]
      .find((candidate) => candidate && !seen.has(candidate.toLowerCase()));
    seen.add(nativeName.toLowerCase());
    return { ...item, nativeName };
  });
}

function tagToken(name, catalog, bindings) {
  return catalog.find(({ nativeName }) => nativeName.toLowerCase() === name.toLowerCase())?.id
    || catalog.find(({ id }) => id === bindings?.[name.toLowerCase()])?.id
    || pendingTag + name;
}

function tagLabel(value, catalog) {
  if (value.startsWith(pendingTag)) return value.slice(pendingTag.length);
  return catalog.find(({ id }) => id === value)?.nativeName;
}

function categoryLabel(value, catalog) {
  if (value.startsWith(pendingCategory)) return value.slice(pendingCategory.length);
  return catalog.find(({ id }) => id === value)?.name;
}

class Cancelled extends Error {}

class HaloApiError extends Error {
  constructor(status, method) {
    super(["Halo 请求失败", method, "(HTTP " + status + ")",
      status === 403 ? "请检查个人令牌的文章或附件管理权限。" : ""].filter(Boolean).join(" "));
    this.status = status;
  }
}

function httpUrl(value, base) {
  if (!value) return "";
  const url = new URL(String(value), base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("封面需要使用 HTTP 或 HTTPS 图片地址。");
  }
  return url.href;
}

function remoteProperties(post, base) {
  return {
    cover: httpUrl(post.spec.cover, base),
    categories: list(post.spec.categories),
    tags: list(post.spec.tags),
  };
}

// Each field uses its own baseline. An absent local field never erases a remote value.
async function mergeProperties(local, remote, baseline, resolveConflict) {
  const merged = {};
  for (const field of fields) {
    const localValue = local[field];
    const remoteValue = remote[field];
    const previous = baseline?.[field];
    if (localValue === undefined || equal(localValue, remoteValue) || equal(localValue, previous)) {
      merged[field] = remoteValue;
    } else if (equal(previous, remoteValue)) {
      merged[field] = localValue;
    } else {
      merged[field] = await resolveConflict(field, localValue, remoteValue);
    }
  }
  return merged;
}

async function retryVersionConflict(operation) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (error.status !== 409 || attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 160));
    }
  }
}

class HaloClient {
  constructor(settings, transport = globalThis.fetch.bind(globalThis)) {
    this.base = httpUrl(settings.haloUrl).replace(/\/$/, "");
    this.token = settings.haloToken?.trim();
    if (!this.base || !this.token) throw new Error("请先填写 Halo 博客地址和访问令牌。");
    const url = new URL(this.base);
    if (url.pathname !== "/" || url.search || url.hash) {
      throw new Error("Halo 博客地址应填写站点根地址。");
    }
    this.transport = transport;
    this.coverUploads = new Map();
    this.editorPolicy = undefined;
  }

  async request(path, { method = "GET", json, body, missing = false } = {}) {
    const headers = { Authorization: "Bearer " + this.token, Accept: "application/json" };
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    }
    const response = await this.transport(this.base + path, {
      method, headers, body, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404 && missing) return null;
    if (!response.ok) throw new HaloApiError(response.status, method);
    return response.status === 204 ? null : response.json();
  }

  async all(path, query = {}) {
    const items = [];
    const size = 100;
    for (let page = 1; ; page++) {
      const options = new URLSearchParams({ ...query, page: String(page), size: String(size) });
      const result = await this.request(path + "?" + options);
      items.push(...result.items);
      if (result.hasNext === false || result.items.length < size || items.length >= result.total) return items;
    }
  }

  async search(path, keyword, page = 1) {
    const size = 25;
    const query = new URLSearchParams({ keyword, page: String(page), size: String(size) });
    const result = await this.request(path + "?" + query);
    return { items: result.items, more: result.hasNext ?? (page * size < result.total) };
  }

  getPost(id, missing = false) {
    return this.request(posts + "/" + encodeURIComponent(id), { missing });
  }

  getContent(id, missing = false) {
    return this.request(consolePosts + "/" + encodeURIComponent(id) + "/head-content", { missing });
  }

  saveSettings(post) {
    return this.request(posts + "/" + encodeURIComponent(post.metadata.name), { method: "PUT", json: post });
  }

  writePost(post, content, create) {
    const path = create ? consolePosts : consolePosts + "/" + encodeURIComponent(post.metadata.name);
    return this.request(path, { method: create ? "POST" : "PUT", json: { post, content } });
  }

  publish(id) {
    return this.request(consolePosts + "/" + encodeURIComponent(id) + "/publish", { method: "PUT" });
  }

  async createTag(name) {
    const fingerprint = hash(name.toLowerCase()).slice(0, 24);
    const id = "obsidian-tag-" + fingerprint;
    const route = tagApi + "/" + id;
    const previous = await this.request(route, { missing: true });
    if (previous) return previous.metadata.name;
    // Halo slugs are URL components. Nested Obsidian tags keep their full display name.
    const slug = name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "").slice(0, 36).replace(/-+$/, "");
    const json = {
      apiVersion: "content.halo.run/v1alpha1", kind: "Tag",
      metadata: { name: id },
      spec: { displayName: name, slug: (slug || "tag") + "-" + fingerprint.slice(0, 12) },
    };
    try {
      return (await this.request(tagApi, { method: "POST", json })).metadata.name;
    } catch (error) {
      if (error.status === 409) {
        const concurrent = await this.request(route, { missing: true });
        if (concurrent) return concurrent.metadata.name;
      }
      throw error;
    }
  }

  async createCategory(name) {
    const fingerprint = hash(name.toLowerCase()).slice(0, 24);
    const id = "obsidian-category-" + fingerprint;
    const route = categoryApi + "/" + id;
    const previous = await this.request(route, { missing: true });
    if (previous) return previous.metadata.name;
    const slug = name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "").slice(0, 36).replace(/-+$/, "");
    const json = {
      apiVersion: "content.halo.run/v1alpha1", kind: "Category",
      metadata: { name: id },
      spec: {
        displayName: name,
        slug: (slug || "category") + "-" + fingerprint.slice(0, 12),
        description: "",
        cover: "",
        template: "",
        priority: 0,
        children: [],
      },
    };
    try {
      return (await this.request(categoryApi, { method: "POST", json })).metadata.name;
    } catch (error) {
      if (error.status === 409) {
        const concurrent = await this.request(route, { missing: true });
        if (concurrent) return concurrent.metadata.name;
      }
      throw error;
    }
  }

  attachmentUrl(item) {
    return httpUrl(item.status?.permalink || item.metadata?.annotations?.["storage.halo.run/uri"], this.base);
  }

  editorAttachmentPolicy() {
    this.editorPolicy ??= this.request("/api/v1alpha1/configmaps/system", { missing: true })
      .catch((error) => {
        if (error.status === 403) return null;
        throw error;
      })
      .then((config) => JSON.parse(config?.data?.attachment || "{}").console?.policyName);
    return this.editorPolicy;
  }

  async uploadImageAttachment(policyName, filename, bytes, contentType) {
    const matches = await this.all(attachments, { keyword: filename });
    const existing = matches.find((item) => item.spec?.displayName === filename
      && item.spec?.policyName === policyName && this.attachmentUrl(item));
    if (existing) return this.attachmentUrl(existing);

    const data = new FormData();
    data.append("policyName", policyName);
    data.append("file", new Blob([bytes], { type: contentType }), filename);
    const attachment = await this.request(attachments + "/upload", { method: "POST", body: data });
    const url = this.attachmentUrl(attachment);
    if (!url) throw new Error("Halo 附件已上传，但没有返回可以使用的图片地址。");
    return url;
  }

  async postImageUploader() {
    const policy = await this.editorAttachmentPolicy();
    if (!policy || policy === "default-policy") return undefined;
    // The same content name lets retries reuse the existing Halo attachment.
    return (bytes, extension, contentType) => this.uploadImageAttachment(
      policy, "obsidian-post-" + hash(Buffer.from(bytes)) + "." + extension, bytes, contentType,
    );
  }

  async uploadCover(image) {
    if (this.coverUploads.has(image.digest)) return this.coverUploads.get(image.digest);
    let policy = await this.editorAttachmentPolicy();
    if (!policy) {
      const local = (await this.all(policies)).filter((item) => item.spec.templateName === "local");
      policy = (local.find((item) => item.metadata.name === "default-policy") || local[0])?.metadata.name;
    }
    if (!policy) throw new Error("Halo 没有可用的封面存储策略。");
    const ext = image.file.extension.toLowerCase();
    const filename = "obsidian-cover-" + image.digest.slice(0, 32) + "." + ext;
    const url = await this.uploadImageAttachment(policy, filename, image.bytes, mime[ext]);
    this.coverUploads.set(image.digest, url);
    return url;
  }
}

function createDialogs(obsidian, app) {
  function dialog(title, kind, icon, render) {
    return new Promise((resolve) => {
      class ActionModal extends obsidian.Modal {
        onOpen() {
          this.setTitle(title);
          this.modalEl.addClass("x-obsidian-halo", "xoh-dialog", "xoh-dialog-" + kind);
          this.contentEl.addClass("xoh-dialog-content");
          const symbol = this.titleEl.createSpan({ cls: "xoh-dialog-symbol", attr: { "aria-hidden": "true" } });
          obsidian.setIcon(symbol, icon);
          this.titleEl.prepend(symbol);
          render(this.contentEl, (value) => {
            resolve(value);
            this.close();
          });
        }
        onClose() {
          this.contentEl.empty();
          resolve(undefined);
        }
      }
      new ActionModal(app).open();
    });
  }

  function button(parent, title, action, primary = false) {
    const node = parent.createEl("button", { text: title, cls: primary ? "xoh-dialog-button mod-cta" : "xoh-dialog-button" });
    node.type = "button";
    node.addEventListener("click", action);
    return node;
  }

  function resultDetails(parent, item) {
    if (item.image) {
      parent.createEl("img", {
        cls: "xoh-result-image",
        attr: { src: item.image, alt: "", loading: "lazy", decoding: "async" },
      });
    } else {
      const icon = parent.createSpan({ cls: "xoh-result-icon", attr: { "aria-hidden": "true" } });
      obsidian.setIcon(icon, item.icon || "file-text");
    }
    const details = parent.createSpan({ cls: "xoh-result-details" });
    details.createSpan({ text: item.title || item.name, cls: "xoh-result-title" });
    if (item.subtitle) details.createSpan({ text: item.subtitle, cls: "xoh-result-subtitle" });
  }

  function chooseOne(title, choices) {
    return new Promise((resolve) => {
      class Picker extends obsidian.SuggestModal {
        constructor() {
          super(app);
          this.setPlaceholder(title);
        }
        onOpen() {
          super.onOpen();
          this.containerEl.addClass("xoh-local-picker");
        }
        getSuggestions(query) {
          return choices.filter(({ name }) => name.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 75);
        }
        renderSuggestion(item, el) {
          el.addClass("xoh-result");
          resultDetails(el, item);
        }
        onChooseSuggestion(item) {
          resolve(item);
        }
        onClose() {
          super.onClose();
          // SuggestModal can close before invoking onChooseSuggestion.
          setTimeout(() => resolve(undefined), 0);
        }
      }
      new Picker().open();
    });
  }

  function chooseRemote(title, search) {
    const imagePicker = title.includes("封面");
    return dialog(title, "search", imagePicker ? "image" : "link", (root, done) => {
      const toolbar = root.createDiv({ cls: "xoh-dialog-search", attr: { role: "search" } });
      const control = toolbar.createDiv({ cls: "xoh-dialog-search-control" });
      obsidian.setIcon(control.createSpan({ cls: "xoh-dialog-search-icon", attr: { "aria-hidden": "true" } }), "search");
      const placeholder = imagePicker ? "搜索图片名称" : "搜索文章标题或别名";
      const input = control.createEl("input", { attr: { type: "search", placeholder, "aria-label": placeholder } });
      const rows = root.createDiv({ cls: "xoh-dialog-results" });
      let currentRequest = 0;
      let page = 1;
      let query = "";
      const load = async (reset) => {
        const request = ++currentRequest;
        if (reset) {
          query = input.value.trim();
          page = 1;
          rows.empty();
        }
        const progress = rows.createEl("p", { text: "正在读取…", cls: "xoh-dialog-status", attr: { role: "status" } });
        try {
          const choices = await search(query, page);
          if (request !== currentRequest || !root.isConnected) return;
          progress.remove();
          for (const item of choices.items) {
            const entry = rows.createEl("button", { cls: "xoh-result", attr: { type: "button" } });
            resultDetails(entry, item);
            const arrow = entry.createSpan({ cls: "xoh-result-arrow", attr: { "aria-hidden": "true" } });
            obsidian.setIcon(arrow, "chevron-right");
            entry.addEventListener("click", () => done(item));
          }
          if (!choices.items.length && page === 1) rows.createEl("p", { cls: "xoh-dialog-status", text: "没有匹配的结果。" });
          if (choices.more) {
            const more = button(rows, "加载更多", () => {
              more.remove();
              page++;
              void load(false);
            });
            more.addClass("xoh-result-more");
          }
        } catch (error) {
          if (request === currentRequest) progress.setText(error.message);
        }
      };
      const submit = () => { void load(true); };
      button(toolbar, "搜索", submit);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          submit();
        }
      });
      submit();
      input.focus();
    });
  }

  function conflict(field, local, remote, source) {
    return dialog("选择要同步的" + labels[field], "conflict", "git-compare", (root, done) => {
      root.createEl("p", { cls: "xoh-dialog-summary", text: "Obsidian 和 Halo 都改了这个字段。" });
      const grid = root.createDiv({ cls: "xoh-dialog-versions", attr: { role: "radiogroup", "aria-label": "保留的版本" } });
      const radioName = "xoh-version-" + randomUUID();
      let chosen;
      for (const [label, value] of [["Obsidian 笔记", local], ["Halo 线上", remote]]) {
        const column = grid.createEl("label", { cls: "xoh-dialog-version" });
        const heading = column.createDiv({ cls: "xoh-dialog-version-heading" });
        heading.createSpan({ text: label });
        const radio = heading.createEl("input", { attr: { type: "radio", name: radioName } });
        radio.addEventListener("change", () => {
          chosen = { value };
          apply.disabled = false;
        });
        const display = source(value);
        if (field === "cover" && display.image) {
          column.createEl("img", { attr: { src: display.image, alt: label + "的封面" }, cls: "xoh-compare-image" });
        }
        column.createSpan({ cls: "xoh-dialog-version-value", text: display.text || "空" });
      }
      const actions = root.createDiv({ cls: "xoh-dialog-actions" });
      button(actions, "取消", () => done(undefined));
      const apply = button(actions, "采用选中的版本", () => { if (chosen) done(chosen); }, true);
      apply.disabled = true;
    });
  }

  function confirm(title, hint, action) {
    return dialog(title, "confirm", "file-pen-line", (root, done) => {
      root.createEl("p", { cls: "xoh-dialog-summary", text: hint });
      const actions = root.createDiv({ cls: "xoh-dialog-actions" });
      button(actions, "取消", () => done(false));
      button(actions, action, () => done(true), true);
    });
  }

  return { dialog, chooseOne, chooseRemote, conflict, confirm };
}

class HaloNoteHeader {
  constructor(sync) {
    this.sync = sync;
    this.app = sync.app;
    this.obsidian = sync.obsidian;
    this.views = new Map();
    this.revealed = new WeakSet();
    this.migrations = new WeakMap();
    this.catalogs = new Map();
  }

  register() {
    const plugin = this.sync.plugin;
    const workspace = this.app.workspace;
    const schedule = () => this.schedule();
    workspace.onLayoutReady(schedule);
    plugin.registerEvent(workspace.on("layout-change", schedule));
    plugin.registerEvent(workspace.on("file-open", schedule));
    plugin.registerEvent(workspace.on("active-leaf-change", schedule));
    plugin.registerEvent(this.app.metadataCache.on("changed", (file) => {
      if ([...this.views.keys()].some((view) => view.file === file)) this.schedule();
    }));
    plugin.register(() => {
      this.stopped = true;
      this.closePicker?.();
      for (const view of this.views.keys()) this.detach(view);
    });
  }

  schedule() {
    if (this.pending || this.stopped) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      if (!this.stopped) this.refresh();
    });
  }

  detach(view) {
    const state = this.views.get(view);
    state.observer.disconnect();
    state.bar?.remove();
    state.cover?.remove();
    state.metadata?.classList.remove("xoh-native-tags-only");
    this.views.delete(view);
  }

  refresh() {
    const views = new Set(this.app.workspace.getLeavesOfType("markdown").map((leaf) => leaf.view)
      .filter((view) => view instanceof this.obsidian.MarkdownView));
    for (const view of this.views.keys()) {
      if (!views.has(view)) this.detach(view);
    }
    for (const view of views) {
      if (!this.views.has(view)) {
        const state = {};
        const Observer = view.contentEl.ownerDocument.defaultView.MutationObserver;
        state.observer = new Observer((mutations) => {
          const headerChanged = state.visible && mutations.some(({ addedNodes }) =>
            [...addedNodes].some((node) => node.nodeType === 1
              && (node.matches(".inline-title, .metadata-container, [data-property-key='tags']")
                || node.matches(".mod-header, .el-pre"))));
          if (state.file !== view.file || state.mode !== view.getMode()
            || (state.visible && !state.bar?.isConnected) || headerChanged) this.schedule();
        });
        state.observer.observe(view.contentEl, { childList: true, subtree: true });
        this.views.set(view, state);
      }
      this.render(view, this.views.get(view));
    }
  }

  reveal(file) {
    this.revealed.add(file);
    this.refresh();
    const view = this.app.workspace.getActiveViewOfType(this.obsidian.MarkdownView);
    const button = this.views.get(view)?.bar?.querySelector(".xoh-action");
    if (button) button.focus();
    else this.schedule();
  }

  slot(view) {
    const selector = view.getMode() === "preview"
      ? ".markdown-reading-view .markdown-preview-sizer"
      : ".markdown-source-view .cm-sizer";
    return view.contentEl.querySelector(selector);
  }

  isManaged(file, properties) {
    return this.revealed.has(file) || properties.haloTemplate === 1 || Boolean(properties.haloPostId
      || this.sync.plugin.settings.publishedPosts?.[file.path])
      || haloKeys.some((key) => own(properties, key));
  }

  options(field, retry = false) {
    const site = this.sync.plugin.settings.haloUrl;
    const entry = this.catalogs.get(field);
    if (entry && entry.site === site && (entry.request || (Date.now() < entry.until && (!retry || entry.items)))) {
      return entry.request || Promise.resolve(entry.items || []);
    }
    const next = { site, items: entry?.site === site ? entry?.items : undefined, until: 0 };
    next.request = Promise.resolve().then(() => this.sync.taxonomy(this.sync.client, field)).then((items) => {
      Object.assign(next, { items, until: Date.now() + 300_000, request: undefined });
      this.schedule();
      return items;
    }, (error) => {
      Object.assign(next, { until: Date.now() + 30_000, request: undefined });
      throw error;
    });
    this.catalogs.set(field, next);
    return next.request;
  }

  selections(properties, field) {
    return list(properties.haloCategories ?? properties.categories ?? properties.category);
  }

  chip(parent, label, { icon, accent, action, hint } = {}) {
    const button = parent.createEl("button", {
      cls: ["xoh-chip", action && "xoh-action", accent && "xoh-selected"].filter(Boolean),
      attr: { type: "button", title: hint || label, "aria-label": hint || label },
    });
    if (accent) button.style.setProperty("--xoh-chip-fill", accent);
    if (icon) this.obsidian.setIcon(button.createSpan({ cls: "xoh-icon" }), icon);
    if (label) button.createSpan({ cls: "xoh-chip-label", text: label });
    return button;
  }

  accent(index) {
    const fallback = ["orange", "green", "blue", "purple"];
    const level = index % fallback.length;
    return "var(--tag-" + (level + 1) + "-bgcolor, color-mix(in srgb, var(--color-"
      + fallback[level] + ") 24%, var(--background-primary)))";
  }

  useNativeTags(slot, state, file, properties) {
    const container = slot.querySelector(":scope > .metadata-container, :scope > .mod-header .metadata-container, :scope > .el-pre .metadata-container");
    const row = container?.querySelector(".metadata-property[data-property-key='tags']");
    const markdown = slot.closest(".markdown-source-view, .markdown-preview-view");
    const hidden = markdown && !markdown.classList.contains("show-properties");
    const live = markdown?.matches(".is-live-preview, .markdown-preview-view");
    const hasTags = list(properties.tags).length > 0;
    const showCompactTags = Boolean(row && hidden && live && (hasTags || state.editingTags));
    const scoped = showCompactTags ? container : null;
    if (state.metadata !== scoped) {
      state.metadata?.classList.remove("xoh-native-tags-only");
      scoped?.classList.add("xoh-native-tags-only");
      state.metadata = scoped;
    }
    if (container && !hidden) {
      container.classList.add("xoh-hide-tech-props");
    } else {
      container?.classList.remove("xoh-hide-tech-props");
    }
    if (own(properties, "haloTags")) {
      const signature = JSON.stringify([properties.haloTags, properties.tags]);
      if (this.migrations.get(file) !== signature) {
        this.migrations.set(file, signature);
        void this.sync.ensureNativeTags(file).catch(() => {});
      }
    }
    return showCompactTags || (container && !hidden) ? container : null;
  }

  async focusTags(view, file) {
    const state = this.views.get(view);
    if (state) state.editingTags = true;
    await this.sync.ensureNativeTags(file);
    if (view.file !== file) return;
    if (state) this.render(view, state);
    const selector = ".metadata-property[data-property-key='tags'] .multi-select-input";
    const input = this.slot(view)?.querySelector(selector);
    if (input?.getClientRects().length) {
      input.focus();
      input.addEventListener("blur", () => {
        if (state) {
          state.editingTags = false;
          this.schedule();
        }
      }, { once: true });
      return;
    }
    if (state) state.editingTags = false;
    this.sync.notice("可在笔记的 tags 属性里新增标签，也可以直接在正文输入 #。");
  }

  renderCover(state, slot, heading, file, cover) {
    let source;
    try {
      if (cover && webCover(cover)) source = httpUrl(cover, this.sync.plugin.settings.haloUrl);
      else if (cover) {
        const image = this.sync.findCoverFile(cover, file);
        if (image instanceof this.obsidian.TFile) source = this.app.vault.getResourcePath(image);
      }
    } catch {
      // Keep access to the note if an old cover link is invalid.
    }
    if (!source) {
      state.cover?.remove();
      return;
    }
    if (!state.cover) {
      state.cover = slot.ownerDocument.createElement("img");
      state.cover.className = "xoh-note-cover";
      state.cover.alt = "文章封面";
      state.cover.decoding = "async";
      state.cover.addEventListener("load", () => { state.cover.hidden = false; });
      state.cover.addEventListener("error", () => { state.cover.hidden = true; });
    }
    if (state.cover.getAttribute("src") !== source) {
      state.cover.hidden = true;
      state.cover.src = source;
    }
    if (heading) {
      if (state.cover.nextElementSibling !== heading) heading.before(state.cover);
    } else if (state.cover.parentElement !== slot) {
      slot.prepend(state.cover);
    }
  }

  render(view, state) {
    const file = view.file;
    const properties = file ? this.app.metadataCache.getFileCache(file)?.frontmatter || {} : {};
    const mode = view.getMode();
    const visible = !!file && this.isManaged(file, properties);
    Object.assign(state, { file, mode, visible });
    const slot = visible ? this.slot(view) : null;
    if (!slot) {
      state.bar?.remove();
      state.cover?.remove();
      state.metadata?.classList.remove("xoh-native-tags-only");
      state.metadata = undefined;
      state.signature = undefined;
      return;
    }
    if (!state.bar) state.bar = slot.ownerDocument.createElement("div");
    const bar = state.bar;
    bar.className = "xoh-note-tools";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Halo 文章设置");
    const title = slot.querySelector(":scope > .inline-title, :scope > .mod-header .inline-title");
    const header = title || (mode === "preview" && slot.querySelector(":scope > .mod-header"));
    const metadata = this.useNativeTags(slot, state, file, properties);
    const preceding = metadata || header;
    if (preceding) {
      if (bar.previousElementSibling !== preceding) preceding.after(bar);
    } else if (bar.parentElement !== slot) {
      slot.prepend(bar);
    }

    const managedCover = own(properties, "haloCoverFile") || own(properties, "haloCover");
    const cover = managedCover ? properties.haloCoverFile || properties.haloCover : this.sync.legacyCover(properties);
    this.renderCover(state, slot, header, file, cover);
    const values = this.selections(properties);
    const entry = this.catalogs.get("categories");
    const site = this.sync.plugin.settings.haloUrl;
    const catalog = entry?.site === site ? entry?.items : undefined;
    if (values.length && this.sync.plugin.settings.haloToken && entry?.site !== site) {
      void this.options("categories").catch(() => {});
    }
    const names = values.map((value) => catalog?.find(({ id, name, slug }) =>
      id === value || name?.toLowerCase() === value.toLowerCase() || slug?.toLowerCase() === value.toLowerCase()
    )?.name || (/^(?:category|obsidian-category)-[a-z0-9]+$/i.test(value) ? "" : value));
    const recognizedTags = uniqueTags([...this.sync.propertyTags(properties), ...this.sync.inlineTags(file)]);
    const id = properties.haloPostId || this.sync.plugin.settings.publishedPosts?.[file.path];
    const signature = JSON.stringify([file.path, cover, values, names, recognizedTags, id]);
    if (signature === state.signature) return;
    state.signature = signature;
    bar.dataset.notePath = file.path;
    bar.replaceChildren();

    const selectCategories = (event) => {
      const anchor = event.currentTarget;
      void this.sync.run(() => this.sync.selectCategories(file, anchor));
    };
    for (const [index, name] of names.filter(Boolean).entries()) {
      const selected = this.chip(bar, name, { icon: "folder", accent: this.accent(index), hint: "分类 · " + name });
      selected.addEventListener("click", selectCategories);
    }
    const missing = values.length - names.filter(Boolean).length;
    const categories = this.chip(bar, missing ? "分类 " + missing : "分类", { icon: "plus", action: true, hint: "选择 Halo 分类" });
    categories.dataset.taxonomy = "categories";
    categories.addEventListener("click", selectCategories);
    const tagChipLabel = recognizedTags.length ? `标签 ${recognizedTags.length}` : "标签";
    const tagChipHint = recognizedTags.length
      ? `已识别 ${recognizedTags.length} 个标签（发布时自动同步 Halo）：${recognizedTags.join("、")}`
      : "添加 Obsidian 标签";
    this.chip(bar, tagChipLabel, { icon: "plus", action: true, hint: tagChipHint })
      .addEventListener("click", () => void this.sync.run(() => this.focusTags(view, file)));

    const coverButton = this.chip(bar, "封面", { icon: "image", action: true, hint: cover ? "更换 Halo 封面" : "选择 Halo 封面" });
    coverButton.addEventListener("click", (event) => this.menu(event, [
      ["选择本地封面", "image", () => this.sync.selectCover(file, false)],
      ["从 Halo 附件选择", "paperclip", () => this.sync.selectCover(file, true)],
      ...(cover ? [["清除封面", "x", () => this.sync.clearCover(file)]] : []),
    ]));

    const halo = this.chip(bar, "", { icon: "ellipsis", action: true, hint: "Halo 文章操作" });
    halo.addEventListener("click", (event) => {
      const anchor = event.currentTarget;
      void this.sync.run(async () => {
        const { frontmatter } = await this.sync.read(file);
        const bound = await this.sync.boundId(file, frontmatter);
        if (!anchor.isConnected) return;
        this.menu({ currentTarget: anchor }, [
          [bound ? "更换关联文章" : "关联 Halo 文章", "link", () => this.sync.link(file)],
          ...(bound ? [
            ["从 Halo 拉取", "download", () => this.sync.syncProperties(file, false)],
            ["保存设置到 Halo", "upload", () => this.sync.syncProperties(file, true)],
            ["解除 Halo 关联", "unlink", () => this.sync.unlink(file)],
          ] : []),
        ]);
      });
    });
  }

  menu(event, actions) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const menu = new this.obsidian.Menu();
    for (const [label, icon, operation] of actions) {
      menu.addItem((item) => item.setTitle(label).setIcon(icon).onClick(() => void this.sync.run(operation)));
    }
    menu.showAtPosition({ x: bounds.left, y: bounds.bottom + 4 });
  }

  pick(anchor, field, options, values) {
    if (!anchor?.isConnected) return Promise.resolve(undefined);
    this.closePicker?.();
    return new Promise((resolve) => {
      const doc = anchor.ownerDocument;
      const win = doc.defaultView;
      const selected = new Set(values);
      const panel = doc.body.createDiv({ cls: "xoh-picker", attr: { role: "dialog", "aria-label": "选择 Halo " + labels[field] } });
      const search = panel.createEl("input", {
        attr: { type: "search", placeholder: "搜索" + labels[field], "aria-label": "搜索" + labels[field] },
      });
      const choices = panel.createDiv({ cls: "xoh-picker-choices" });
      const done = panel.createEl("button", { cls: "mod-cta xoh-picker-done", text: "完成", attr: { type: "button" } });
      const position = () => {
        if (!anchor.isConnected) return close(undefined, false);
        const rect = anchor.getBoundingClientRect();
        const width = panel.offsetWidth;
        const height = panel.offsetHeight;
        panel.style.left = Math.max(8, Math.min(rect.left, win.innerWidth - width - 8)) + "px";
        const below = rect.bottom + 5;
        const above = rect.top - height - 5;
        panel.style.top = Math.max(8, below + height > win.innerHeight - 8 && above > 8 ? above : below) + "px";
      };
      const close = (result, refocus = true) => {
        this.closePicker = undefined;
        doc.removeEventListener("pointerdown", outside, true);
        doc.removeEventListener("keydown", escape, true);
        doc.removeEventListener("scroll", position, true);
        win.removeEventListener("resize", position);
        panel.remove();
        if (refocus && anchor.isConnected) anchor.focus();
        resolve(result);
      };
      this.closePicker = close;
      const outside = (event) => {
        if (!panel.contains(event.target) && !anchor.contains(event.target)) close(undefined, false);
      };
      const escape = (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      };
      const redraw = () => {
        choices.replaceChildren();
        const query = search.value.trim().toLowerCase();
        const found = options.filter(({ name }) => name.toLowerCase().includes(query));
        for (const [index, item] of found.entries()) {
          const label = field === "tags" ? "#" + item.name.replace(/^#+/, "") : item.name;
          const choice = this.chip(choices, label, { accent: this.accent(index) });
          const update = () => choice.setAttribute("aria-pressed", String(selected.has(item.id)));
          choice.addEventListener("click", () => {
            if (selected.has(item.id)) selected.delete(item.id);
            else selected.add(item.id);
            update();
          });
          update();
        }
        if (!found.length) choices.createSpan({ cls: "xoh-picker-empty", text: "没有匹配的" + labels[field] });
        position();
      };
      done.addEventListener("click", () => close([...selected]));
      search.addEventListener("input", redraw);
      doc.addEventListener("pointerdown", outside, true);
      doc.addEventListener("keydown", escape, true);
      doc.addEventListener("scroll", position, true);
      win.addEventListener("resize", position);
      redraw();
      search.focus({ preventScroll: true });
    });
  }
}

class HaloSync {
  constructor(plugin, obsidian, renderMarkdown, openUpyun) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.obsidian = obsidian;
    this.renderMarkdown = renderMarkdown;
    this.openUpyun = openUpyun;
    this.ui = createDialogs(obsidian, this.app);
    this.busy = false;
  }

  get client() {
    return new HaloClient(this.plugin.settings);
  }

  notice(message) {
    new this.obsidian.Notice(message);
  }

  async run(operation) {
    if (this.busy) {
      this.notice("正在处理另一项 Halo 操作，请稍候。");
      return;
    }
    this.busy = true;
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof Cancelled)) this.notice(error.message || "Halo 操作失败。");
    } finally {
      this.busy = false;
    }
  }

  register() {
    this.palette = new BlogPalette(this.plugin, this.obsidian);
    this.plugin._blogPalette = this.palette;
    this.palette.register();
    this.header = new HaloNoteHeader(this);
    this.header.register();
    this.plugin.addCommand({
      id: "configure-upyun-post-images", name: "配置又拍云图床",
      callback: () => this.openUpyun(),
    });
    this.plugin.addCommand({
      id: "halo-article-settings", name: "Halo 文章设置",
      callback: () => void this.run(async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") throw new Error("请先打开 Markdown 文章。");
        this.header.reveal(file);
      }),
    });
    this.plugin.addCommand({
      id: "new-halo-article", name: "新建 Halo 文章",
      callback: () => void this.run(() => this.newNote()),
    });
    this.plugin.addCommand({
      id: "apply-halo-template", name: "应用 Halo 发布模板",
      callback: () => void this.run(async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") throw new Error("请先打开 Markdown 文章。");
        await this.applyTemplate(file);
        this.notice("Halo 发布属性已添加到当前笔记。");
      }),
    });
    this.plugin.addCommand({
      id: "import-halo-article", name: "从 Halo 导入文章",
      callback: () => void this.run(() => this.importFromHalo()),
    });
    const addMenuItems = (menu, file) => {
      if (!(file instanceof this.obsidian.TFile) || file.extension !== "md") return;
      menu.addItem((item) => item
        .setTitle("发布到 Halo 博客")
        .setIcon("send")
        .onClick(() => void this.run(() => this.publish(file))));
      menu.addItem((item) => item
        .setTitle("管理 Halo 文章属性")
        .setIcon("sliders-horizontal")
        .onClick(() => void this.run(async () => {
          await this.ensureManaged(file);
          this.header.reveal(file);
        })));
    };
    this.plugin.registerEvent(this.app.workspace.on("file-menu", (menu, file) => addMenuItems(menu, file)));
    this.plugin.registerEvent(this.app.workspace.on("editor-menu", (menu, _editor, info) => addMenuItems(menu, info?.file)));
  }

  async ensureManaged(file) {
    const { frontmatter } = await this.read(file);
    if (this.header && !this.header.isManaged(file, frontmatter)) {
      await this.applyTemplate(file);
    }
  }

  resolveWikilink(target, heading, sourceFile) {
    const dest = this.app.metadataCache?.getFirstLinkpathDest?.(target, sourceFile.path);
    if (!dest || dest.extension !== "md") return null;
    const fm = this.app.metadataCache?.getFileCache?.(dest)?.frontmatter || {};
    const bound = this.plugin.settings?.publishedPosts?.[dest.path] || fm.haloPostId;
    const slug = typeof fm.slug === "string" ? fm.slug.trim() : "";
    if (!bound || !slug) return null;
    const anchor = heading ? `#${encodeURIComponent(heading)}` : "";
    return `/archives/${encodeURIComponent(slug)}${anchor}`;
  }

  async importFromHalo() {
    const client = this.client;
    const selection = await this.ui.chooseRemote("从 Halo 导入文章到本地", async (query, page) => {
      const result = await client.search(consolePosts, query, page);
      return {
        ...result,
        items: result.items.filter((item) => !item.post?.spec?.deleted && !item.spec?.deleted).map((item) => {
          const post = item.post || item;
          return { id: post.metadata.name, name: post.spec.title, subtitle: post.spec.slug };
        }),
      };
    });
    if (!selection) return;

    const existingPath = Object.entries(this.plugin.settings.publishedPosts || {})
      .find(([, postId]) => postId === selection.id)?.[0];
    if (existingPath) {
      const existingFile = this.app.vault.getAbstractFileByPath(existingPath);
      if (existingFile instanceof this.obsidian.TFile) {
        await this.app.workspace.getLeaf(false).openFile(existingFile);
        this.notice("该 Halo 文章已关联本地笔记，已为你打开。");
        return;
      }
    }

    const post = this.assertPost(await client.getPost(selection.id, true));
    const head = await client.getContent(selection.id, !post.spec.headSnapshot);
    const body = typeof head?.raw === "string" ? head.raw : "";
    const values = remoteProperties(post, client.base);
    const catalog = values.tags.length ? await this.taxonomy(client, "tags") : [];
    const { changes, tagBindings } = this.localChanges(post.metadata.name, values, {
      dictionaries: { tags: catalog }, propertyTags: [], inlineTags: [],
    }, values.cover);

    const active = this.app.workspace.getActiveFile();
    const defaultFolder = this.app.vault.getAbstractFileByPath("300_Note_笔记")
      ? "300_Note_笔记"
      : (active?.parent && !active.parent.isRoot() ? active.parent.path : "");
    const baseName = sanitizeFileName(post.spec.title || post.spec.slug || "Halo 文章");
    const prefix = defaultFolder ? `${defaultFolder}/` : "";
    let targetPath = `${prefix}${baseName}.md`;
    let suffix = 2;
    while (this.app.vault.getAbstractFileByPath(targetPath)) {
      targetPath = `${prefix}${baseName} ${suffix++}.md`;
    }

    const file = await this.app.vault.create(targetPath, `---\n---\n\n${body}`);
    const frontmatterChanges = {
      ...changes,
      haloTemplate: 1,
      title: post.spec.title || baseName,
      slug: post.spec.slug || "",
      publish: Boolean(post.spec.publish),
    };
    await this.write(file, frontmatterChanges);
    this.plugin.settings.publishedPosts ||= {};
    this.plugin.settings.publishedPosts[file.path] = post.metadata.name;
    await this.remember(post.metadata.name, { meta: values, localCover: null, tagBindings, bodyHash: hash(body) });
    await this.app.workspace.getLeaf(false).openFile(file);
    this.notice(`已导入 Halo 文章：${post.spec.title || baseName}`);
  }

  async read(file) {
    return this.plugin.parseFrontmatter(await this.app.vault.read(file));
  }

  write(file, changes, expected) {
    return this.app.fileManager.processFrontMatter(file, (properties) => {
      if (expected && [...managedKeys, "haloPostId", "haloNoteId"].some((key) => !equal(properties[key], expected[key]))) {
        throw new Error("同步期间笔记属性有改动。请刷新后再同步。");
      }
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) delete properties[key];
        else properties[key] = value;
      }
    });
  }

  async newNote() {
    const folder = this.app.fileManager.getNewFileParent(this.app.workspace.getActiveFile()?.path || "");
    const prefix = folder.isRoot() ? "" : folder.path + "/";
    let index = 1;
    let path = prefix + "Halo 文章.md";
    while (this.app.vault.getAbstractFileByPath(path)) path = prefix + "Halo 文章 " + ++index + ".md";
    const file = await this.app.vault.create(path, "---\n---\n\n");
    await this.write(file, template);
    await this.app.workspace.getLeaf(false).openFile(file);
    this.notice("Halo 文章已创建。使用笔记的标签属性或正文中的 # 添加标签。");
  }

  async applyTemplate(file) {
    const { frontmatter } = await this.read(file);
    const defaults = { haloTemplate: 1 };
    if (frontmatter.title === undefined) defaults.title = file.basename;
    if (frontmatter.publish === undefined) defaults.publish = false;
    if (frontmatter.haloCover === undefined && frontmatter.haloCoverFile === undefined) {
      const cover = this.legacyCover(frontmatter);
      if (webCover(cover)) defaults.haloCover = cover;
      else if (cover) defaults.haloCoverFile = this.findCoverFile(cover, file)?.path || cover;
    }
    if (frontmatter.categories || frontmatter.category) defaults.haloCategories = this.plugin.getCategories(frontmatter);
    if (frontmatter.tag && !own(frontmatter, "tags")) defaults.tags = uniqueTags(list(frontmatter.tag));
    const additions = Object.fromEntries(Object.entries(defaults).filter(([key]) => !own(frontmatter, key)));
    await this.write(file, additions, frontmatter);
  }

  async boundId(file, frontmatter) {
    return this.plugin.resolvePublishedPostName(file, frontmatter);
  }

  state(id) {
    return this.plugin.settings.haloSyncState?.[id] || {};
  }

  async remember(id, patch) {
    const all = this.plugin.settings.haloSyncState ||= {};
    all[id] = { ...all[id], ...patch };
    await this.plugin.saveSettings();
  }

  choices(items) {
    return items.map((item) => ({
      id: item.metadata.name,
      name: item.spec.displayName || item.metadata.name,
      slug: item.spec.slug,
    }));
  }

  async taxonomy(client, field) {
    const choices = this.choices(await client.all("/apis/content.halo.run/v1alpha1/" + field));
    return field === "tags" ? nativeTagCatalog(choices) : choices;
  }

  legacyTags(frontmatter, catalog) {
    return list(frontmatter.haloTags).map((value) => {
      const entry = catalog.find(({ id, name, slug }) => id === value || name === value || slug === value);
      return entry?.nativeName || (/^tag-[a-z0-9]{8}$/i.test(value) ? "" : value);
    });
  }

  propertyTags(frontmatter) {
    const value = frontmatter.tags ?? frontmatter.tag;
    return uniqueTags(typeof value === "string" ? value.split(/[,\s]+/) : list(value));
  }

  inlineTags(file) {
    return uniqueTags(this.app?.metadataCache?.getFileCache(file)?.tags?.map(({ tag }) => tag) || []);
  }

  async ensureNativeTags(file) {
    const { frontmatter } = await this.read(file);
    if (own(frontmatter, "tags") && !own(frontmatter, "haloTags")) return;
    const catalog = list(frontmatter.haloTags).length ? await this.taxonomy(this.client, "tags") : [];
    const tags = uniqueTags([...this.propertyTags(frontmatter), ...this.legacyTags(frontmatter, catalog)]);
    await this.write(file, { tags, haloTags: undefined }, frontmatter);
  }

  resolveTaxonomy(value, options, field) {
    return list(list(value).map((key) => {
      const exact = options.find(({ id }) => id === key);
      if (exact) return exact.id;
      const lower = key.toLowerCase();
      const matched = options.filter(({ name, slug }) =>
        (name || "").toLowerCase() === lower || (slug || "").toLowerCase() === lower
      );
      if (matched.length === 1) return matched[0].id;
      if (field === "categories" && matched.length === 0) return pendingCategory + key;
      throw new Error(labels[field] + "「" + key + "」无法唯一匹配，请在 Halo 文章设置中重新选择。");
    }));
  }

  legacyCover(frontmatter) {
    const value = frontmatter.banner || frontmatter.cover;
    return typeof value === "string" ? value.trim() : "";
  }

  findCoverFile(value, note) {
    const name = value.replace(/^!\[\[|\]\]$/g, "").split("|")[0].trim();
    const item = this.app.vault.getAbstractFileByPath(name);
    return item instanceof this.obsidian.TFile ? item : this.app.metadataCache.getFirstLinkpathDest(name, note.path);
  }

  async localImage(value, note) {
    const file = this.findCoverFile(value, note);
    if (!(file instanceof this.obsidian.TFile) || !mime[file.extension.toLowerCase()]) {
      throw new Error("找不到封面原图，请重新选择库内的 JPG、PNG、WebP、GIF、AVIF、BMP 或 ICO 图片。");
    }
    const bytes = await this.app.vault.readBinary(file);
    return { file, bytes, digest: hash(Buffer.from(bytes)) };
  }

  async localProperties(file, frontmatter, previous, client, creating, remoteTags = []) {
    const meta = {};
    let image;
    const legacy = this.legacyCover(frontmatter);
    const hasCover = own(frontmatter, "haloCover") || own(frontmatter, "haloCoverFile");
    const localPath = frontmatter.haloCoverFile || (!hasCover && legacy && !webCover(legacy) ? legacy : "");
    if (localPath) {
      image = await this.localImage(localPath, file);
      const mapped = previous.localCover;
      meta.cover = mapped?.digest === image.digest && mapped.url
        ? mapped.url : "vault:" + image.digest;
    } else if (hasCover || legacy || creating) {
      meta.cover = httpUrl(hasCover ? frontmatter.haloCover : legacy, client.base);
    }

    const dictionaries = {};
    const explicitCategories = own(frontmatter, "haloCategories");
    if (explicitCategories || own(frontmatter, "categories") || own(frontmatter, "category") || creating) {
      const values = list(explicitCategories ? frontmatter.haloCategories : this.plugin.getCategories(frontmatter));
      if (values.length) dictionaries.categories = await this.taxonomy(client, "categories");
      meta.categories = values.length ? this.resolveTaxonomy(values, dictionaries.categories, "categories") : [];
    }
    const propertyTags = this.propertyTags(frontmatter);
    const inlineTags = this.inlineTags(file);
    const legacyValues = list(frontmatter.haloTags);
    const catalog = propertyTags.length || inlineTags.length || legacyValues.length || remoteTags.length
      ? await this.taxonomy(client, "tags") : [];
    dictionaries.tags = catalog;
    if (creating || own(frontmatter, "tags") || own(frontmatter, "tag") || own(frontmatter, "haloTags") || inlineTags.length) {
      const values = uniqueTags([...propertyTags, ...this.legacyTags(frontmatter, catalog), ...inlineTags]);
      meta.tags = values.map((name) => tagToken(name, catalog, previous.tagBindings));
    }
    return { meta, image, dictionaries, propertyTags, inlineTags };
  }

  async choice(field, local, remote, details) {
    if (field !== "cover" && !details.dictionaries[field]) {
      details.dictionaries[field] = await this.taxonomy(this.client, field);
    }
    const result = await this.ui.conflict(field, local, remote, (value) => {
      if (field === "cover") {
        const image = value?.startsWith("vault:")
          ? this.app.vault.getResourcePath(details.image.file) : value;
        return { image, text: value?.startsWith("vault:") ? details.image.file.name : value };
      }
      const names = list(value).map((id) => field === "tags"
        ? tagLabel(id, details.dictionaries.tags) || id
        : categoryLabel(id, details.dictionaries[field]) || id);
      return { text: names.join("、") };
    });
    if (!result) throw new Cancelled();
    return result.value;
  }

  async reconcile(file, frontmatter, post, client, choices) {
    const previous = this.state(post.metadata.name);
    const remote = remoteProperties(post, client.base);
    const details = await this.localProperties(file, frontmatter, previous, client, false, remote.tags);
    const merged = await mergeProperties(details.meta, remote, previous.meta, async (field, local, online) => {
      const key = JSON.stringify([field, local, online]);
      if (!choices.has(key)) choices.set(key, await this.choice(field, local, online, details));
      return choices.get(key);
    });
    return { remote, details, merged };
  }

  async materialize(merged, image, client) {
    const cover = image && merged.cover.startsWith("vault:") ? await client.uploadCover(image) : merged.cover;
    const categories = [];
    for (const token of merged.categories) {
      categories.push(token.startsWith(pendingCategory)
        ? await client.createCategory(token.slice(pendingCategory.length))
        : token);
    }
    const tags = [];
    for (const token of merged.tags) {
      tags.push(token.startsWith(pendingTag) ? await client.createTag(token.slice(pendingTag.length)) : token);
    }
    return { ...merged, cover, categories, tags };
  }

  localChanges(id, merged, details, finalCover, resolvedTags = merged.tags, resolvedCategories = merged.categories) {
    const localCover = details.image && equal(merged.cover, details.meta.cover) && merged.cover
      ? { path: details.image.file.path, digest: details.image.digest, url: finalCover } : null;
    const names = merged.tags.map((tag) => tagLabel(tag, details.dictionaries.tags)).filter(Boolean);
    const inline = new Set(details.inlineTags.map((tag) => tag.toLowerCase()));
    const properties = new Set(details.propertyTags.map((tag) => tag.toLowerCase()));
    const tags = uniqueTags(names).filter((tag) => !inline.has(tag.toLowerCase()) || properties.has(tag.toLowerCase()));
    const tagBindings = Object.fromEntries(merged.tags.map((tag, index) => {
      const name = tagLabel(tag, details.dictionaries.tags);
      const resolved = resolvedTags[index];
      return name && resolved && !resolved.startsWith(pendingTag) ? [name.toLowerCase(), resolved] : null;
    }).filter(Boolean));
    return {
      changes: {
        haloTemplate: 1, haloPostId: id, haloCoverFile: localCover?.path || "",
        haloCover: finalCover, haloCategories: resolvedCategories, tags, haloTags: undefined,
      },
      localCover,
      tagBindings,
    };
  }

  assertPost(post) {
    if (!post || post.spec.deleted || post.metadata.deletionTimestamp) {
      throw new Error("关联文章已不存在或已移入回收站。请恢复后重试，或重新选择要关联的文章。");
    }
    return post;
  }

  async syncProperties(file, push) {
    const { frontmatter } = await this.read(file);
    const id = await this.boundId(file, frontmatter);
    if (!id) throw new Error("请先发布此笔记，或者关联一篇 Halo 文章。");
    const client = this.client;
    const answers = new Map();
    const { merged, details, final, postAfter } = await retryVersionConflict(async () => {
      const post = this.assertPost(await client.getPost(id, true));
      const { remote, details, merged } = await this.reconcile(file, frontmatter, post, client, answers);
      const final = push ? await this.materialize(merged, details.image, client) : remote;
      const changed = push && fields.some((field) => !equal(final[field], remote[field]));
      const postAfter = changed ? await client.saveSettings({ ...post, spec: { ...post.spec, ...final } }) : post;
      return { merged, details, final, postAfter };
    });
    const coverForNote = !push && merged.cover.startsWith("vault:") ? (frontmatter.haloCover || "") : (push ? final.cover : merged.cover);
    const { changes, localCover, tagBindings } = this.localChanges(id, merged, details, coverForNote,
      push ? final.tags : merged.tags, push ? final.categories : merged.categories);
    if (!push && merged.cover.startsWith("vault:")) {
      // Keep the pending image selection and its last successful upload (if any).
      changes.haloCoverFile = details.image.file.path;
      changes.haloCover = frontmatter.haloCover || "";
    }
    await this.remember(id, {
      meta: remoteProperties(postAfter, client.base),
      localCover: !push && merged.cover.startsWith("vault:") ? this.state(id).localCover : localCover,
      tagBindings,
    });
    await this.write(file, changes, frontmatter);
    this.notice(push ? "Halo 文章设置已同步。" : "已从 Halo 拉取文章设置。");
  }

  async link(file) {
    const client = this.client;
    const selection = await this.ui.chooseRemote("关联一篇 Halo 文章", async (query, page) => {
      const result = await client.search(consolePosts, query, page);
      return {
        ...result,
        items: result.items.filter((item) => !item.post?.spec?.deleted && !item.spec?.deleted).map((item) => {
          const post = item.post || item;
          return { id: post.metadata.name, name: post.spec.title, subtitle: post.spec.slug };
        }),
      };
    });
    if (!selection) return;
    const { frontmatter } = await this.read(file);
    const existing = await this.boundId(file, frontmatter);
    if (existing && existing !== selection.id
      && !await this.ui.confirm("更换关联文章", "这篇笔记已有 Halo 文章关联。更换后会从新关联的文章读取封面、分类和标签。", "更换关联")) return;
    const post = this.assertPost(await client.getPost(selection.id, true));
    const values = remoteProperties(post, client.base);
    const catalog = values.tags.length ? await this.taxonomy(client, "tags") : [];
    const { changes, tagBindings } = this.localChanges(post.metadata.name, values, {
      dictionaries: { tags: catalog }, propertyTags: this.propertyTags(frontmatter), inlineTags: this.inlineTags(file),
    }, values.cover);
    await this.remember(post.metadata.name, { meta: values, localCover: null, tagBindings });
    await this.write(file, changes, frontmatter);
    this.notice("已关联 Halo 文章并拉取封面、分类和标签。");
  }

  async selectCover(file, remote) {
    const { frontmatter } = await this.read(file);
    if (!remote) {
      const candidates = this.app.vault.getFiles().filter((item) => mime[item.extension.toLowerCase()])
        .map((item) => ({
          name: item.path, title: item.name, subtitle: item.parent?.isRoot() ? "" : item.parent?.path,
          image: this.app.vault.getResourcePath(item),
        }));
      const selected = await this.ui.chooseOne("选择笔记库里的封面图片", candidates);
      if (selected) await this.write(file, { haloTemplate: 1, haloCoverFile: selected.name }, frontmatter);
      return;
    }
    const client = this.client;
    const selected = await this.ui.chooseRemote("选择 Halo 附件库里的封面", async (query, page) => {
      const result = await client.search(attachments, query, page);
      return {
        ...result,
        items: result.items.filter((item) => item.spec.mediaType?.startsWith("image/") && client.attachmentUrl(item))
          .map((item) => ({ name: item.spec.displayName, url: client.attachmentUrl(item), image: client.attachmentUrl(item) })),
      };
    });
    if (selected) await this.write(file, { haloTemplate: 1, haloCoverFile: "", haloCover: selected.url }, frontmatter);
  }

  async selectCategories(file, anchor) {
    const field = "categories";
    const bar = anchor?.closest(".xoh-note-tools");
    const key = "haloCategories";
    const { frontmatter } = await this.read(file);
    const options = [...await this.header.options(field, true)];
    const legacy = this.plugin.getCategories(frontmatter);
    const current = (own(frontmatter, key) ? list(frontmatter[key]) : list(legacy)).map((value) => {
      if (options.some(({ id }) => id === value)) return value;
      const matches = options.filter(({ name, slug }) => name === value || slug === value);
      return matches.length === 1 ? matches[0].id : value;
    });
    for (const id of current) {
      if (!options.some((option) => option.id === id)) options.push({ id, name: id + "（未找到）" });
    }
    const position = anchor?.isConnected ? anchor : bar?.dataset.notePath === file.path
      ? bar.querySelector('button[data-taxonomy="' + field + '"]') : null;
    const choice = await this.header.pick(position, field, options, current);
    if (choice) await this.write(file, { haloTemplate: 1, [key]: choice }, frontmatter);
  }

  async clearCover(file) {
    const { frontmatter } = await this.read(file);
    await this.write(file, { haloTemplate: 1, haloCover: "", haloCoverFile: "" }, frontmatter);
  }

  findPostImage(value, note) {
    let target = value.split(/[?#]/)[0].replace(/\\/g, "/");
    try { target = decodeURIComponent(target); } catch { /* keep literal percent signs */ }
    if (!target || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)) return null;
    const cache = this.app.metadataCache.getFirstLinkpathDest(target, note.path);
    if (cache instanceof this.obsidian.TFile) return cache;
    const candidate = target.startsWith("/")
      ? posix.normalize(target.slice(1))
      : posix.normalize(posix.join(posix.dirname(note.path), target));
    for (const relative of [candidate, posix.normalize(target)]) {
      if (relative.startsWith("/") || relative === ".." || relative.startsWith("../")) continue;
      const item = this.app.vault.getAbstractFileByPath(relative);
      if (item instanceof this.obsidian.TFile) return item;
    }
    return null;
  }

  createPublishProgress(title) {
    const plugin = this.plugin;
    const noop = {
      step() {},
      done: (message) => {
        plugin.updateStatusBar?.("Ready");
        this.notice(message);
      },
      fail: () => {
        plugin.updateStatusBar?.("Ready");
      },
    };
    if (typeof document === "undefined" || typeof this.obsidian?.Notice !== "function") return noop;

    const frag = document.createDocumentFragment();
    const wrap = document.createElement("div");
    wrap.className = "xoh-progress-toast";

    const head = document.createElement("div");
    head.className = "xoh-progress-head";
    const titleEl = document.createElement("span");
    titleEl.className = "xoh-progress-title";
    titleEl.textContent = `发布到 Halo · ${title}`;
    const pctEl = document.createElement("span");
    pctEl.className = "xoh-progress-pct";
    pctEl.textContent = "0%";
    head.append(titleEl, pctEl);

    const statusEl = document.createElement("div");
    statusEl.className = "xoh-progress-status";
    statusEl.textContent = "正在准备发布...";

    const track = document.createElement("div");
    track.className = "xoh-progress-track";
    const fill = document.createElement("div");
    fill.className = "xoh-progress-fill";
    fill.style.width = "0%";
    track.append(fill);

    wrap.append(head, statusEl, track);
    frag.append(wrap);

    const toast = new this.obsidian.Notice(frag, 0);
    let closed = false;
    const hideLater = (delay) => {
      if (closed) return;
      closed = true;
      setTimeout(() => toast.hide(), delay);
    };

    return {
      step(percent, message) {
        const clamped = Math.max(0, Math.min(100, Math.round(percent)));
        fill.style.width = `${clamped}%`;
        pctEl.textContent = `${clamped}%`;
        statusEl.textContent = message;
        plugin.updateStatusBar?.(`Halo ${clamped}%`);
      },
      done(message) {
        fill.style.width = "100%";
        pctEl.textContent = "100%";
        statusEl.textContent = message;
        wrap.classList.add("is-done");
        plugin.updateStatusBar?.("Ready");
        hideLater(2800);
      },
      fail(message, cancelled = false) {
        plugin.updateStatusBar?.("Ready");
        if (cancelled) {
          closed = true;
          toast.hide();
          return;
        }
        statusEl.textContent = message || "发布失败";
        wrap.classList.add("is-error");
        hideLater(4500);
      },
    };
  }

  async unlink(file) {
    const { frontmatter } = await this.read(file);
    const id = await this.boundId(file, frontmatter);
    if (!id) {
      this.notice("当前笔记未关联 Halo 文章。");
      return;
    }
    if (!await this.ui.confirm("解除 Halo 关联", "解除关联后不会删除 Halo 上的文章，下次发布将作为新文章创建。", "解除关联")) return;
    if (this.plugin.settings.publishedPosts?.[file.path]) {
      delete this.plugin.settings.publishedPosts[file.path];
      await this.plugin.saveSettings();
    }
    await this.write(file, { haloPostId: undefined, haloNoteId: undefined }, frontmatter);
    this.notice("已解除 Halo 文章关联。");
  }

  async publish(file, force = false) {
    const startedAt = new Date();
    const progress = this.createPublishProgress(file.basename || file.name);
    try {
      progress.step(10, "正在读取文章与属性...");
      let { frontmatter, content } = await this.read(file);
      const client = this.client;
      progress.step(22, "正在检查 Halo 远程文章状态...");
      let id = await this.boundId(file, frontmatter);
      let post = null;
      if (id) {
        const fetched = await client.getPost(id, true);
        if (!fetched || fetched.spec.deleted || fetched.metadata.deletionTimestamp) {
          const recreate = await this.ui.confirm(
            "原 Halo 文章已删除",
            "该笔记原关联的 Halo 文章已不存在或已移入回收站。是否解除旧关联并作为新文章重新发布？",
            "作为新文章发布"
          );
          if (!recreate) throw new Cancelled();
          if (this.plugin.settings.publishedPosts?.[file.path]) {
            delete this.plugin.settings.publishedPosts[file.path];
            await this.plugin.saveSettings();
          }
          const freshKey = randomUUID().replace(/-/g, "");
          await this.write(file, { haloPostId: undefined, haloNoteId: freshKey }, frontmatter);
          ({ frontmatter, content } = await this.read(file));
          id = null;
        } else {
          post = fetched;
        }
      }
      if (!post) {
        const key = frontmatter.haloNoteId || randomUUID().replace(/-/g, "");
        if (!/^[a-f0-9]{32}$/.test(key)) throw new Error("笔记的 Halo 唯一标识格式无效。");
        if (!frontmatter.haloNoteId) {
          await this.write(file, { haloNoteId: key }, frontmatter);
          ({ frontmatter, content } = await this.read(file));
        }
        id = "x-obsidian-" + key;
        post = await client.getPost(id, true);
        if (post) {
          this.assertPost(post);
          if (post.metadata.annotations?.[noteAnnotation] !== key) throw new Error("Halo 上已存在同名文章，请手动关联。");
        }
      }

      const publish = this.plugin.resolvePublishFlag(frontmatter);
      progress.step(42, "正在处理并上传文章图片...");
      const rawWithImages = await preparePostImages(content, {
        lexer: (source) => this.renderMarkdown.lexer(source),
        findFile: (target) => this.findPostImage(target, file),
        readFile: (image) => this.app.vault.readBinary(image),
        settings: this.plugin.settings,
        request: (options) => this.obsidian.requestUrl(options),
        resolveUpload: () => client.postImageUploader(),
      });
      progress.step(60, "正在转换 Obsidian 语法...");
      const raw = transformObsidianMarkdown(rawWithImages, {
        resolveWikilink: (target, heading) => this.resolveWikilink(target, heading, file),
      });
      const answers = new Map();
      const confirmedHeads = new Set();
      progress.step(74, "正在同步分类、标签与正文到 Halo...");
      const { saved, details, merged, final, changes } = await retryVersionConflict(async () => {
        // Existing articles must be reread after a conflict so version and snapshots stay current.
        const current = await client.getPost(id, true);
        if (post || current) this.assertPost(current);
        if (!post && current && current.metadata.annotations?.[noteAnnotation] !== frontmatter.haloNoteId) {
          throw new Error("Halo 上已存在同名文章，请手动关联。");
        }
        return this.writeArticle({ file, frontmatter, raw, current, id, client, answers, confirmedHeads, force, startedAt });
      });
      if (saved?.metadata?.name !== id) throw new Error("Halo 返回的文章 ID 与当前文章不一致。");
      progress.step(88, "正在更新本地元数据与发布状态...");
      const { changes: properties, localCover, tagBindings } = this.localChanges(id, merged, details, final.cover, final.tags, final.categories);
      this.plugin.settings.publishedPosts ||= {};
      this.plugin.settings.publishedPosts[file.path] = id;
      await this.remember(id, { meta: remoteProperties(saved, client.base), localCover, tagBindings, bodyHash: hash(raw) });
      await this.write(file, { ...properties, slug: changes.slug, title: changes.title }, frontmatter);
      const needsPublish = publish && (!saved.spec.publish || saved.spec.headSnapshot !== saved.spec.releaseSnapshot);
      if (needsPublish) {
        progress.step(94, "正在正式发布 Halo 文章...");
        await client.publish(id);
      }
      this.plugin.addToPublishHistory({
        fileName: file.name, postName: id, publishTime: new Date().toISOString(), success: true, isUpdate: !!post,
      });
      if (this.plugin.settings.enableArchive) {
        const { frontmatter: archived } = await this.read(file);
        const yaml = this.obsidian.stringifyYaml(archived).trim();
        await this.plugin.archivePublishedPost(file, id, !!post, "---\n" + yaml + "\n---\n" + raw);
      }
      progress.done(needsPublish ? "Halo 文章已发布。" : (saved.spec.publish ? "Halo 文章已保存。" : "Halo 草稿已保存。"));
    } catch (error) {
      progress.fail(error?.message || "Halo 发布失败。", error instanceof Cancelled);
      throw error;
    }
  }

  async writeArticle({ file, frontmatter, raw, current, id, client, answers, confirmedHeads, force, startedAt }) {
    const title = String(frontmatter.title || current?.spec.title || file.basename).trim();
    if (!title) throw new Error("请填写文章标题。");
    const head = current ? await client.getContent(id, !current.spec.headSnapshot) : null;
    const headHash = typeof head?.raw === "string" ? hash(head.raw) : null;
    const unchangedBody = headHash === hash(raw);
    if (headHash && !unchangedBody && headHash !== this.state(id).bodyHash && !confirmedHeads.has(headHash)) {
      if (!await this.ui.confirm("更新 Halo 正文",
        "Halo 正文与当前笔记有差异。继续会用笔记内容更新线上原文，原链接和评论会保留。",
        "用笔记更新正文")) throw new Cancelled();
      confirmedHeads.add(headHash);
    }

    let details;
    let merged;
    if (current) {
      ({ details, merged } = await this.reconcile(file, frontmatter, current, client, answers));
    } else {
      details = await this.localProperties(file, frontmatter, {}, client, true);
      merged = details.meta;
    }
    const slug = current?.spec.slug || await availablePostSlug(client, id, String(frontmatter.slug ?? "").trim(), startedAt);
    const final = await this.materialize(merged, details.image, client);
    const changes = { title, slug, ...final };
    if (own(frontmatter, "pinned") || !current) changes.pinned = frontmatter.pinned === true;
    if (own(frontmatter, "allowComment") || !current) changes.allowComment = frontmatter.allowComment !== false;
    if (own(frontmatter, "visible") || !current) changes.visible = this.plugin.normalizeVisibility(frontmatter.visible);
    if (own(frontmatter, "priority") || !current) changes.priority = Number(frontmatter.priority || 0);
    if (own(frontmatter, "excerpt") || !current) changes.excerpt = { autoGenerate: !frontmatter.excerpt, raw: frontmatter.excerpt || "" };
    if (frontmatter.publishTime) changes.publishTime = frontmatter.publishTime;

    let saved;
    if (current) {
      const edited = { ...current, spec: { ...current.spec, ...changes } };
      if (unchangedBody && !force) {
        const changed = Object.keys(changes).some((key) => !equal(changes[key], current.spec[key]));
        saved = changed ? await client.saveSettings(edited) : current;
      } else {
        if (head?.rawType && head.rawType !== "markdown") {
          edited.metadata = {
            ...current.metadata,
            annotations: { ...current.metadata.annotations, "content.halo.run/preferred-editor": "bytemd" },
          };
        }
        saved = await client.writePost(edited, { raw, content: await this.renderMarkdown(raw), rawType: "markdown" }, false);
      }
    } else {
      const draft = {
        apiVersion: "content.halo.run/v1alpha1", kind: "Post",
        metadata: { name: id, annotations: { [noteAnnotation]: frontmatter.haloNoteId, "content.halo.run/preferred-editor": "bytemd" } },
        spec: { ...changes, template: "", deleted: false, publish: false },
      };
      saved = await client.writePost(draft, { raw, content: await this.renderMarkdown(raw), rawType: "markdown" }, true);
    }
    return { saved, details, merged, final, changes };
  }
}

function install(plugin, obsidian, renderMarkdown, openUpyun) {
  const sync = new HaloSync(plugin, obsidian, renderMarkdown, openUpyun);
  plugin.publishToHalo = (file, force = false) => sync.run(() => sync.publish(file, force));
  return sync;
}

module.exports = { HaloClient, HaloSync, install, mergeProperties, remoteProperties, template };
