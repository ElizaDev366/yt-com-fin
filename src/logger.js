import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "./config.js";
import { ensureDir, nowIso } from "./utils.js";

export const LOG_PATH = path.join(DATA_DIR, "app.log");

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

export function log(event, details = {}) {
  const entry = {
    at: nowIso(),
    event,
    ...cleanValue(details),
  };
  try {
    ensureDir(DATA_DIR);
    fs.appendFileSync(LOG_PATH, `${JSON.stringify(entry)}\n`);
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

export function readRecentLogs(limit = 200) {
  const cappedLimit = Math.max(1, Math.min(Number(limit) || 200, 1000));
  try {
    if (!fs.existsSync(LOG_PATH)) return [];
    return fs
      .readFileSync(LOG_PATH, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-cappedLimit)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { at: "", event: "log.parse.failed", line: cleanString(line) };
        }
      });
  } catch (error) {
    return [cleanValue(error)];
  }
}
