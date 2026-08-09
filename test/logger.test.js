import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readRecentLogFile } from "../src/logger.js";

test("readRecentLogFile reads only the requested tail across UTF-8 chunk boundaries", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ytcs-logger-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const logPath = path.join(directory, "app.log");
  const entries = Array.from({ length: 20 }, (_, index) => ({
    at: `2026-08-03T22:58:${String(index).padStart(2, "0")}.000Z`,
    event: "test.entry",
    index,
    message: `entry ${index} 💤`,
  }));
  fs.writeFileSync(logPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

  const result = readRecentLogFile(logPath, 3, { chunkBytes: 1024, maxReadBytes: 4096 });

  assert.deepEqual(result, entries.slice(-3));
});

test("readRecentLogFile does not read the body of a large historical prefix", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ytcs-logger-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const logPath = path.join(directory, "app.log");
  const oldEntry = `${JSON.stringify({ event: "old", payload: "x".repeat(1000) })}\n`;
  const recentEntries = Array.from({ length: 5 }, (_, index) => ({ event: "recent", index }));
  fs.writeFileSync(logPath, oldEntry.repeat(10_000));
  fs.appendFileSync(logPath, `${recentEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

  const result = readRecentLogFile(logPath, 5, { chunkBytes: 1024, maxReadBytes: 4096 });

  assert.deepEqual(result, recentEntries);
});
