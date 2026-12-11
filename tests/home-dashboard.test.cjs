"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  getGreeting,
  formatRelativeTime,
  isHomepageFile,
  classifyHaloNote,
  collectDashboardData,
  getFolderNotes,
} = require("../home-dashboard.cjs");

test("getGreeting returns appropriate greeting for time of day", () => {
  assert.equal(getGreeting(new Date("2026-12-10T08:00:00")), "早安");
  assert.equal(getGreeting(new Date("2026-12-10T12:30:00")), "午安");
  assert.equal(getGreeting(new Date("2026-12-10T15:00:00")), "下午好");
  assert.equal(getGreeting(new Date("2026-12-10T20:00:00")), "晚上好");
});

test("formatRelativeTime formats recent timestamps cleanly", () => {
  const now = 1_700_000_000_000;
  assert.equal(formatRelativeTime(now - 20_000, now), "刚刚");
  assert.equal(formatRelativeTime(now - 15 * 60_000, now), "15 分钟前");
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), "3 小时前");
  assert.equal(formatRelativeTime(now - 25 * 3600_000, now), "昨天");
  assert.equal(formatRelativeTime(now - 5 * 86400_000, now), "5 天前");
});

test("classifyHaloNote distinguishes drafts, published posts, and regular notes", () => {
  assert.equal(classifyHaloNote({}, "300_Note_笔记/普通.md", {}), null);
  const draft = classifyHaloNote({ haloTemplate: 1, publish: false, title: "草稿标题" }, "100_Index_收集箱/draft.md", {});
  assert.deepEqual(draft, { status: "draft", label: "草稿", title: "草稿标题" });
  const published = classifyHaloNote({ publish: true }, "300_Note_笔记/pub.md", {});
  assert.equal(published.status, "published");
  assert.equal(published.label, "已发布");
});

test("collectDashboardData excludes homepage, counts folders, and prioritizes blog drafts", () => {
  const files = [
    { path: "100_Index_收集箱/主页.md", basename: "主页", stat: { mtime: 500 } },
    { path: "100_Index_收集箱/待整理.md", basename: "待整理", stat: { mtime: 400 } },
    { path: "200_Day_日记/2026年/2026-12-10.md", basename: "2026-12-10", stat: { mtime: 300 } },
    { path: "400_Work_工作/资管系统/需求.md", basename: "需求", stat: { mtime: 350 } },
    { path: "300_Note_笔记/已发文章.md", basename: "已发文章", stat: { mtime: 450 } },
  ];
  const fmMap = {
    "100_Index_收集箱/待整理.md": { haloTemplate: 1, publish: false },
    "300_Note_笔记/已发文章.md": { publish: true, title: "正式标题" },
  };
  const data = collectDashboardData(files, (f) => fmMap[f.path], {
    homepagePath: "100_Index_收集箱/主页.md",
  });

  assert.equal(isHomepageFile("100_Index_收集箱/主页.md"), true);
  assert.equal(data.total, 4);
  assert.equal(data.counts.inbox, 1);
  assert.equal(data.counts.daily, 1);
  assert.equal(data.counts.notes, 1);
  assert.equal(data.counts.work, 1);
  assert.equal(data.work[0].project, "资管系统");
  assert.equal(data.blog.length, 2);
  assert.equal(data.blog[0].status, "draft");
  assert.equal(data.blog[1].title, "正式标题");
});

test("getFolderNotes filters by folder prefix, subfolder, and keyword query", () => {
  const files = [
    { path: "400_Work_工作/资管系统/需求评审.md", basename: "需求评审", stat: { mtime: 300 } },
    { path: "400_Work_工作/传媒/排期.md", basename: "排期", stat: { mtime: 500 } },
    { path: "300_Note_笔记/其他.md", basename: "其他", stat: { mtime: 600 } },
  ];
  const allWork = getFolderNotes(files, "400_Work_工作");
  assert.equal(allWork.total, 2);
  assert.equal(allWork.items[0].title, "排期");
  assert.equal(allWork.items[0].subFolder, "传媒");

  const filtered = getFolderNotes(files, "400_Work_工作", { query: "资管" });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].title, "需求评审");
});
