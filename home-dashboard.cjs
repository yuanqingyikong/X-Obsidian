"use strict";

const DEFAULT_FOLDERS = [
  { key: "inbox", label: "收集箱", prefix: "100_Index_收集箱", icon: "inbox" },
  { key: "daily", label: "日记", prefix: "200_Day_日记", icon: "calendar-days" },
  { key: "notes", label: "笔记", prefix: "300_Note_笔记", icon: "book-open" },
  { key: "work", label: "工作", prefix: "400_Work_工作", icon: "briefcase" },
  { key: "clip", label: "剪藏", prefix: "500_Clip_剪藏", icon: "bookmark" },
];

function getGreeting(date = new Date()) {
  const hour = date.getHours();
  if (hour < 6) return "夜深了";
  if (hour < 12) return "早安";
  if (hour < 14) return "午安";
  if (hour < 18) return "下午好";
  return "晚上好";
}

function formatTodayHeader(date = new Date()) {
  const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
  const y = date.getFullYear();
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return `${y} 年 ${m} 月 ${d} 日 · ${weekdays[date.getDay()]}`;
}

function formatRelativeTime(mtime, now = Date.now()) {
  if (!mtime) return "";
  const diffMs = Math.max(0, now - mtime);
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

function isHomepageFile(filePath, homepagePath = "") {
  if (!filePath) return false;
  if (homepagePath && filePath === homepagePath) return true;
  const base = filePath.split("/").pop() || "";
  return base === "主页.md";
}

function classifyHaloNote(frontmatter, filePath, publishedPosts = {}) {
  const fm = frontmatter && typeof frontmatter === "object" ? frontmatter : {};
  const hasPublishedRecord = Boolean(filePath && publishedPosts && publishedPosts[filePath]);
  const isHalo = Boolean(
    hasPublishedRecord ||
    fm.haloTemplate !== undefined ||
    fm.haloPostId ||
    fm.haloNoteId ||
    fm.haloCover ||
    fm.haloCoverFile ||
    (Array.isArray(fm.haloCategories) && fm.haloCategories.length > 0) ||
    typeof fm.publish === "boolean"
  );
  if (!isHalo) return null;
  const isPublished = Boolean(
    hasPublishedRecord ||
    fm.publish === true ||
    (fm.haloPostId && fm.publish !== false)
  );
  return {
    status: isPublished ? "published" : "draft",
    label: isPublished ? "已发布" : "草稿",
    title: typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : "",
  };
}

function collectDashboardData(files, getFrontmatter, options = {}) {
  const homepagePath = options.homepagePath || "";
  const publishedPosts = options.publishedPosts || {};
  const folders = options.folders || DEFAULT_FOLDERS;
  const inboxLimit = options.inboxLimit || 6;
  const workLimit = options.workLimit || 6;
  const blogLimit = options.blogLimit || 6;

  const counts = Object.fromEntries(folders.map((f) => [f.key, 0]));
  const inbox = [];
  const work = [];
  const blog = [];
  let total = 0;

  for (const file of files) {
    if (!file || !file.path || isHomepageFile(file.path, homepagePath)) continue;
    total += 1;

    for (const f of folders) {
      if (file.path === f.prefix || file.path.startsWith(f.prefix + "/")) {
        counts[f.key] += 1;
        break;
      }
    }

    const mtime = file.stat?.mtime || 0;
    const basename = file.basename || file.path.split("/").pop().replace(/\.md$/i, "");

    if (file.path.startsWith("100_Index_收集箱/")) {
      inbox.push({ file, path: file.path, title: basename, mtime });
    }
    if (file.path.startsWith("400_Work_工作/")) {
      const segments = file.path.split("/");
      const project = segments.length >= 3 ? segments[1] : "工作";
      work.push({ file, path: file.path, title: basename, project, mtime });
    }

    const fm = typeof getFrontmatter === "function" ? getFrontmatter(file) : null;
    const haloInfo = classifyHaloNote(fm, file.path, publishedPosts);
    if (haloInfo) {
      blog.push({
        file,
        path: file.path,
        title: haloInfo.title || basename,
        status: haloInfo.status,
        statusLabel: haloInfo.label,
        mtime,
      });
    }
  }

  const byMtimeDesc = (a, b) => (b.mtime || 0) - (a.mtime || 0);
  inbox.sort(byMtimeDesc);
  work.sort(byMtimeDesc);
  blog.sort((a, b) => {
    if (a.status !== b.status) return a.status === "draft" ? -1 : 1;
    return byMtimeDesc(a, b);
  });

  return {
    total,
    counts,
    inboxTotal: inbox.length,
    inbox: inbox.slice(0, inboxLimit),
    workTotal: work.length,
    work: work.slice(0, workLimit),
    blogTotal: blog.length,
    blogDrafts: blog.filter((b) => b.status === "draft").length,
    blog: blog.slice(0, blogLimit),
  };
}

function getFolderNotes(files, folderPrefix, options = {}) {
  const homepagePath = options.homepagePath || "";
  const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
  const limit = options.limit || 24;
  const list = [];

  for (const file of files) {
    if (!file || !file.path || isHomepageFile(file.path, homepagePath)) continue;
    if (!(file.path === folderPrefix || file.path.startsWith(folderPrefix + "/"))) continue;
    const rel = file.path.slice(folderPrefix.length + 1);
    const parts = rel.split("/");
    const subFolder = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    const title = file.basename || parts[parts.length - 1].replace(/\.md$/i, "");
    if (query && !title.toLowerCase().includes(query) && !subFolder.toLowerCase().includes(query)) {
      continue;
    }
    list.push({
      file,
      path: file.path,
      title,
      subFolder,
      mtime: file.stat?.mtime || 0,
    });
  }

  list.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  return {
    total: list.length,
    items: list.slice(0, limit),
  };
}

function registerHomeDashboard(plugin, obsidian) {
  const { MarkdownRenderChild, Notice, setIcon } = obsidian;

  class HomeDashboardChild extends MarkdownRenderChild {
    constructor(containerEl, sourcePath) {
      super(containerEl);
      this.sourcePath = sourcePath;
      this.rightTab = "work";
      this.activeFolderKey = null;
      this.folderQuery = "";
      this.refreshTimer = null;
    }

    onload() {
      this.render();
      const schedule = () => {
        if (this.refreshTimer) clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => {
          this.refreshTimer = null;
          this.render();
        }, 250);
      };
      this.registerEvent(plugin.app.vault.on("create", schedule));
      this.registerEvent(plugin.app.vault.on("delete", schedule));
      this.registerEvent(plugin.app.vault.on("rename", schedule));
      this.registerEvent(plugin.app.metadataCache.on("changed", schedule));
    }

    onunload() {
      if (this.refreshTimer) {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
      }
    }

    runCommand(commandId, fallbackNotice) {
      const ok = plugin.app.commands?.executeCommandById?.(commandId);
      if (!ok && fallbackNotice) new Notice(fallbackNotice);
    }

    async createInboxNote() {
      const folder = "100_Index_收集箱";
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
      const target = `${folder}/随手记-${stamp}.md`;
      try {
        const existing = plugin.app.vault.getAbstractFileByPath(target);
        const file = existing || await plugin.app.vault.create(target, "");
        await plugin.app.workspace.getLeaf(false).openFile(file);
      } catch (error) {
        new Notice(`创建笔记失败：${error?.message || error}`);
      }
    }

    revealFolderInExplorer(prefix) {
      const folder = plugin.app.vault.getAbstractFileByPath(prefix);
      const leaves = plugin.app.workspace.getLeavesOfType("file-explorer");
      const explorer = leaves[0]?.view;
      if (folder && explorer && typeof explorer.revealInFolder === "function") {
        explorer.revealInFolder(folder);
        plugin.app.workspace.revealLeaf(leaves[0]);
        return;
      }
      new Notice(`目录路径：${prefix}`);
    }

    toggleFolderDrawer(folderKey) {
      if (this.activeFolderKey === folderKey) {
        this.activeFolderKey = null;
        this.folderQuery = "";
      } else {
        this.activeFolderKey = folderKey;
        this.folderQuery = "";
      }
      this.render();
    }

    async openFile(file) {
      if (!file) return;
      await plugin.app.workspace.getLeaf(false).openFile(file);
    }

    render() {
      const el = this.containerEl;
      el.empty();

      const files = plugin.app.vault.getMarkdownFiles();
      const data = collectDashboardData(
        files,
        (file) => plugin.app.metadataCache.getFileCache(file)?.frontmatter,
        {
          homepagePath: this.sourcePath,
          publishedPosts: plugin.settings?.publishedPosts || {},
        }
      );

      const root = el.createDiv({ cls: "xoh-home" });

      // 1. Hero Header + Quick Actions
      const header = root.createDiv({ cls: "xoh-home-header" });
      const titleGroup = header.createDiv({ cls: "xoh-home-greeting-wrap" });
      titleGroup.createDiv({ cls: "xoh-home-greeting", text: getGreeting() });
      titleGroup.createDiv({
        cls: "xoh-home-meta",
        text: `${formatTodayHeader()} · 共 ${data.total} 篇笔记`,
      });

      const actions = header.createDiv({ cls: "xoh-home-actions" });
      const actionDefs = [
        {
          label: "今日日记",
          icon: "calendar",
          primary: true,
          onClick: () => this.runCommand("daily-notes", "未找到「日记」核心插件"),
        },
        {
          label: "新建博客",
          icon: "pen-line",
          onClick: () => this.runCommand("X-Obsidian:new-halo-article", "未找到新建博客命令"),
        },
        {
          label: "剪藏网页",
          icon: "globe",
          onClick: () => this.runCommand("X-Obsidian:clip-article", "未找到网页剪藏命令"),
        },
        {
          label: "随手记",
          icon: "file-plus",
          onClick: () => void this.createInboxNote(),
        },
      ];

      for (const act of actionDefs) {
        const btn = actions.createEl("button", {
          cls: `xoh-home-action${act.primary ? " is-primary" : ""}`,
          attr: { type: "button" },
        });
        const iconSpan = btn.createSpan({ cls: "xoh-home-action-icon" });
        setIcon(iconSpan, act.icon);
        btn.createSpan({ text: act.label });
        btn.addEventListener("click", act.onClick);
      }

      // 2. Vault Folder Stats Strip
      const stats = root.createDiv({ cls: "xoh-home-stats" });
      for (const folder of DEFAULT_FOLDERS) {
        const isActive = this.activeFolderKey === folder.key;
        const card = stats.createEl("button", {
          cls: `xoh-home-stat${isActive ? " is-active" : ""}`,
          attr: {
            type: "button",
            title: isActive ? "收起目录列表" : `展开查看「${folder.label}」`,
            "aria-expanded": String(isActive),
          },
        });
        const head = card.createDiv({ cls: "xoh-home-stat-head" });
        const iconEl = head.createSpan({ cls: "xoh-home-stat-icon" });
        setIcon(iconEl, folder.icon);
        head.createSpan({ cls: "xoh-home-stat-label", text: folder.label });
        card.createDiv({ cls: "xoh-home-stat-value", text: String(data.counts[folder.key] || 0) });
        card.addEventListener("click", () => this.toggleFolderDrawer(folder.key));
      }

      // 2.5 Inline Folder Browser Drawer (opens when a stat card is selected)
      if (this.activeFolderKey) {
        const activeFolder = DEFAULT_FOLDERS.find((f) => f.key === this.activeFolderKey);
        if (activeFolder) {
          this.renderFolderDrawer(root, files, activeFolder);
        }
      }

      // 3. Two-Column Focus Workbench
      const grid = root.createDiv({ cls: "xoh-home-grid" });

      // Left Panel: Inbox
      const inboxCard = grid.createDiv({ cls: "xoh-home-panel" });
      const inboxHead = inboxCard.createDiv({ cls: "xoh-home-panel-head" });
      const inboxTitle = inboxHead.createDiv({ cls: "xoh-home-panel-title" });
      const inboxIcon = inboxTitle.createSpan({ cls: "xoh-home-panel-icon" });
      setIcon(inboxIcon, "inbox");
      inboxTitle.createSpan({ text: "收集箱待整理" });
      inboxHead.createSpan({
        cls: `xoh-home-count${data.inboxTotal > 0 ? " is-accent" : ""}`,
        text: `${data.inboxTotal} 篇`,
      });

      if (data.inbox.length === 0) {
        inboxCard.createDiv({ cls: "xoh-home-empty", text: "收集箱已清空，状态很清爽" });
      } else {
        const list = inboxCard.createDiv({ cls: "xoh-home-list" });
        for (const item of data.inbox) {
          const row = list.createEl("button", {
            cls: "xoh-home-list-item",
            attr: { type: "button" },
          });
          row.createSpan({ cls: "xoh-home-item-title", text: item.title });
          row.createSpan({ cls: "xoh-home-item-sub", text: formatRelativeTime(item.mtime) });
          row.addEventListener("click", () => void this.openFile(item.file));
        }
      }

      // Right Panel: Work / Halo Blog switcher
      const rightCard = grid.createDiv({ cls: "xoh-home-panel" });
      const rightHead = rightCard.createDiv({ cls: "xoh-home-panel-head" });
      const switcher = rightHead.createDiv({ cls: "xoh-home-mini-tabs" });
      const workTabBtn = switcher.createEl("button", {
        cls: `xoh-home-mini-tab${this.rightTab === "work" ? " is-active" : ""}`,
        text: `工作主线 (${data.workTotal})`,
        attr: { type: "button" },
      });
      const blogTabBtn = switcher.createEl("button", {
        cls: `xoh-home-mini-tab${this.rightTab === "blog" ? " is-active" : ""}`,
        text: `Halo 博客 (${data.blogTotal})`,
        attr: { type: "button" },
      });
      workTabBtn.addEventListener("click", () => {
        if (this.rightTab !== "work") {
          this.rightTab = "work";
          this.render();
        }
      });
      blogTabBtn.addEventListener("click", () => {
        if (this.rightTab !== "blog") {
          this.rightTab = "blog";
          this.render();
        }
      });

      if (this.rightTab === "work") {
        if (data.work.length === 0) {
          rightCard.createDiv({ cls: "xoh-home-empty", text: "暂无工作目录笔记" });
        } else {
          const list = rightCard.createDiv({ cls: "xoh-home-list" });
          for (const item of data.work) {
            const row = list.createEl("button", {
              cls: "xoh-home-list-item",
              attr: { type: "button" },
            });
            const left = row.createSpan({ cls: "xoh-home-item-main" });
            left.createSpan({ cls: "xoh-home-pill", text: item.project });
            left.createSpan({ cls: "xoh-home-item-title", text: item.title });
            row.createSpan({ cls: "xoh-home-item-sub", text: formatRelativeTime(item.mtime) });
            row.addEventListener("click", () => void this.openFile(item.file));
          }
        }
      } else {
        if (data.blog.length === 0) {
          rightCard.createDiv({ cls: "xoh-home-empty", text: "暂无 Halo 博客草稿或文章" });
        } else {
          const list = rightCard.createDiv({ cls: "xoh-home-list" });
          for (const item of data.blog) {
            const row = list.createEl("button", {
              cls: "xoh-home-list-item",
              attr: { type: "button" },
            });
            const left = row.createSpan({ cls: "xoh-home-item-main" });
            left.createSpan({
              cls: `xoh-home-pill ${item.status === "published" ? "is-published" : "is-draft"}`,
              text: item.statusLabel,
            });
            left.createSpan({ cls: "xoh-home-item-title", text: item.title });
            row.createSpan({ cls: "xoh-home-item-sub", text: formatRelativeTime(item.mtime) });
            row.addEventListener("click", () => void this.openFile(item.file));
          }
        }
      }
    }

    renderFolderDrawer(root, files, folder) {
      const drawer = root.createDiv({ cls: "xoh-home-drawer" });
      const head = drawer.createDiv({ cls: "xoh-home-drawer-head" });

      const titleWrap = head.createDiv({ cls: "xoh-home-panel-title" });
      const iconEl = titleWrap.createSpan({ cls: "xoh-home-panel-icon" });
      setIcon(iconEl, folder.icon);
      titleWrap.createSpan({ text: `${folder.label}` });
      titleWrap.createSpan({ cls: "xoh-home-drawer-path", text: folder.prefix });

      const tools = head.createDiv({ cls: "xoh-home-drawer-tools" });
      const searchInput = tools.createEl("input", {
        cls: "xoh-home-drawer-search",
        attr: {
          type: "search",
          placeholder: `筛选「${folder.label}」内的笔记...`,
        },
      });
      searchInput.value = this.folderQuery;

      const revealBtn = tools.createEl("button", {
        cls: "xoh-home-icon-btn",
        attr: { type: "button", title: "在左侧文件列表中定位该目录" },
      });
      setIcon(revealBtn, "folder-open");
      revealBtn.addEventListener("click", () => this.revealFolderInExplorer(folder.prefix));

      const closeBtn = tools.createEl("button", {
        cls: "xoh-home-icon-btn",
        attr: { type: "button", title: "收起" },
      });
      setIcon(closeBtn, "x");
      closeBtn.addEventListener("click", () => {
        this.activeFolderKey = null;
        this.folderQuery = "";
        this.render();
      });

      const listContainer = drawer.createDiv({ cls: "xoh-home-drawer-body" });
      const renderList = () => {
        listContainer.empty();
        const res = getFolderNotes(files, folder.prefix, {
          homepagePath: this.sourcePath,
          query: this.folderQuery,
          limit: 30,
        });
        if (res.items.length === 0) {
          listContainer.createDiv({
            cls: "xoh-home-empty",
            text: this.folderQuery ? "没有匹配的笔记" : "该目录下暂无笔记",
          });
          return;
        }
        const list = listContainer.createDiv({ cls: "xoh-home-drawer-list" });
        for (const item of res.items) {
          const row = list.createEl("button", {
            cls: "xoh-home-list-item",
            attr: { type: "button" },
          });
          const left = row.createSpan({ cls: "xoh-home-item-main" });
          if (item.subFolder) {
            left.createSpan({ cls: "xoh-home-pill", text: item.subFolder });
          }
          left.createSpan({ cls: "xoh-home-item-title", text: item.title });
          row.createSpan({ cls: "xoh-home-item-sub", text: formatRelativeTime(item.mtime) });
          row.addEventListener("click", () => void this.openFile(item.file));
        }
        if (res.total > res.items.length) {
          listContainer.createDiv({
            cls: "xoh-home-drawer-more",
            text: `已显示最近 ${res.items.length} 篇（共 ${res.total} 篇），可输入关键词快速缩小范围`,
          });
        }
      };

      searchInput.addEventListener("input", () => {
        this.folderQuery = searchInput.value;
        renderList();
      });

      renderList();
    }
  }

  plugin.registerMarkdownCodeBlockProcessor("homedash", (_source, el, ctx) => {
    const child = new HomeDashboardChild(el, ctx.sourcePath);
    ctx.addChild(child);
  });
}

module.exports = {
  DEFAULT_FOLDERS,
  getGreeting,
  formatTodayHeader,
  formatRelativeTime,
  isHomepageFile,
  classifyHaloNote,
  collectDashboardData,
  getFolderNotes,
  registerHomeDashboard,
};
