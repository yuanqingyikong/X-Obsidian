"use strict";

const fields = {
  accent: "accent", soft: "soft", wash: "wash", line: "line",
  ink: "ink", muted: "muted", page: "page-bg", surface: "surface",
  gold: "gold", goldText: "gold-text", onAccent: "action-text",
  selection: "selection", onSelection: "selection-ink",
};
const savedI0v0Colors = {
  light: {
    accent: "#245c4e", soft: "#f0f6f3", wash: "#e4f0ec", line: "#cdded7", ink: "#2c3531", muted: "#64706a",
    page: "#f3f5f3", surface: "#ffffff", gold: "#b57b50", goldText: "#8c5a35", onAccent: "#ffffff",
    selection: "#efe4d9", onSelection: "#2c3531",
  },
  dark: {
    accent: "#68b8a0", soft: "#212e29", wash: "#273932", line: "#3d544b", ink: "#d7dfd9", muted: "#8e9d95",
    page: "#141917", surface: "#1b221f", gold: "#c99268", goldText: "#dfb08b", onAccent: "#141917",
    selection: "#34574c", onSelection: "#ffffff",
  },
};

function hex(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) return "#" + [...v.slice(1)].map((char) => char.repeat(2)).join("");
  if (v === "white" || v === "black") return v === "white" ? "#ffffff" : "#000000";
}

function channels(value) {
  return value.slice(1).match(/../g).map((channel) => parseInt(channel, 16));
}

function mixed(a, b, percent) {
  const other = channels(b);
  const result = channels(a).map((channel, index) => Math.round((channel * percent + other[index] * (100 - percent)) / 100));
  return "#" + result.map((channel) => channel.toString(16).padStart(2, "0")).join("");
}

