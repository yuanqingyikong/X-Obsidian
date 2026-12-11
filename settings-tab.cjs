"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const DEFAULT_ACTIVITY_DATA_PATH = "900_Attachment_附件/909_Data/活动统计.json";
const MAX_PI_LOG_BYTES = 256 * 1024;

function maskSecret(value, visiblePrefix = 8) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "未设置";
  if (text.length <= visiblePrefix) return "*".repeat(Math.max(4, text.length));
  return `${text.slice(0, visiblePrefix)}••••`;
}

function resolveActivityDataPath(basePath, configuredPath) {
  const raw = typeof configuredPath === "string" ? configuredPath.trim() : "";
  const rel = raw || DEFAULT_ACTIVITY_DATA_PATH;
  const normalized = path.normalize(rel).replace(/^([/\\])+/, "");
  const resolved = path.resolve(basePath, normalized);
  const root = path.resolve(basePath);
  const relativeToRoot = path.relative(root, resolved);
  if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
    return path.resolve(root, DEFAULT_ACTIVITY_DATA_PATH);
  }
  return resolved;
}

async function appendBoundedLog(logPath, line, maxBytes = MAX_PI_LOG_BYTES) {
  try {
    const stat = await fs.stat(logPath).catch(() => null);
    if (stat && stat.size > maxBytes) {
      const content = await fs.readFile(logPath, "utf8").catch(() => "");
      const keepBytes = Math.floor(maxBytes / 2);
      const trimmed = content.slice(-keepBytes);
      const firstNewline = trimmed.indexOf("\n");
      const nextBase = firstNewline >= 0 ? trimmed.slice(firstNewline + 1) : trimmed;
      await fs.writeFile(logPath, nextBase + line, "utf8");
      return;
    }
    await fs.appendFile(logPath, line, "utf8");
  } catch {
    // Logging must never disrupt plugin execution.
  }
}

async function testHaloConnection(obsidian, haloUrl, haloToken) {
  const baseUrl = typeof haloUrl === "string" ? haloUrl.trim().replace(/\/+$/, "") : "";
  const token = typeof haloToken === "string" ? haloToken.trim() : "";
  if (!baseUrl || !token) {
    return { ok: false, message: "请先配置 Halo 地址和访问令牌" };
  }
  const url = `${baseUrl}/apis/content.halo.run/v1alpha1/posts?page=1&size=1`;
  try {
    const response = await obsidian.requestUrl({
      url,
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      throw: false,
    });
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, message: "Halo 连接测试成功！" };
    }
    return { ok: false, message: `连接失败（HTTP ${response.status}）` };
  } catch (error) {
    return { ok: false, message: `连接测试失败: ${error?.message || String(error)}` };
  }
}

function createDebouncer(fn, delayMs = 350) {
  let timer = null;
  const run = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void fn(...args);
    }, delayMs);
  };
  run.flush = (...args) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      return fn(...args);
    }
  };
  run.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return run;
}

function createConfirmModalClass(obsidian) {
  return class XohConfirmModal extends obsidian.Modal {
    constructor(app, options) {
      super(app);
      this.options = options;
    }

    onOpen() {
      const { modalEl, titleEl, contentEl } = this;
      modalEl.addClass("xoh-dialog");
      titleEl.empty();
      titleEl.setText(this.options.title || "确认操作");
      contentEl.empty();
      contentEl.addClass("xoh-dialog-content");
      contentEl.createEl("p", {
        cls: "xoh-dialog-summary",
        text: this.options.message || "",
      });
      const actions = contentEl.createDiv({ cls: "xoh-dialog-actions" });
      const cancelBtn = actions.createEl("button", {
        cls: "xoh-dialog-button",
        text: this.options.cancelText || "取消",
      });
      cancelBtn.addEventListener("click", () => this.close());
      const confirmBtn = actions.createEl("button", {
        cls: `xoh-dialog-button ${this.options.danger ? "mod-warning" : "mod-cta"}`,
        text: this.options.confirmText || "确认",
      });
      confirmBtn.addEventListener("click", async () => {
        this.close();
        if (typeof this.options.onConfirm === "function") {
          await this.options.onConfirm();
        }
      });
    }
  };
}

