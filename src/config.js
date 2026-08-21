import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, ".env");
  if (!fs.existsSync(envPath)) return;

  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = rawValue.replace(/^["']|["']$/g, "");
  }
}

loadDotEnv();

export const DATA_DIR = path.resolve(
  ROOT_DIR,
  process.env.YT_COMMENT_SEARCH_DATA_DIR || "data",
);
export const DB_PATH = path.join(DATA_DIR, "comments.sqlite3");
export const PORT = Number(process.env.PORT || 3333);
export const HOST = process.env.HOST || "127.0.0.1";
export const APP_BASE_URL = (process.env.APP_BASE_URL || "").replace(/\/+$/, "");
export const SESSION_COOKIE_SECURE = process.env.SESSION_COOKIE_SECURE === "true";
export const LOCAL_AUTH_ENABLED = process.env.LOCAL_AUTH_ENABLED !== "false";
export const AUTH_ALLOWED_PROVIDERS = (process.env.AUTH_ALLOWED_PROVIDERS || "google,apple")
  .split(",")
  .map((provider) => provider.trim().toLowerCase())
  .filter(Boolean);
export const PUBLIC_REGISTRATION_ENABLED = process.env.PUBLIC_REGISTRATION_ENABLED === "true";
export const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || "";
export const YOUTUBE_DAILY_QUOTA_UNITS = Number(process.env.YOUTUBE_DAILY_QUOTA_UNITS || 10000);
export const REGEX_SEARCH_TIMEOUT_MS = Math.max(
  250,
  Math.min(Number(process.env.YT_COMMENT_SEARCH_REGEX_TIMEOUT_MS) || 5000, 30000),
);

export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";

export const APPLE_CLIENT_ID = process.env.APPLE_CLIENT_ID || "";
export const APPLE_CLIENT_SECRET = process.env.APPLE_CLIENT_SECRET || "";
export const APPLE_TEAM_ID = process.env.APPLE_TEAM_ID || "";
export const APPLE_KEY_ID = process.env.APPLE_KEY_ID || "";
export const APPLE_PRIVATE_KEY = process.env.APPLE_PRIVATE_KEY || "";
export const APPLE_PRIVATE_KEY_PATH = process.env.APPLE_PRIVATE_KEY_PATH || "";