function argumentsOf(value) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "(") depth++;
    if (value[i] === ")") depth--;
    if (value[i] === "," && depth === 0) {
      parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

// Resolve the color values locally. No downloaded markup, styles or scripts enter Obsidian.
function resolveColor(value, declarations, seen = new Set()) {
  if (!value) return;
  const literal = hex(value);
  if (literal) return literal;
  if (value.startsWith("var(") && value.endsWith(")")) {
    const [key, fallback] = argumentsOf(value.slice(4, -1));
    if (!/^--(?:theme-color|xhalo-[a-z-]+)$/.test(key) || seen.has(key)) return undefined;
    return resolveColor(declarations[key], declarations, new Set([...seen, key]))
      || resolveColor(fallback, declarations, seen);
  }
  if (value.startsWith("color-mix(") && value.endsWith(")")) {
    const [space, first, second] = argumentsOf(value.slice(10, -1));
    const match = first?.match(/^(.*?)\s+(\d+(?:\.\d+)?)%$/);
    if (space !== "in srgb" || !match || Number(match[2]) > 100) return undefined;
    const a = resolveColor(match[1], declarations, seen);
    const b = resolveColor(second, declarations, seen);
    return a && b ? mixed(a, b, Number(match[2])) : undefined;
  }
}

function contrast(a, b) {
  const luminance = (color) => channels(color).map((value) => value / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const [darker, lighter] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (lighter + 0.05) / (darker + 0.05);
}

function safeMode(colors) {
  const read = Object.fromEntries(Object.keys(fields).map((name) => [name, hex(colors?.[name])]));
  if (Object.values(read).some((value) => !value)) return null;
  if (contrast(read.onAccent, read.accent) < 4.5) {
    read.onAccent = contrast("#ffffff", read.accent) >= 4.5 ? "#ffffff" : "#000000";
  }
  return read;
}

function safePalette(palette) {
  const light = safeMode(palette?.light);
  const dark = safeMode(palette?.dark);
  return light && dark ? { light, dark } : null;
}

function attr(markup, name) {
  const value = markup.match(new RegExp("\\s" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i"));
  return value?.slice(1).find((part) => part !== undefined);
}

function blogSource(html, site) {
  const body = html.match(/<body\b[^>]*>/i)?.[0] || "";
  const meta = [...html.matchAll(/<meta\b[^>]*>/gi)].find(([tag]) => attr(tag, "name") === "theme-color");
  const base = hex(meta && attr(meta[0], "content"));
  const paletteLinks = [...html.matchAll(/<link\b[^>]*>/gi)]
    .filter(([tag]) => attr(tag, "rel")?.toLowerCase() === "stylesheet")
    .map(([tag]) => attr(tag, "href")).filter(Boolean);
  for (const link of paletteLinks) {
    try {
      const css = new URL(link, site);
      if (css.origin === site && !css.username && !css.password
        && /^\/themes\/[^/]+\/assets\/xhalo\/palette\.css$/.test(css.pathname)) {
        return { base, css: css.href, usesDefault: attr(body, "data-xhalo-palette") === "default" };
      }
    } catch {
      // Ignore malformed links outside the palette.
    }
  }
  throw new Error("博客首页未发现 Sakura · xhalo 的配色表。");
}

function parsePalette(css, source) {
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const defaultSelector = 'body[data-xhalo-palette="default"]';
  const selections = [
    new Set(["body", ...(source.usesDefault ? [defaultSelector] : [])]),
    new Set(["body", ".dark body", "body.dark", ...(source.usesDefault ? [
      defaultSelector, ".dark " + defaultSelector, "body.dark[data-xhalo-palette=\"default\"]",
    ] : [])]),
  ];
  const scheme = (selectors) => {
    const declarations = {};
    if (source.base) declarations["--theme-color"] = source.base;
    for (const [, selector, body] of rules) {
      if (!selector.split(",").some((part) => selectors.has(part.trim().replace(/'/g, '"')))) continue;
      for (const match of body.matchAll(/(--xhalo-[a-z-]+)\s*:\s*([^;]+?)(?:;|$)/g)) {
        declarations[match[1]] = match[2].trim();
      }
    }
    return Object.fromEntries(Object.entries(fields).map(([name, key]) => [
      name, resolveColor(declarations["--xhalo-" + key], declarations),
    ]));
  };
  const result = safePalette({ light: scheme(selections[0]), dark: scheme(selections[1]) });
  if (!result) throw new Error("博客配色表中缺少完整的浅色或深色定义。");
  return result;
}

function siteOrigin(value) {
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch {
    return null;
  }
  return null;
}

function paletteStyles(palette) {
  return Object.entries(palette).map(([scheme, colors]) =>
    "body.xoh-blog-palette.theme-" + scheme + " {" +
    Object.entries(colors).map(([name, color]) => "--xoh-blog-" + name + ":" + color + ";").join("") + "}"
  ).join("\n");
}

class BlogPalette {
  constructor(plugin, obsidian) {
    this.plugin = plugin;
    this.obsidian = obsidian;
    this.windows = new Map();
  }

  get site() {
    return siteOrigin(this.plugin.settings.haloUrl);
  }

  get cached() {
    const cache = this.plugin.settings.haloPaletteCache;
    return (cache?.site === this.site && safePalette(cache.colors))
      || (this.site === "https://i0v0.cn" ? savedI0v0Colors : null);
  }

  apply(colors = this.cached) {
    if (this.closed) return;
    const enabled = this.plugin.settings.haloPaletteEnabled !== false && colors;
    const docs = new Set([document]);
    this.plugin.app.workspace.iterateAllLeaves((leaf) => {
      const el = leaf.view?.containerEl;
      if (el?.isConnected) docs.add(el.ownerDocument);
    });
    for (const [doc, style] of this.windows) {
      if (!enabled || !docs.has(doc)) {
        style.remove();
        doc.body.classList.remove("xoh-blog-palette");
        this.windows.delete(doc);
      }
    }
    if (!enabled) return;
    const css = paletteStyles(safePalette(colors));
    for (const doc of docs) {
      let style = this.windows.get(doc);
      if (!style) {
        style = doc.createElement("style");
        doc.head.append(style);
        this.windows.set(doc, style);
      }
      if (style.textContent !== css) style.textContent = css;
      doc.body.classList.add("xoh-blog-palette");
    }
  }

  async readPublic(url) {
    let timer;
    const deadline = new Promise((_resolve, reject) => {
      timer = window.setTimeout(() => reject(new Error("读取博客配色超时。")), 12_000);
    });
    try {
      const response = await Promise.race([this.obsidian.requestUrl({ url, throw: false }), deadline]);
      if (response.status !== 200 || response.text.length > 2_000_000) {
        throw new Error("读取博客配色失败（HTTP " + response.status + "）。");
      }
      return response.text;
    } finally {
      window.clearTimeout(timer);
    }
  }

  async refresh(manual = false) {
    if (this.closed || this.plugin.settings.haloPaletteEnabled === false) return false;
    const site = this.site;
    if (!site) {
      this.apply(null);
      if (manual) new this.obsidian.Notice("请先设置 Halo 博客地址。");
      return false;
    }
    if (this.fetching) return this.fetching;
    if (!manual && this.lastSite === site && Date.now() - this.lastAttempt < 45_000) return false;
    this.lastSite = site;
    this.lastAttempt = Date.now();
    this.fetching = (async () => {
      try {
        const source = blogSource(await this.readPublic(site + "/"), site);
        const colors = parsePalette(await this.readPublic(source.css), source);
        if (this.closed || this.site !== site || this.plugin.settings.haloPaletteEnabled === false) return false;
        this.apply(colors);
        const value = { site, colors };
        if (JSON.stringify(value) !== JSON.stringify(this.plugin.settings.haloPaletteCache)) {
          this.plugin.settings.haloPaletteCache = value;
          await this.plugin.saveSettings();
        }
        if (manual) new this.obsidian.Notice("已同步博客的浅色和深色配色。");
        return true;
      } catch (error) {
        if (manual && !this.closed) new this.obsidian.Notice(error.message);
        return false;
      } finally {
        this.fetching = null;
      }
    })();
    return this.fetching;
  }

  register() {
    const plugin = this.plugin;
    this.apply();
    void this.refresh();
    plugin.registerEvent(plugin.app.workspace.on("layout-change", () => this.apply()));
    plugin.registerDomEvent(window, "focus", () => { void this.refresh(); });
    plugin.registerInterval(window.setInterval(() => { void this.refresh(); }, 600_000));
    plugin.register(() => {
      this.closed = true;
      for (const [doc, style] of this.windows) {
        style.remove();
        doc.body.classList.remove("xoh-blog-palette");
      }
      this.windows.clear();
    });
    plugin.addCommand({
      id: "sync-blog-palette", name: "同步博客配色",
      callback: () => {
        if (plugin.settings.haloPaletteEnabled === false) {
          new this.obsidian.Notice("请先使用「切换跟随博客配色」启用配色同步。");
          return;
        }
        void this.refresh(true);
      },
    });
    plugin.addCommand({
      id: "toggle-blog-palette", name: "切换跟随博客配色",
      callback: async () => {
        const enabled = plugin.settings.haloPaletteEnabled === false;
        plugin.settings.haloPaletteEnabled = enabled;
        this.apply();
        await plugin.saveSettings();
        new this.obsidian.Notice(enabled ? "已启用博客配色。" : "已恢复 Obsidian 主题配色。");
        if (enabled) void this.refresh(true);
      },
    });
  }
}

module.exports = { BlogPalette, blogSource, parsePalette, safePalette };
