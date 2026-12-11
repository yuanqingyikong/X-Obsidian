"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  DEFAULT_ACTIVITY_DATA_PATH,
  maskSecret,
  resolveActivityDataPath,
  appendBoundedLog,
  testHaloConnection,
  createDebouncer,
} = require("../settings-tab.cjs");

test("maskSecret hides credentials safely without leaking short tokens", () => {
  assert.equal(maskSecret(""), "未设置");
  assert.equal(maskSecret("short", 8), "*****");
  assert.equal(maskSecret("pat_1234567890abcdef", 10), "pat_123456••••");
});

test("resolveActivityDataPath uses configured vault path and blocks directory traversal", () => {
  const vaultRoot = path.resolve("E:/vault");
  assert.equal(
    resolveActivityDataPath(vaultRoot, ""),
    path.resolve(vaultRoot, DEFAULT_ACTIVITY_DATA_PATH)
  );
  assert.equal(
    resolveActivityDataPath(vaultRoot, "custom/activity.json"),
    path.resolve(vaultRoot, "custom/activity.json")
  );
  assert.equal(
    resolveActivityDataPath(vaultRoot, "../../outside.json"),
    path.resolve(vaultRoot, DEFAULT_ACTIVITY_DATA_PATH)
  );
});

test("appendBoundedLog caps log file growth once maxBytes is exceeded", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "xoh-log-test-"));
  const logFile = path.join(tmpDir, "pi.log");
  try {
    for (let i = 0; i < 40; i++) {
      await appendBoundedLog(logFile, `2026-12-10T00:00:00Z entry-${String(i).padStart(2, "0")}\n`, 256);
    }
    const content = await fs.readFile(logFile, "utf8");
    const stat = await fs.stat(logFile);
    assert.ok(stat.size <= 320, `expected bounded log size, got ${stat.size}`);
    assert.ok(content.includes("entry-39"), "latest log entry should be preserved");
    assert.ok(!content.includes("entry-00"), "oldest log entries should be trimmed");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("testHaloConnection uses Obsidian requestUrl with Bearer auth and handles errors", async () => {
  let captured = null;
  const mockObsidian = {
    requestUrl: async (req) => {
      captured = req;
      return { status: 200, text: "{}" };
    },
  };
  const missing = await testHaloConnection(mockObsidian, "", "token");
  assert.equal(missing.ok, false);

  const ok = await testHaloConnection(mockObsidian, "https://example.com/", "secret-token");
  assert.equal(ok.ok, true);
  assert.equal(captured.url, "https://example.com/apis/content.halo.run/v1alpha1/posts?page=1&size=1");
  assert.equal(captured.headers.Authorization, "Bearer secret-token");

  const fail = await testHaloConnection(
    { requestUrl: async () => ({ status: 401, text: "Unauthorized" }) },
    "https://example.com",
    "bad"
  );
  assert.equal(fail.ok, false);
  assert.match(fail.message, /401/);
});

test("createDebouncer coalesces rapid calls and supports flush", async () => {
  let calls = 0;
  const debounced = createDebouncer(() => { calls += 1; }, 40);
  debounced();
  debounced();
  debounced();
  assert.equal(calls, 0);
  debounced.flush();
  assert.equal(calls, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(calls, 1);
});
