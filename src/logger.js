import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "./config.js";
import { ensureDir, nowIso } from "./utils.js";

export const LOG_PATH = path.join(DATA_DIR, "app.log");

const LOG_MAX_BYTES = Math.max(
  1024 * 1024,
  Math.floor(Number(process.env.YT_COMMENT_SEARCH_LOG_MAX_BYTES) || 32 * 1024 * 1024),
);
const LOG_BACKUP_COUNT = Math.max(
  1,
  Math.floor(Number(process.env.YT_COMMENT_SEARCH_LOG_BACKUP_COUNT) || 3),
);
const LOG_TAIL_CHUNK_BYTES = 64 * 1024;
const LOG_TAIL_MAX_BYTES = 8 * 1024 * 1024;
let currentLogBytes = null;

const REDACTED_KEYS = new Set([
  "apikey",
  "api_key",
  "authorization",
  "clientsecret",
  "client_secret",
  "cookie",
  "key",
  "password",
  "privatekey",
  "private_key",
  "secret",
  "token",
  "ytcs_session",
]);

function shouldRedact(key) {
  return REDACTED_KEYS.has(String(key || "").replace(/[^A-Za-z0-9_]/g, "").toLowerCase());
}

function cleanString(value) {
  const text = String(value)
    .replace(/([?&]key=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(AIza)[A-Za-z0-9_-]+/g, "$1[redacted]");
  return text.length > 700 ? `${text.slice(0, 700)}...` : text;
}

function cleanValue(value, key = "") {
  if (shouldRedact(key)) return "[redacted]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return cleanString(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: cleanString(value.message),
      status: value.status,
      reason: value.reason,
      stack: cleanString(value.stack || ""),
    };
  }
  if (Array.isArray(value)) {
    if (value.length > 40) {
      return {
        count: value.length,
        sample: value.slice(0, 10).map((item) => cleanValue(item)),
      };
    }
    return value.map((item) => cleanValue(item));
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, cleanValue(entryValue, entryKey)]),
    );
  }
  return cleanString(value);
}

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

function rotateLogsIfNeeded(incomingBytes) {
  if (currentLogBytes === null) currentLogBytes = fileSize(LOG_PATH);
  if (currentLogBytes + incomingBytes <= LOG_MAX_BYTES) return;

  const oldestPath = `${LOG_PATH}.${LOG_BACKUP_COUNT}`;
  if (fs.existsSync(oldestPath)) fs.unlinkSync(oldestPath);
  for (let index = LOG_BACKUP_COUNT - 1; index >= 1; index -= 1) {
    const sourcePath = `${LOG_PATH}.${index}`;
    if (fs.existsSync(sourcePath)) fs.renameSync(sourcePath, `${LOG_PATH}.${index + 1}`);
  }
  if (fs.existsSync(LOG_PATH)) fs.renameSync(LOG_PATH, `${LOG_PATH}.1`);
  currentLogBytes = 0;
  console.log(`[${nowIso()}] logger.rotated path=${LOG_PATH} maxBytes=${LOG_MAX_BYTES}`);
}

export function log(event, details = {}) {
  const entry = {
    at: nowIso(),
    event,
    ...cleanValue(details),
  };
  const line = `${JSON.stringify(entry)}\n`;
  try {
    ensureDir(DATA_DIR);
    try {
      rotateLogsIfNeeded(Buffer.byteLength(line));
    } catch (error) {
      currentLogBytes = null;
      console.error("logger.rotate.failed", error);
    }
    fs.appendFileSync(LOG_PATH, line);
    if (currentLogBytes !== null) currentLogBytes += Buffer.byteLength(line);
  } catch (error) {
    console.error("logger.write.failed", error);
  }

  const summary = Object.entries(entry)
    .filter(([key]) => !["at", "event", "stack"].includes(key))
    .slice(0, 8)
    .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : value}`)
    .join(" ");
  console.log(`[${entry.at}] ${event}${summary ? ` ${summary}` : ""}`);
  return entry;
}

export function readRecentLogFile(
  filePath,
  limit = 200,
  { chunkBytes = LOG_TAIL_CHUNK_BYTES, maxReadBytes = LOG_TAIL_MAX_BYTES } = {},
) {
  const cappedLimit = Math.max(1, Math.min(Number(limit) || 200, 1000));
  const cappedChunkBytes = Math.max(1024, Math.floor(Number(chunkBytes) || LOG_TAIL_CHUNK_BYTES));
  const cappedMaxReadBytes = Math.max(
    cappedChunkBytes,
    Math.floor(Number(maxReadBytes) || LOG_TAIL_MAX_BYTES),
  );
  let fileDescriptor;
  try {
    fileDescriptor = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fileDescriptor).size;
    if (!size) return [];

    const chunks = [];
    let position = size;
    let bytesRead = 0;
    let newlineCount = 0;
    while (position > 0 && bytesRead < cappedMaxReadBytes && newlineCount <= cappedLimit) {
      const readLength = Math.min(cappedChunkBytes, position, cappedMaxReadBytes - bytesRead);
      position -= readLength;
      const buffer = Buffer.allocUnsafe(readLength);
      const actualBytesRead = fs.readSync(fileDescriptor, buffer, 0, readLength, position);
      const chunk = actualBytesRead === readLength ? buffer : buffer.subarray(0, actualBytesRead);
      chunks.unshift(chunk);
      bytesRead += actualBytesRead;
      for (const byte of chunk) {
        if (byte === 10) newlineCount += 1;
      }
      if (actualBytesRead === 0) break;
    }

    const reachedStart = position === 0;
    const lines = Buffer.concat(chunks)
      .toString("utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    if (!reachedStart) lines.shift();

    return lines.slice(-cappedLimit)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { at: "", event: "log.parse.failed", line: cleanString(line) };
        }
      });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    return [cleanValue(error)];
  } finally {
    if (fileDescriptor !== undefined) fs.closeSync(fileDescriptor);
  }
}

export function readRecentLogs(limit = 200) {
  return readRecentLogFile(LOG_PATH, limit);
}
