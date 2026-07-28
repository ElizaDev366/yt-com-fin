import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function nowIso() {
  return new Date().toISOString();
}

export function stableId(value) {
  return crypto.createHash("sha1").update(value).digest("hex");
}

export function readLineFile(filePath) {
  return fs
    .readFileSync(path.resolve(filePath), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

export function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

export function parseLines(value) {
  if (Array.isArray(value)) return value.flatMap((item) => parseLines(item));
  if (!value) return [];
  return String(value)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function unique(values) {
  return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
}

export function commentUrl(videoId, commentId) {
  const url = new URL("https://www.youtube.com/watch");
  url.searchParams.set("v", videoId);
  if (commentId) url.searchParams.set("lc", commentId);
  return url.toString();
}

export function makeExcerpt(text, needles = [], context = 120) {
  const source = String(text || "").replace(/\s+/g, " ").trim();
  if (!source) return "";
  const lower = source.toLowerCase();
  let index = -1;

  for (const needle of needles) {
    const clean = String(needle || "").trim().toLowerCase();
    if (!clean) continue;
    index = lower.indexOf(clean);
    if (index !== -1) break;
  }

  if (index === -1) return source.length > context * 2 ? `${source.slice(0, context * 2)}...` : source;
  const start = Math.max(0, index - context);
  const end = Math.min(source.length, index + context);
  return `${start > 0 ? "..." : ""}${source.slice(start, end)}${end < source.length ? "..." : ""}`;
}