function formatDateTime(value) {
  try {
    return new Date(value).toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(value || "");
  }
}

function createSettingTab(plugin, obsidian, openers = {}) {
  const ConfirmModal = createConfirmModalClass(obsidian);

  return class XObsidianSettingTab extends obsidian.PluginSettingTab {
    constructor(app, targetPlugin) {
      super(app, targetPlugin);
      this.plugin = targetPlugin;
      this.activeTab = "settings";
      this.saveDebounced = createDebouncer(() => this.persistSettings(), 350);
    }

    async persistSettings(showNotice = false) {
      await this.plugin.saveSettings();
      if (showNotice) new obsidian.Notice("设置已保存");
    }

    scheduleSave() {
      this.saveDebounced();
    }

    hide() {
      void this.saveDebounced.flush();
    }

    display() {
      const { containerEl } = this;
      containerEl.empty();

      const root = containerEl.createDiv({ cls: "xoh-settings-root" });
      const nav = root.createDiv({ cls: "xoh-settings-nav" });
      const tabs = [
        { id: "settings", label: "设置" },
        { id: "history", label: "发布历史" },
      ];
      for (const tab of tabs) {
        const btn = nav.createEl("button", {
          cls: `xoh-settings-tab${this.activeTab === tab.id ? " is-active" : ""}`,
          text: tab.label,
          attr: { type: "button" },
        });
        btn.addEventListener("click", () => {
          if (this.activeTab === tab.id) return;
          this.activeTab = tab.id;
          this.display();
        });
      }

      const content = root.createDiv({ cls: "xoh-settings-content" });
      if (this.activeTab === "history") {
        this.renderHistory(content);
      } else {
        this.renderSettings(content);
      }
    }

    createRow(parent, name, description, extraCls = "") {
      const row = parent.createDiv({
        cls: `xoh-setting-row${extraCls ? " " + extraCls : ""}`,
      });
      const info = row.createDiv({ cls: "xoh-setting-info" });
      info.createDiv({ cls: "xoh-setting-name", text: name });
      const descEl = info.createDiv({ cls: "xoh-setting-desc" });
      if (typeof description === "string") descEl.setText(description);
      const control = row.createDiv({ cls: "xoh-setting-control" });
      return { row, info, descEl, control };
    }

    createToggle(control, checked, onChange) {
      const input = control.createEl("input", {
        cls: "xoh-toggle",
        attr: { type: "checkbox" },
      });
      input.checked = Boolean(checked);
      input.addEventListener("change", () => {
        void onChange(input.checked);
      });
      return input;
    }

    renderSettings(container) {
      const s = this.plugin.settings;

      // 1. 外观与博客配色
      container.createEl("h2", { cls: "xoh-section-title", text: "外观与博客配色" });
      {
        const paletteEnabled = s.haloPaletteEnabled !== false;
        const siteLabel = s.haloPaletteCache?.site || s.haloUrl || "未配置博客地址";
        const { control } = this.createRow(
          container,
          "跟随博客配色",
          `自动同步 Halo 博客的浅色与深色主题变量（当前来源：${siteLabel}）`
        );
        const syncBtn = control.createEl("button", {
          cls: "xoh-btn",
          text: "同步配色",
          attr: { type: "button" },
        });
        syncBtn.disabled = !paletteEnabled;
        syncBtn.addEventListener("click", () => {
          if (this.plugin._blogPalette) {
            void this.plugin._blogPalette.refresh(true);
          } else {
            new obsidian.Notice("博客配色模块尚未就绪");
          }
        });
        this.createToggle(control, paletteEnabled, async (checked) => {
          s.haloPaletteEnabled = checked;
          syncBtn.disabled = !checked;
          if (this.plugin._blogPalette) {
            this.plugin._blogPalette.apply();
            if (checked) void this.plugin._blogPalette.refresh(true);
          }
          await this.persistSettings();
          new obsidian.Notice(checked ? "已启用博客配色。" : "已恢复 Obsidian 主题配色。");
        });
      }

      // 2. 笔记卡片设置
      container.createEl("h2", { cls: "xoh-section-title", text: "笔记卡片设置" });
      {
        const { control } = this.createRow(
          container,
          "封面图片来源",
          "选择笔记卡片中封面显示的图片来源"
        );
        const select = control.createEl("select", { cls: "xoh-select" });
        for (const [val, label] of [
          ["none", "不显示图片"],
          ["local", "本地附件文件夹"],
          ["api", "网络图片 API"],
        ]) {
          select.createEl("option", { value: val, text: label });
        }
        select.value = s.imageSource || "none";
        select.addEventListener("change", async () => {
          s.imageSource = select.value;
          await this.persistSettings();
          this.display();
        });
      }

      if (s.imageSource && s.imageSource !== "none") {
        const { control } = this.createRow(
          container,
          "封面图片尺寸",
          "设置笔记卡片中显示的封面图片尺寸"
        );
        const sizeWrap = control.createDiv({ cls: "xoh-size-inputs" });
        const addNum = (label, key, placeholder) => {
          const group = sizeWrap.createDiv({ cls: "xoh-size-group" });
          group.createEl("label", { text: label });
          const input = group.createEl("input", {
            cls: "xoh-num-input",
            attr: { type: "number", min: "50", max: "800", placeholder },
          });
          input.value = String(s[key] ?? placeholder);
          input.addEventListener("input", () => {
            const num = Number(input.value);
            if (!Number.isNaN(num)) {
              s[key] = num;
              this.scheduleSave();
            }
          });
          group.createEl("span", { text: "px" });
        };
        addNum("宽度", "imageWidth", "200");
        addNum("高度", "imageHeight", "200");
      }

      if (s.imageSource === "local") {
        const { control } = this.createRow(
          container,
          "附件文件夹路径",
          "指定包含图片的附件文件夹路径（相对于仓库根目录）"
        );
        const input = control.createEl("input", {
          cls: "xoh-text-input",
          attr: { type: "text", placeholder: "例如：900_Attachment_附件" },
        });
        input.value = s.attachmentFolderPath || "";
        input.addEventListener("input", () => {
          s.attachmentFolderPath = input.value;
          this.scheduleSave();
        });
      }

      if (s.imageSource === "api") {
        const { control } = this.createRow(
          container,
          "封面图片来源地址",
          "输入返回随机图片的 API 地址"
        );
        const input = control.createEl("input", {
          cls: "xoh-text-input",
          attr: { type: "text", placeholder: "例如：https://picsum.photos/200" },
        });
        input.value = s.imageApiUrl || "";
        input.addEventListener("input", () => {
          s.imageApiUrl = input.value;
          this.scheduleSave();
        });
      }

      // 3. 热力图与活动统计
      container.createEl("h2", { cls: "xoh-section-title", text: "热力图与活动统计" });
      {
        const snap = this.plugin.activity?.snapshot?.();
        const recordedDays = snap ? Object.keys(snap.counts || {}).length : 0;
        const { control } = this.createRow(
          container,
          "活动统计文件路径",
          `相对于仓库根目录的 JSON 数据文件（当前已记录 ${recordedDays} 天，修改后重载插件生效）`
        );
        const input = control.createEl("input", {
          cls: "xoh-text-input",
          attr: { type: "text", placeholder: DEFAULT_ACTIVITY_DATA_PATH },
        });
        input.value = s.activityDataPath || DEFAULT_ACTIVITY_DATA_PATH;
        input.addEventListener("input", () => {
          s.activityDataPath = input.value.trim() || DEFAULT_ACTIVITY_DATA_PATH;
          this.scheduleSave();
        });
      }

      {
        const { row } = this.createRow(
          container,
          "活跃度阈值",
          "设置不同活跃度等级的阈值（每日修改次数）",
          "is-stacked-head"
        );
        row.querySelector(".xoh-setting-control")?.remove();
        const box = container.createDiv({ cls: "xoh-grid-box" });
        const grid = box.createDiv({ cls: "xoh-threshold-grid" });
        const thresholds = Array.isArray(s.heatMapThresholds) ? s.heatMapThresholds : [1, 3, 5, 10];
        s.heatMapThresholds = thresholds;
        thresholds.forEach((val, idx) => {
          const item = grid.createDiv({ cls: "xoh-threshold-card" });
          item.createEl("label", { text: `等级 ${idx + 1}` });
          const input = item.createEl("input", {
            cls: "xoh-num-input",
            attr: { type: "number", min: "0", placeholder: String(val) },
          });
          input.value = String(val);
          input.addEventListener("input", () => {
            const num = Number(input.value);
            if (!Number.isNaN(num)) {
              thresholds[idx] = num;
              this.scheduleSave();
            }
          });
          item.createEl("span", { text: "次" });
        });
      }

      {
        const { row } = this.createRow(
          container,
          "活跃度颜色",
          "设置不同活跃度等级对应的热力图色块",
          "is-stacked-head"
        );
        row.querySelector(".xoh-setting-control")?.remove();
        const box = container.createDiv({ cls: "xoh-grid-box" });
        const grid = box.createDiv({ cls: "xoh-color-grid" });
        const colors = Array.isArray(s.heatMapColors)
          ? s.heatMapColors
          : ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"];
        s.heatMapColors = colors;
        colors.forEach((val, idx) => {
          const item = grid.createDiv({ cls: "xoh-color-card" });
          item.createEl("label", { text: `等级 ${idx}` });
          const input = item.createEl("input", {
            cls: "xoh-color-input",
            attr: { type: "color" },
          });
          input.value = val;
          input.addEventListener("input", () => {
            colors[idx] = input.value;
            this.scheduleSave();
          });
        });
      }

      // 4. Halo 博客设置
      container.createEl("h2", { cls: "xoh-section-title", text: "Halo 博客设置" });
      {
        const configured = Boolean(s.haloUrl && s.haloToken);
        const { control } = this.createRow(
          container,
          "Halo 博客连接状态",
          configured ? `已配置 · ${s.haloUrl}` : "未配置"
        );
        const cfgBtn = control.createEl("button", {
          cls: "xoh-btn",
          text: "配置",
          attr: { type: "button" },
        });
        cfgBtn.addEventListener("click", () => {
          if (typeof openers.openHalo === "function") {
            openers.openHalo();
          } else {
            new obsidian.Notice("Halo 配置窗口不可用");
          }
        });
      }

      if (s.haloUrl && s.haloToken) {
        const { descEl, control } = this.createRow(
          container,
          "当前配置",
          "",
          "is-align-top"
        );
        const card = descEl.createDiv({ cls: "xoh-summary-card" });
        const addLine = (k, v) => {
          const line = card.createDiv({ cls: "xoh-summary-line" });
          line.createEl("strong", { text: k });
          line.createEl("span", { text: v });
        };
        addLine("博客地址", s.haloUrl);
        addLine("访问令牌", maskSecret(s.haloToken, 10));
        if (s.haloDefaultCategory) addLine("默认分类", s.haloDefaultCategory);
        if (Array.isArray(s.haloDefaultTags) && s.haloDefaultTags.length > 0) {
          addLine("默认标签", s.haloDefaultTags.join(", "));
        }
        addLine("自动发布", s.haloAutoPublish ? "是" : "否");

        const testBtn = control.createEl("button", {
          cls: "xoh-btn",
          text: "测试连接",
          attr: { type: "button" },
        });
        testBtn.addEventListener("click", async () => {
          testBtn.disabled = true;
          testBtn.setText("测试中...");
          try {
            const result = await testHaloConnection(obsidian, s.haloUrl, s.haloToken);
            new obsidian.Notice(result.message);
          } finally {
            testBtn.disabled = false;
            testBtn.setText("测试连接");
          }
        });
      }

      // 5. 图片上传设置（又拍云）
      container.createEl("h2", { cls: "xoh-section-title", text: "图片上传设置" });
      {
        const upyunReady = Boolean(s.upyunBucket && s.upyunOperator && s.upyunPassword && s.upyunDomain);
        const { descEl, control } = this.createRow(
          container,
          "又拍云存储",
          upyunReady ? "" : "未配置又拍云存储（用于文章发布时自动上传本地图片）",
          upyunReady ? "is-align-top" : ""
        );
        if (upyunReady) {
          const card = descEl.createDiv({ cls: "xoh-summary-card" });
          const addLine = (k, v) => {
            const line = card.createDiv({ cls: "xoh-summary-line" });
            line.createEl("strong", { text: k });
            line.createEl("span", { text: v });
          };
          addLine("服务名称", s.upyunBucket);
          addLine("操作员", s.upyunOperator);
          addLine("加速域名", s.upyunDomain);
          if (s.upyunPath) addLine("上传目录", s.upyunPath);
        }
        const cfgBtn = control.createEl("button", {
          cls: "xoh-btn",
          text: "配置",
          attr: { type: "button" },
        });
        cfgBtn.addEventListener("click", () => {
          if (typeof openers.openUpyun === "function") {
            openers.openUpyun();
          } else {
            new obsidian.Notice("又拍云配置窗口不可用");
          }
        });
      }

      // 6. 文章归档设置
      container.createEl("h2", { cls: "xoh-section-title", text: "文章归档设置" });
      {
        const { control } = this.createRow(
          container,
          "启用文章归档",
          "发布文章后，将文章复制到指定路径作为归档版本"
        );
        this.createToggle(control, s.enableArchive, async (checked) => {
          s.enableArchive = checked;
          await this.persistSettings();
          this.display();
        });
      }

      if (s.enableArchive) {
        const { control } = this.createRow(
          container,
          "归档文件夹路径",
          "指定归档文件的保存路径（相对于仓库根目录）"
        );
        const input = control.createEl("input", {
          cls: "xoh-text-input",
          attr: { type: "text", placeholder: "例如：Archives" },
        });
        input.value = s.archiveFolderPath || "";
        input.addEventListener("input", () => {
          s.archiveFolderPath = input.value;
          this.scheduleSave();
        });
      }

      // 7. Pi 桥接
      if (typeof this.plugin.getPiBridgeInfo === "function") {
        container.createEl("h2", { cls: "xoh-section-title", text: "Pi 桥接" });
        const info = typeof this.plugin.getPiBridgeInfo === "function"
          ? this.plugin.getPiBridgeInfo()
          : null;
        const statusText = info
          ? info.enabled
            ? info.running
              ? `运行中 · 127.0.0.1:${info.port}${info.allowWrite ? "（允许写入）" : "（只读）"}`
              : `已启用但未运行（端口 ${info.port}）`
            : "已关闭"
          : "状态未知";
        const { control } = this.createRow(
          container,
          "本地桥接服务",
          `让 pi 通过本机受控接口读写当前仓库 · 状态：${statusText}`
        );
        const restartBtn = control.createEl("button", {
          cls: "xoh-btn",
          text: "重启服务",
          attr: { type: "button" },
        });
        restartBtn.addEventListener("click", async () => {
          if (typeof this.plugin.setupPiBridge === "function") {
            await this.plugin.setupPiBridge();
            this.display();
          }
        });
        const openBtn = control.createEl("button", {
          cls: "xoh-btn",
          text: "打开设置",
          attr: { type: "button" },
        });
        openBtn.addEventListener("click", () => {
          if (typeof openers.openPiBridge === "function") {
            openers.openPiBridge();
          } else {
            new obsidian.Notice("Pi 桥接设置窗口不可用");
          }
        });
      }

      // 8. 高级设置
      container.createEl("h2", { cls: "xoh-section-title", text: "高级设置" });
      {
        const { control } = this.createRow(
          container,
          "启用调试模式",
          "启用后将显示更详细的日志信息，有助于排查问题"
        );
        this.createToggle(control, s.debugMode, async (checked) => {
          s.debugMode = checked;
          await this.persistSettings();
        });
      }

      {
        const { control } = this.createRow(
          container,
          "启用日志",
          "是否在控制台输出插件日志信息"
        );
        this.createToggle(control, s.enableLogging, async (checked) => {
          s.enableLogging = checked;
          await this.persistSettings();
          this.display();
        });
      }

      if (s.enableLogging) {
        const { control } = this.createRow(
          container,
          "日志级别",
          "设置日志输出的详细程度"
        );
        const select = control.createEl("select", { cls: "xoh-select" });
        for (const [val, label] of [
          ["debug", "调试 (Debug)"],
          ["info", "信息 (Info)"],
          ["warn", "警告 (Warn)"],
          ["error", "错误 (Error)"],
        ]) {
          select.createEl("option", { value: val, text: label });
        }
        select.value = s.logLevel || "info";
        select.addEventListener("change", async () => {
          s.logLevel = select.value;
          await this.persistSettings();
        });
      }

      const footer = container.createDiv({ cls: "xoh-settings-footer" });
      footer.createEl("span", {
        cls: "xoh-autosave-hint",
        text: "所有修改会自动保存",
      });
      const saveBtn = footer.createEl("button", {
        cls: "xoh-btn mod-cta",
        text: "立即保存",
        attr: { type: "button" },
      });
      saveBtn.addEventListener("click", async () => {
        this.saveDebounced.cancel();
        await this.persistSettings(true);
      });
    }

    renderHistory(container) {
      const history = typeof this.plugin.getPublishHistory === "function"
        ? this.plugin.getPublishHistory()
        : [];
      const wrap = container.createDiv({ cls: "xoh-history-tab" });
      const header = wrap.createDiv({ cls: "xoh-history-header" });
      header.createEl("h2", { text: `发布历史记录（${history.length}）` });

      if (history.length > 0) {
        const clearBtn = header.createEl("button", {
          cls: "xoh-btn-danger",
          text: "清除历史记录",
          attr: { type: "button" },
        });
        clearBtn.addEventListener("click", () => {
          new ConfirmModal(this.app, {
            title: "清除发布历史",
            message: "确定要清除所有发布历史记录吗？此操作不可撤销。",
            confirmText: "确认清除",
            danger: true,
            onConfirm: () => {
              this.plugin.clearPublishHistory();
              new obsidian.Notice("发布历史记录已清除");
              this.display();
            },
          }).open();
        });
      }

      if (history.length === 0) {
        wrap.createDiv({ cls: "xoh-history-empty", text: "暂无发布记录" });
        return;
      }

      const list = wrap.createDiv({ cls: "xoh-history-list" });
      for (const item of history) {
        const card = list.createDiv({
          cls: `xoh-history-item${item.success ? " is-success" : ""}`,
        });
        const top = card.createDiv({ cls: "xoh-history-item-top" });
        top.createEl("span", { cls: "xoh-history-file", text: item.fileName || "未命名文件" });
        top.createEl("span", { cls: "xoh-history-time", text: formatDateTime(item.publishTime) });

        if (item.postName) {
          card.createDiv({ cls: "xoh-history-post", text: item.postName });
        }
        if (item.error) {
          card.createDiv({ cls: "xoh-history-error", text: item.error });
        }

        const badges = card.createDiv({ cls: "xoh-history-badges" });
        badges.createEl("span", {
          cls: `xoh-badge ${item.success ? "is-success" : "is-failed"}`,
          text: item.success ? "发布成功" : "发布失败",
        });
        if (item.isUpdate) {
          badges.createEl("span", { cls: "xoh-badge is-neutral", text: "更新" });
        }
      }
    }
  };
}

module.exports = {
  DEFAULT_ACTIVITY_DATA_PATH,
  MAX_PI_LOG_BYTES,
  maskSecret,
  resolveActivityDataPath,
  appendBoundedLog,
  testHaloConnection,
  createDebouncer,
  createSettingTab,
};
