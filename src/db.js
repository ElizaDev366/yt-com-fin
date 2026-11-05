import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { DATA_DIR, DB_PATH, REGEX_SEARCH_TIMEOUT_MS, YOUTUBE_DAILY_QUOTA_UNITS } from "./config.js";
import { assertSafeRegexPattern, compileMatchers, findTermMatches, ftsQuery, parseSearchTokens } from "./query.js";
import { commentUrl, ensureDir, makeExcerpt, nowIso, stableId } from "./utils.js";
import { searchFilters } from "./search-filters.js";

ensureDir(DATA_DIR);

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA busy_timeout=5000");
db.exec("PRAGMA foreign_keys=ON");
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA synchronous=NORMAL");

const YOUTUBE_QUOTA_TIME_ZONE = "America/Los_Angeles";
const COMMENT_FTS_ROWID_SCHEMA_VERSION = "2";
let transactionSequence = 0;

function dailyQuotaLimitUnits() {
  return Math.max(1, Math.floor(Number(YOUTUBE_DAILY_QUOTA_UNITS) || 10000));
}

export function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS watch_channels (
      input TEXT PRIMARY KEY,
      label TEXT,
      channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS watch_terms (
      term TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      input TEXT,
      title TEXT,
      handle TEXT,
      uploads_playlist_id TEXT,
      thumbnail_url TEXT,
      uploads_sync_cursor TEXT,
      uploads_fully_scanned_at TEXT,
      uploads_last_checked_at TEXT,
      source TEXT NOT NULL DEFAULT 'api',
      last_scanned_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS videos (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      title TEXT,
      url TEXT NOT NULL,
      published_at TEXT,
      view_count INTEGER,
      last_comment_scan_at TEXT,
      comment_scan_status TEXT,
      comment_retry_after TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS videos_channel_id ON videos(channel_id);
    CREATE INDEX IF NOT EXISTS videos_last_comment_scan_at ON videos(last_comment_scan_at);

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      author TEXT,
      author_channel_url TEXT,
      text TEXT NOT NULL,
      like_count INTEGER NOT NULL DEFAULT 0,
      published_at TEXT,
      updated_at TEXT,
      parent_id TEXT,
      source TEXT NOT NULL DEFAULT 'api',
      fetched_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comments_video_id ON comments(video_id);
    CREATE INDEX IF NOT EXISTS comments_channel_id ON comments(channel_id);
    CREATE INDEX IF NOT EXISTS comments_published_at ON comments(published_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS comment_fts USING fts5(
      text,
      comment_id UNINDEXED,
      video_id UNINDEXED,
      channel_id UNINDEXED,
      tokenize='unicode61 remove_diacritics 2'
    );

    CREATE TABLE IF NOT EXISTS search_runs (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      status TEXT NOT NULL,
      source TEXT NOT NULL,
      regex_mode INTEGER NOT NULL DEFAULT 0,
      terms_json TEXT NOT NULL,
      channel_inputs_json TEXT NOT NULL,
      max_videos_per_channel INTEGER NOT NULL,
      max_comments_per_video INTEGER NOT NULL,
      message TEXT,
      videos_scanned INTEGER NOT NULL DEFAULT 0,
      comments_scanned INTEGER NOT NULL DEFAULT 0,
      matches_found INTEGER NOT NULL DEFAULT 0,
      quota_units INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES search_runs(id) ON DELETE CASCADE,
      comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      term TEXT NOT NULL,
      matched_text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(run_id, comment_id, term)
    );
    CREATE INDEX IF NOT EXISTS matches_run_id ON matches(run_id);
    CREATE INDEX IF NOT EXISTS matches_comment_id ON matches(comment_id);

    CREATE TABLE IF NOT EXISTS video_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES search_runs(id) ON DELETE CASCADE,
      video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      term TEXT NOT NULL,
      matched_text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(run_id, video_id, term)
    );
    CREATE INDEX IF NOT EXISTS video_matches_run_id ON video_matches(run_id);
    CREATE INDEX IF NOT EXISTS video_matches_video_id ON video_matches(video_id);
    CREATE INDEX IF NOT EXISTS video_matches_term ON video_matches(term);

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS oauth_identities (
      provider TEXT NOT NULL,
      provider_user_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email TEXT,
      name TEXT,
      picture_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, provider_user_id),
      UNIQUE(user_id, provider)
    );
    CREATE INDEX IF NOT EXISTS oauth_identities_user_id ON oauth_identities(user_id);

    CREATE TABLE IF NOT EXISTS term_sets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      match_mode TEXT NOT NULL DEFAULT 'any',
      regex_mode INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, name)
    );
    CREATE INDEX IF NOT EXISTS term_sets_user_id ON term_sets(user_id);

    CREATE TABLE IF NOT EXISTS term_set_terms (
      term_set_id TEXT NOT NULL REFERENCES term_sets(id) ON DELETE CASCADE,
      term TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (term_set_id, term)
    );

    CREATE TABLE IF NOT EXISTS search_result_feedback (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      search_query TEXT NOT NULL,
      match_scope TEXT NOT NULL,
      target_id TEXT NOT NULL,
      feedback TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, search_query, match_scope, target_id),
      CHECK (match_scope IN ('comment', 'title')),
      CHECK (feedback IN ('related', 'unrelated', 'comment_relevant_video_not'))
    );
    CREATE INDEX IF NOT EXISTS search_result_feedback_user_query
      ON search_result_feedback(user_id, search_query);

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  migrateSearchRuns();
  migrateWatchChannels();
  migrateChannels();
  migrateVideos();
  migrateTermSets();
  migrateSearchResultFeedback();
  migrateCommentFtsRowIds();
}

export function getDb() {
  return db;
}

export function closeDb() {
  db.close();
}

export function withDbTransaction(callback) {
  const savepoint = `app_write_${transactionSequence += 1}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = callback();
    db.exec(`RELEASE ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${savepoint}`);
    } catch {}
    try {
      db.exec(`RELEASE ${savepoint}`);
    } catch {}
    throw error;
  }
}

function columnExists(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

function migrateWatchChannels() {
  if (!columnExists("watch_channels", "channel_id")) {
    db.exec("ALTER TABLE watch_channels ADD COLUMN channel_id TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS watch_channels_channel_id ON watch_channels(channel_id)");
  db.prepare(`
    UPDATE watch_channels
    SET channel_id = (
      SELECT ch.id
      FROM channels ch
      WHERE ch.id = watch_channels.input OR ch.input = watch_channels.input
      ORDER BY ch.updated_at DESC
      LIMIT 1
    )
    WHERE (channel_id IS NULL OR channel_id = '')
      AND EXISTS (
        SELECT 1
        FROM channels ch
        WHERE ch.id = watch_channels.input OR ch.input = watch_channels.input
      )
  `).run();
}

function migrateChannels() {
  if (!columnExists("channels", "uploads_sync_cursor")) {
    db.exec("ALTER TABLE channels ADD COLUMN uploads_sync_cursor TEXT");
  }
  if (!columnExists("channels", "uploads_fully_scanned_at")) {
    db.exec("ALTER TABLE channels ADD COLUMN uploads_fully_scanned_at TEXT");
  }
  if (!columnExists("channels", "uploads_last_checked_at")) {
    db.exec("ALTER TABLE channels ADD COLUMN uploads_last_checked_at TEXT");
  }
}

function migrateSearchRuns() {
  if (!columnExists("search_runs", "user_id")) {
    db.exec("ALTER TABLE search_runs ADD COLUMN user_id TEXT");
  }
  if (!columnExists("search_runs", "term_set_id")) {
    db.exec("ALTER TABLE search_runs ADD COLUMN term_set_id TEXT");
  }
  if (!columnExists("search_runs", "match_mode")) {
    db.exec("ALTER TABLE search_runs ADD COLUMN match_mode TEXT NOT NULL DEFAULT 'any'");
  }
}

function migrateVideos() {
  if (!columnExists("videos", "view_count")) {
    db.exec("ALTER TABLE videos ADD COLUMN view_count INTEGER");
  }
  if (!columnExists("videos", "comment_sync_cursor")) {
    db.exec("ALTER TABLE videos ADD COLUMN comment_sync_cursor TEXT");
  }
  if (!columnExists("videos", "comment_scan_status")) {
    db.exec("ALTER TABLE videos ADD COLUMN comment_scan_status TEXT");
  }
  if (!columnExists("videos", "comment_retry_after")) {
    db.exec("ALTER TABLE videos ADD COLUMN comment_retry_after TEXT");
  }
}

function migrateTermSets() {
  if (!columnExists("term_sets", "regex_mode")) {
    db.exec("ALTER TABLE term_sets ADD COLUMN regex_mode INTEGER NOT NULL DEFAULT 0");
  }
}

function migrateSearchResultFeedback() {
  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get("search_result_feedback");
  if (!table?.sql || table.sql.includes("'comment_relevant_video_not'")) {
    return;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      ALTER TABLE search_result_feedback RENAME TO search_result_feedback_old;

      CREATE TABLE search_result_feedback (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        search_query TEXT NOT NULL,
        match_scope TEXT NOT NULL,
        target_id TEXT NOT NULL,
        feedback TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, search_query, match_scope, target_id),
        CHECK (match_scope IN ('comment', 'title')),
        CHECK (feedback IN ('related', 'unrelated', 'comment_relevant_video_not'))
      );

      INSERT INTO search_result_feedback (
        user_id, search_query, match_scope, target_id, feedback, created_at, updated_at
      )
      SELECT user_id, search_query, match_scope, target_id, feedback, created_at, updated_at
      FROM search_result_feedback_old;

      DROP TABLE search_result_feedback_old;

      CREATE INDEX IF NOT EXISTS search_result_feedback_user_query
        ON search_result_feedback(user_id, search_query);
    `);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

function migrateCommentFtsRowIds() {
  const setting = db
    .prepare("SELECT value FROM app_settings WHERE key = ?")
    .get("comment_fts.rowid_schema_version");

  if (setting?.value === COMMENT_FTS_ROWID_SCHEMA_VERSION) {
    return;
  }

  const counts = db.prepare(`
    SELECT
      (SELECT count(*) FROM comments) AS comments_count,
      (SELECT count(*) FROM comment_fts) AS fts_count,
      (
        SELECT count(*)
        FROM comment_fts f
        JOIN comments c ON c.rowid = f.rowid AND c.id = f.comment_id
      ) AS aligned_count
  `).get();

  if (
    setting?.value === COMMENT_FTS_ROWID_SCHEMA_VERSION &&
    counts.comments_count === counts.fts_count &&
    counts.comments_count === counts.aligned_count
  ) {
    return;
  }

  const timestamp = nowIso();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM comment_fts").run();
    db.prepare(`
      INSERT INTO comment_fts (rowid, text, comment_id, video_id, channel_id)
      SELECT rowid, text, id, video_id, channel_id
      FROM comments
    `).run();
    db.prepare(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `).run("comment_fts.rowid_schema_version", COMMENT_FTS_ROWID_SCHEMA_VERSION, timestamp);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

function normalizeUsername(username) {
  const clean = String(username || "").trim();
  if (!/^[A-Za-z0-9_.-]{3,40}$/.test(clean)) {
    throw Object.assign(
      new Error("Usernames must be 3-40 letters, numbers, dots, dashes, or underscores."),
      { statusCode: 400 },
    );
  }
  return clean;
}

function normalizePassword(password) {
  const clean = String(password || "");
  if (clean.length < 8) {
    throw Object.assign(new Error("Passwords must be at least 8 characters."), { statusCode: 400 });
  }
  return clean;
}

function normalizeMatchMode(value) {
  return value === "all" ? "all" : "any";
}

function normalizeSetName(name) {
  const clean = String(name || "").trim();
  if (!clean) throw new Error("Match set name is required.");
  if (clean.length > 80) throw new Error("Match set names are limited to 80 characters.");
  return clean;
}

function uniqueTerms(terms = []) {
  return [
    ...new Set(
      terms
        .map((term) => String(term || "").trim())
        .filter(Boolean),
    ),
  ];
}

function sessionHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const iterations = 310000;
  const hash = crypto.pbkdf2Sync(normalizePassword(password), salt, iterations, 32, "sha256").toString("hex");
  return `pbkdf2_sha256:${iterations}:${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  const [scheme, iterationsText, salt, expectedHash] = String(storedHash || "").split(":");
  if (scheme !== "pbkdf2_sha256" || !iterationsText || !salt || !expectedHash) return false;
  const actual = crypto
    .pbkdf2Sync(String(password || ""), salt, Number(iterationsText), 32, "sha256")
    .toString("hex");
  const expectedBuffer = Buffer.from(expectedHash, "hex");
  const actualBuffer = Buffer.from(actual, "hex");
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    created_at: row.created_at,
  };
}

function seedDefaultTermSet(userId) {
  const existingTerms = listWatchTerms({ enabledOnly: true }).map((term) => term.term);
  createTermSet(userId, {
    name: "Default matches",
    matchMode: "any",
    regexMode: false,
    terms: existingTerms,
  });
}

function ssoPasswordHash(provider) {
  return `oauth:${provider}:${crypto.randomUUID()}`;
}

function oauthUsername(profile) {
  const source = profile.email?.split("@")[0] || profile.name || `${profile.provider}-user`;
  let clean = String(source)
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[_.-]+|[_.-]+$/g, "")
    .slice(0, 40);
  if (clean.length < 3) clean = `${profile.provider}-${clean || "user"}`;
  if (clean.length > 40) clean = clean.slice(0, 40).replace(/[_.-]+$/g, "");
  return normalizeUsername(clean);
}

function usernameTaken(username) {
  return Boolean(db.prepare("SELECT 1 FROM users WHERE username = ? COLLATE NOCASE").get(username));
}

function uniqueOauthUsername(profile) {
  const base = oauthUsername(profile);
  if (!usernameTaken(base)) return base;
  for (let index = 2; index < 10000; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!usernameTaken(candidate)) return candidate;
  }
  throw new Error("Could not create a unique SSO username.");
}

const DEFAULT_BACKFILL_SETTINGS = {
  enabled: true,
  timeLocal: "04:00",
  timeZone: "America/New_York",
  timeUtc: "09:00",
  maxQuotaUnits: dailyQuotaLimitUnits(),
  requestDelayMs: 250,
  maxVideosPerChannel: 0,
  maxCommentsPerVideo: 0,
  lastStartedAt: "",
  lastCompletedAt: "",
  lastRunId: "",
  lastStatus: "",
  lastMessage: "",
  nextChannelIndex: 0,
};

function timeZoneParts(date, timeZone, includeTime = false) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(includeTime
      ? {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        }
      : {}),
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour || 0,
    minute: parts.minute || 0,
    second: parts.second || 0,
  };
}

function offsetMinutesForTimeZone(date, timeZone) {
  const parts = timeZoneParts(date, timeZone, true);
  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return (localAsUtc - date.getTime()) / 60_000;
}

function zonedTimeToUtc({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let utc = new Date(localAsUtc);
  for (let index = 0; index < 2; index += 1) {
    utc = new Date(localAsUtc - offsetMinutesForTimeZone(utc, timeZone) * 60_000);
  }
  return utc;
}

function quotaWindow(now = new Date()) {
  const parts = timeZoneParts(now, YOUTUBE_QUOTA_TIME_ZONE);
  const start = zonedTimeToUtc(parts, YOUTUBE_QUOTA_TIME_ZONE);
  const end = zonedTimeToUtc({ ...parts, day: parts.day + 1 }, YOUTUBE_QUOTA_TIME_ZONE);
  const quotaDate = [
    String(parts.year).padStart(4, "0"),
    String(parts.month).padStart(2, "0"),
    String(parts.day).padStart(2, "0"),
  ].join("-");
  return { quotaDate, start, end, timeZone: YOUTUBE_QUOTA_TIME_ZONE };
}

function readJsonSetting(key, fallback) {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key);
  if (!row) return fallback;
  try {
    return { ...fallback, ...JSON.parse(row.value) };
  } catch {
    return fallback;
  }
}

function writeJsonSetting(key, value) {
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), nowIso());
}

function normalizeBackfillSettings(patch = {}) {
  return {
    enabled: true,
    timeLocal: DEFAULT_BACKFILL_SETTINGS.timeLocal,
    timeZone: DEFAULT_BACKFILL_SETTINGS.timeZone,
    timeUtc: DEFAULT_BACKFILL_SETTINGS.timeUtc,
    maxQuotaUnits: dailyQuotaLimitUnits(),
    requestDelayMs: DEFAULT_BACKFILL_SETTINGS.requestDelayMs,
    maxVideosPerChannel: DEFAULT_BACKFILL_SETTINGS.maxVideosPerChannel,
    maxCommentsPerVideo: DEFAULT_BACKFILL_SETTINGS.maxCommentsPerVideo,
    lastStartedAt: String(patch.lastStartedAt || ""),
    lastCompletedAt: String(patch.lastCompletedAt || ""),
    lastRunId: String(patch.lastRunId || ""),
    lastStatus: String(patch.lastStatus || ""),
    lastMessage: String(patch.lastMessage || ""),
    nextChannelIndex: Math.max(0, Math.floor(Number(patch.nextChannelIndex) || 0)),
  };
}

export function getIgnoredPhrases() {
  return readJsonSetting("search_ignores", { phrases: [] }).phrases;
}

export function saveIgnoredPhrases(phrases) {
  if (!Array.isArray(phrases) || phrases.some((phrase) => typeof phrase !== "string")) {
    throw Object.assign(new Error("Ignored phrases must be a list of strings."), { statusCode: 400 });
  }
  const unique = new Map();
  for (const phrase of phrases) {
    const clean = phrase.trim();
    if (!clean) continue;
    if (clean.length > 200) {
      throw Object.assign(new Error("Each ignored phrase is limited to 200 characters."), { statusCode: 400 });
    }
    if (!unique.has(clean.toLowerCase())) unique.set(clean.toLowerCase(), clean);
  }
  if (unique.size > 100) {
    throw Object.assign(new Error("The ignore list is limited to 100 phrases."), { statusCode: 400 });
  }
  const normalized = [...unique.values()];
  writeJsonSetting("search_ignores", { phrases: normalized });
  return normalized;
}

function handleUrl(handle) {
  const cleanHandle = String(handle || "").trim();
  if (!cleanHandle) return "";
  return `https://www.youtube.com/${cleanHandle.startsWith("@") ? cleanHandle : `@${cleanHandle}`}`;
}

export function getBackfillSettings() {
  return normalizeBackfillSettings(readJsonSetting("backfill", DEFAULT_BACKFILL_SETTINGS));
}

export function updateBackfillSettings(patch = {}) {
  const current = getBackfillSettings();
  const next = normalizeBackfillSettings({ ...current, ...patch });
  writeJsonSetting("backfill", next);
  return next;
}

export function saveWatchChannel(input, label = "", channelId = "") {
  const cleanInput = String(input || "").trim();
  if (!cleanInput) throw new Error("Channel input is required.");
  const cleanLabel = String(label || "").trim();
  const cleanChannelId = String(channelId || "").trim();
  const timestamp = nowIso();
  return withDbTransaction(() => {
    const existingInputRow = db.prepare("SELECT input FROM watch_channels WHERE input = ?").get(cleanInput);
    const existingChannelRow = cleanChannelId
      ? db.prepare(`
        SELECT input
        FROM watch_channels
        WHERE channel_id = ?
        ORDER BY updated_at DESC, input
        LIMIT 1
      `).get(cleanChannelId)
      : null;

    if (existingChannelRow && existingChannelRow.input !== cleanInput && !existingInputRow) {
      db.prepare(`
        UPDATE watch_channels
        SET input = ?,
            label = COALESCE(NULLIF(?, ''), label),
            channel_id = ?,
            enabled = 1,
            updated_at = ?
        WHERE input = ?
      `).run(cleanInput, cleanLabel, cleanChannelId, timestamp, existingChannelRow.input);
    } else {
      db.prepare(`
        INSERT INTO watch_channels (input, label, channel_id, enabled, created_at, updated_at)
        VALUES (?, ?, NULLIF(?, ''), 1, ?, ?)
        ON CONFLICT(input) DO UPDATE SET
          label = COALESCE(NULLIF(excluded.label, ''), watch_channels.label),
          channel_id = COALESCE(excluded.channel_id, watch_channels.channel_id),
          enabled = 1,
          updated_at = excluded.updated_at
      `).run(cleanInput, cleanLabel, cleanChannelId, timestamp, timestamp);
    }

    if (cleanChannelId) {
      db.prepare("DELETE FROM watch_channels WHERE channel_id = ? AND input <> ?").run(cleanChannelId, cleanInput);
    }

    return getWatchChannelByInput(cleanInput);
  });
}

function watchChannelFromRow(row) {
  if (!row) return null;
  return {
    ...row,
    label: row.label || "",
    channel_id: row.channel_id || "",
    channel_title: row.channel_title || "",
    channel_handle: row.channel_handle || "",
    sync_input: handleUrl(row.channel_handle) || row.input || "",
  };
}

function getWatchChannelByInput(input) {
  return watchChannelFromRow(db.prepare(`
    SELECT wc.*, ch.title AS channel_title, ch.handle AS channel_handle
    FROM watch_channels wc
    LEFT JOIN channels ch ON ch.id = wc.channel_id
    WHERE wc.input = ?
    LIMIT 1
  `).get(input));
}

export function listWatchChannels({ enabledOnly = false } = {}) {
  return db
    .prepare(`
      SELECT wc.*, ch.title AS channel_title, ch.handle AS channel_handle
      FROM watch_channels wc
      LEFT JOIN channels ch ON ch.id = wc.channel_id
      ${enabledOnly ? "WHERE wc.enabled = 1" : ""}
      ORDER BY wc.updated_at DESC, wc.input
    `)
    .all()
    .map(watchChannelFromRow);
}

function channelFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    input: row.input || "",
    title: row.title || row.id,
    handle: row.handle || "",
    uploadsPlaylistId: row.uploads_playlist_id || "",
    thumbnailUrl: row.thumbnail_url || "",
    source: row.source || "api",
    lastScannedAt: row.last_scanned_at || "",
    uploadsSyncCursor: row.uploads_sync_cursor || "",
    uploadsFullyScannedAt: row.uploads_fully_scanned_at || "",
    uploadsLastCheckedAt: row.uploads_last_checked_at || "",
  };
}

export function getCachedChannelForInput(input) {
  const cleanInput = String(input || "").trim();
  if (!cleanInput) return null;

  const watchRow = db.prepare(`
    SELECT ch.*
    FROM watch_channels wc
    JOIN channels ch ON ch.id = wc.channel_id
    WHERE wc.input = ?
    LIMIT 1
  `).get(cleanInput);
  if (watchRow) return channelFromRow(watchRow);

  return channelFromRow(db.prepare(`
    SELECT *
    FROM channels
    WHERE id = ? OR input = ?
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(cleanInput, cleanInput));
}

export function deleteWatchChannel(input) {
  db.prepare("DELETE FROM watch_channels WHERE input = ?").run(input);
}

export function saveWatchTerm(term) {
  const cleanTerm = String(term || "").trim();
  if (!cleanTerm) throw new Error("Term is required.");
  const timestamp = nowIso();
  db.prepare(`
    INSERT INTO watch_terms (term, enabled, created_at, updated_at)
    VALUES (?, 1, ?, ?)
    ON CONFLICT(term) DO UPDATE SET
      enabled = 1,
      updated_at = excluded.updated_at
  `).run(cleanTerm, timestamp, timestamp);
  return db.prepare("SELECT * FROM watch_terms WHERE term = ?").get(cleanTerm);
}

export function listWatchTerms({ enabledOnly = false } = {}) {
  return db
    .prepare(`
      SELECT * FROM watch_terms
      ${enabledOnly ? "WHERE enabled = 1" : ""}
      ORDER BY updated_at DESC, term
    `)
    .all();
}

export function deleteWatchTerm(term) {
  db.prepare("DELETE FROM watch_terms WHERE term = ?").run(term);
}

export function userCount() {
  return db.prepare("SELECT count(*) AS count FROM users").get().count;
}

export function createUser(username, password) {
  const cleanUsername = normalizeUsername(username);
  const timestamp = nowIso();
  const id = crypto.randomUUID();
  try {
    db.prepare(`
      INSERT INTO users (id, username, password_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
  `).run(id, cleanUsername, hashPassword(password), timestamp, timestamp);
  } catch (error) {
    if (String(error.message || "").includes("UNIQUE")) {
      throw Object.assign(new Error("That username is already taken."), { statusCode: 409 });
    }
    throw error;
  }

  seedDefaultTermSet(id);
  return publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(id));
}

export function authenticateUser(username, password) {
  const cleanUsername = normalizeUsername(username);
  const row = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(cleanUsername);
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw Object.assign(new Error("Invalid username or password."), { statusCode: 401 });
  }
  return publicUser(row);
}

export function findOrCreateOAuthUser(profile, { linkUserId = "", allowCreate = true } = {}) {
  const provider = String(profile.provider || "").trim();
  const providerUserId = String(profile.providerUserId || "").trim();
  if (!provider || !providerUserId) throw new Error("SSO profile is missing provider identity.");

  const timestamp = nowIso();
  const existing = db.prepare(`
    SELECT u.*
    FROM oauth_identities oi
    JOIN users u ON u.id = oi.user_id
    WHERE oi.provider = ? AND oi.provider_user_id = ?
  `).get(provider, providerUserId);

  if (existing) {
    if (linkUserId && existing.id !== linkUserId) {
      throw new Error(`That ${profile.providerLabel || provider} sign-in is already linked to another user.`);
    }
    db.prepare(`
      UPDATE oauth_identities
      SET email = ?, name = ?, picture_url = ?, updated_at = ?
      WHERE provider = ? AND provider_user_id = ?
    `).run(profile.email || null, profile.name || null, profile.pictureUrl || null, timestamp, provider, providerUserId);
    return publicUser(existing);
  }

  const linkedUser = linkUserId
    ? db.prepare("SELECT * FROM users WHERE id = ?").get(linkUserId)
    : null;
  if (linkUserId && !linkedUser) throw new Error("Signed-in user no longer exists.");
  if (!linkedUser && !allowCreate) {
    throw Object.assign(new Error("New account registration is disabled."), { statusCode: 403 });
  }

  const userId = linkedUser?.id || crypto.randomUUID();
  const username = linkedUser?.username || uniqueOauthUsername(profile);

  try {
    db.exec("BEGIN IMMEDIATE");
    if (!linkedUser) {
      db.prepare(`
        INSERT INTO users (id, username, password_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(userId, username, ssoPasswordHash(provider), timestamp, timestamp);
      seedDefaultTermSet(userId);
    }
    db.prepare(`
      INSERT INTO oauth_identities (
        provider, provider_user_id, user_id, email, name, picture_url, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      provider,
      providerUserId,
      userId,
      profile.email || null,
      profile.name || null,
      profile.pictureUrl || null,
      timestamp,
      timestamp,
    );
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    if (String(error.message || "").includes("UNIQUE")) {
      throw new Error(`This user already has a ${profile.providerLabel || provider} sign-in linked.`);
    }
    throw error;
  }

  return publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(userId));
}

export function createSession(userId, ttlMs = 1000 * 60 * 60 * 24 * 30) {
  const token = crypto.randomBytes(32).toString("base64url");
  const timestamp = nowIso();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(sessionHash(token), userId, expiresAt, timestamp);
  return { token, expiresAt };
}

export function getUserBySessionToken(token) {
  if (!token) return null;
  const timestamp = nowIso();
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(timestamp);
  const row = db.prepare(`
    SELECT u.*
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `).get(sessionHash(token), timestamp);
  return publicUser(row);
}

export function deleteSession(token) {
  if (!token) return;
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sessionHash(token));
}

function termSetFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    user_id: row.user_id,
    name: row.name,
    match_mode: row.match_mode,
    regex_mode: Boolean(row.regex_mode),
    created_at: row.created_at,
    updated_at: row.updated_at,
    terms: listTermSetTerms(row.id),
  };
}

export function createTermSet(userId, { name, matchMode = "any", regexMode = false, terms = [] } = {}) {
  const timestamp = nowIso();
  const id = crypto.randomUUID();
  const cleanName = normalizeSetName(name);
  const cleanMode = normalizeMatchMode(matchMode);
  const cleanTerms = uniqueTerms(terms);
  if (cleanTerms.length > 100) throw new Error("Match sets are limited to 100 terms.");
  if (regexMode) compileMatchers(cleanTerms, { regexMode: true });
  try {
    db.prepare(`
      INSERT INTO term_sets (id, user_id, name, match_mode, regex_mode, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, cleanName, cleanMode, regexMode ? 1 : 0, timestamp, timestamp);
  } catch (error) {
    if (String(error.message || "").includes("UNIQUE")) {
      throw new Error("You already have a match set with that name.");
    }
    throw error;
  }

  for (const term of cleanTerms) saveTermSetTerm(userId, id, term);
  return getTermSet(userId, id);
}

export function getTermSet(userId, setId) {
  const row = db.prepare("SELECT * FROM term_sets WHERE id = ? AND user_id = ?").get(setId, userId);
  return termSetFromRow(row);
}

export function ensureDefaultTermSet(userId) {
  const existing = db
    .prepare("SELECT * FROM term_sets WHERE user_id = ? ORDER BY updated_at DESC, name LIMIT 1")
    .get(userId);
  if (existing) return termSetFromRow(existing);
  return createTermSet(userId, { name: "Default matches", matchMode: "any", regexMode: false, terms: [] });
}

export function listTermSets(userId) {
  const rows = db
    .prepare("SELECT * FROM term_sets WHERE user_id = ? ORDER BY updated_at DESC, name")
    .all(userId);
  if (!rows.length) return [ensureDefaultTermSet(userId)];
  return rows.map(termSetFromRow);
}

export function updateTermSet(userId, setId, { name, matchMode, regexMode, terms } = {}) {
  const existing = getTermSet(userId, setId);
  if (!existing) throw new Error("Match set not found.");
  const timestamp = nowIso();
  const nextName = name === undefined ? existing.name : normalizeSetName(name);
  const nextMode = matchMode === undefined ? existing.match_mode : normalizeMatchMode(matchMode);
  const nextRegexMode = regexMode === undefined ? existing.regex_mode : Boolean(regexMode);
  const nextTerms = terms === undefined ? existing.terms.map((term) => term.term) : uniqueTerms(terms);
  if (nextTerms.length > 100) throw new Error("Match sets are limited to 100 terms.");
  if (nextRegexMode) compileMatchers(nextTerms, { regexMode: true });

  try {
    db.prepare(`
      UPDATE term_sets
      SET name = ?, match_mode = ?, regex_mode = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(nextName, nextMode, nextRegexMode ? 1 : 0, timestamp, setId, userId);
  } catch (error) {
    if (String(error.message || "").includes("UNIQUE")) {
      throw new Error("You already have a match set with that name.");
    }
    throw error;
  }

  if (terms !== undefined) {
    db.prepare("DELETE FROM term_set_terms WHERE term_set_id = ?").run(setId);
    for (const term of nextTerms) saveTermSetTerm(userId, setId, term);
  }

  return getTermSet(userId, setId);
}

export function deleteTermSet(userId, setId) {
  db.prepare("DELETE FROM term_sets WHERE id = ? AND user_id = ?").run(setId, userId);
  return ensureDefaultTermSet(userId);
}

export function listTermSetTerms(setId) {
  return db
    .prepare(`
      SELECT term, enabled
      FROM term_set_terms
      WHERE term_set_id = ? AND enabled = 1
      ORDER BY updated_at DESC, term
    `)
    .all(setId);
}

export function saveTermSetTerm(userId, setId, term) {
  const set = getTermSet(userId, setId);
  if (!set) throw new Error("Match set not found.");
  const cleanTerm = String(term || "").trim();
  if (!cleanTerm) throw new Error("Term is required.");
  if (set.regex_mode) assertSafeRegexPattern(cleanTerm);
  const existingTerm = db.prepare("SELECT 1 FROM term_set_terms WHERE term_set_id = ? AND term = ?").get(setId, cleanTerm);
  if (!existingTerm && set.terms.length >= 100) throw new Error("Match sets are limited to 100 terms.");
  const timestamp = nowIso();
  db.prepare(`
    INSERT INTO term_set_terms (term_set_id, term, enabled, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(term_set_id, term) DO UPDATE SET
      enabled = 1,
      updated_at = excluded.updated_at
  `).run(setId, cleanTerm, timestamp, timestamp);
  db.prepare("UPDATE term_sets SET updated_at = ? WHERE id = ?").run(timestamp, setId);
  return db.prepare("SELECT term, enabled FROM term_set_terms WHERE term_set_id = ? AND term = ?").get(setId, cleanTerm);
}

export function deleteTermSetTerm(userId, setId, term) {
  const set = getTermSet(userId, setId);
  if (!set) throw new Error("Match set not found.");
  db.prepare("DELETE FROM term_set_terms WHERE term_set_id = ? AND term = ?").run(setId, term);
  db.prepare("UPDATE term_sets SET updated_at = ? WHERE id = ?").run(nowIso(), setId);
}

export function upsertChannel(channel) {
  const timestamp = nowIso();
  db.prepare(`
    INSERT INTO channels (
      id, input, title, handle, uploads_playlist_id, thumbnail_url, source,
      last_scanned_at, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      input = COALESCE(excluded.input, channels.input),
      title = COALESCE(excluded.title, channels.title),
      handle = COALESCE(excluded.handle, channels.handle),
      uploads_playlist_id = COALESCE(excluded.uploads_playlist_id, channels.uploads_playlist_id),
      thumbnail_url = COALESCE(excluded.thumbnail_url, channels.thumbnail_url),
      source = excluded.source,
      last_scanned_at = excluded.last_scanned_at,
      updated_at = excluded.updated_at
  `).run(
    channel.id,
    channel.input || null,
    channel.title || null,
    channel.handle || null,
    channel.uploadsPlaylistId || null,
    channel.thumbnailUrl || null,
    channel.source || "api",
    timestamp,
    timestamp,
    timestamp,
  );
}

export function upsertVideo(video) {
  const timestamp = nowIso();
  const viewCount = video.viewCount === undefined || video.viewCount === null || video.viewCount === ""
    ? null
    : Math.max(0, Math.floor(Number(video.viewCount) || 0));
  db.prepare(`
    INSERT INTO videos (
      id, channel_id, title, url, published_at, view_count,
      last_comment_scan_at, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      channel_id = excluded.channel_id,
      title = COALESCE(excluded.title, videos.title),
      url = excluded.url,
      published_at = COALESCE(excluded.published_at, videos.published_at),
      view_count = COALESCE(excluded.view_count, videos.view_count),
      last_comment_scan_at = COALESCE(excluded.last_comment_scan_at, videos.last_comment_scan_at),
      updated_at = excluded.updated_at
  `).run(
    video.id,
    video.channelId,
    video.title || null,
    video.url || commentUrl(video.id),
    video.publishedAt || null,
    viewCount,
    video.lastCommentScanAt || null,
    timestamp,
    timestamp,
  );
}

export function getChannelUploadState(channelId) {
  const cleanChannelId = String(channelId || "").trim();
  if (!cleanChannelId) return null;
  return db.prepare(`
    SELECT
      uploads_sync_cursor,
      uploads_fully_scanned_at,
      uploads_last_checked_at
    FROM channels
    WHERE id = ?
  `).get(cleanChannelId) || null;
}

export function updateChannelUploadCursor(channelId, cursor, { complete = false, checkedAt = nowIso() } = {}) {
  const cleanChannelId = String(channelId || "").trim();
  if (!cleanChannelId) return 0;
  const cleanCursor = cursor ? JSON.stringify(cursor) : null;
  const result = db.prepare(`
    UPDATE channels
    SET
      uploads_sync_cursor = ?,
      uploads_fully_scanned_at = CASE
        WHEN ? THEN ?
        ELSE uploads_fully_scanned_at
      END,
      uploads_last_checked_at = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    cleanCursor,
    complete ? 1 : 0,
    complete ? checkedAt : null,
    checkedAt,
    nowIso(),
    cleanChannelId,
  );
  return result.changes || 0;
}

export function countVideosForChannel(channelId) {
  const cleanChannelId = String(channelId || "").trim();
  if (!cleanChannelId) return 0;
  return db.prepare("SELECT count(*) AS count FROM videos WHERE channel_id = ?").get(cleanChannelId).count;
}

export function listVideoCommentCandidatesForChannel(channelId, { limit = Infinity } = {}) {
  const cleanChannelId = String(channelId || "").trim();
  if (!cleanChannelId) return [];
  const rawLimit = Number(limit);
  const hasLimit = Number.isFinite(rawLimit) && rawLimit > 0;
  const sql = `
    SELECT
      v.id,
      v.channel_id,
      v.title,
      v.url,
      v.published_at,
      v.last_comment_scan_at,
      v.comment_sync_cursor,
      v.comment_scan_status,
      v.comment_retry_after,
      count(c.id) AS comment_count
    FROM videos v
    LEFT JOIN comments c ON c.video_id = v.id
    WHERE v.channel_id = ?
    GROUP BY v.id
    ORDER BY
      CASE
        WHEN v.comment_sync_cursor IS NOT NULL AND v.comment_sync_cursor <> '' THEN 0
        WHEN v.last_comment_scan_at IS NULL OR v.last_comment_scan_at = '' THEN 1
        ELSE 2
      END,
      COALESCE(v.last_comment_scan_at, ''),
      COALESCE(v.published_at, '') DESC
    ${hasLimit ? "LIMIT ?" : ""}
  `;
  const rows = hasLimit
    ? db.prepare(sql).all(cleanChannelId, Math.floor(rawLimit))
    : db.prepare(sql).all(cleanChannelId);
  return rows.map((row) => ({
    video: {
      id: row.id,
      channelId: row.channel_id,
      title: row.title || row.id,
      url: row.url || commentUrl(row.id),
      publishedAt: row.published_at || "",
    },
    state: {
      last_comment_scan_at: row.last_comment_scan_at || "",
      comment_sync_cursor: row.comment_sync_cursor || "",
      comment_scan_status: row.comment_scan_status || "",
      comment_retry_after: row.comment_retry_after || "",
      comment_count: row.comment_count || 0,
    },
  }));
}

export function getVideoCommentState(videoId) {
  const cleanVideoId = String(videoId || "").trim();
  if (!cleanVideoId) return null;
  return db.prepare(`
    SELECT
      v.id,
      v.last_comment_scan_at,
      v.comment_sync_cursor,
      v.comment_scan_status,
      v.comment_retry_after,
      count(c.id) AS comment_count
    FROM videos v
    LEFT JOIN comments c ON c.video_id = v.id
    WHERE v.id = ?
    GROUP BY v.id
  `).get(cleanVideoId) || null;
}

export function markVideoCommentScan(videoId, timestamp = nowIso()) {
  const cleanVideoId = String(videoId || "").trim();
  if (!cleanVideoId) return 0;
  const result = db.prepare(`
    UPDATE videos
    SET
      last_comment_scan_at = ?,
      comment_sync_cursor = NULL,
      comment_scan_status = 'complete',
      comment_retry_after = NULL,
      updated_at = ?
    WHERE id = ?
  `).run(timestamp, nowIso(), cleanVideoId);
  return result.changes || 0;
}

export function markVideoCommentUnavailable(
  videoId,
  reason = "unavailable",
  { timestamp = nowIso(), retryDelayMs = 7 * 24 * 60 * 60 * 1000 } = {},
) {
  const cleanVideoId = String(videoId || "").trim();
  if (!cleanVideoId) return 0;
  const parsedTimestamp = Date.parse(timestamp);
  const retryStart = Number.isFinite(parsedTimestamp) ? parsedTimestamp : Date.now();
  const retryAfter = new Date(retryStart + Math.max(0, Number(retryDelayMs) || 0)).toISOString();
  const result = db.prepare(`
    UPDATE videos
    SET
      last_comment_scan_at = ?,
      comment_sync_cursor = NULL,
      comment_scan_status = ?,
      comment_retry_after = ?,
      updated_at = ?
    WHERE id = ?
  `).run(timestamp, `unavailable:${String(reason || "unavailable")}`, retryAfter, nowIso(), cleanVideoId);
  return result.changes || 0;
}

export function updateVideoCommentCursor(videoId, cursor) {
  const cleanVideoId = String(videoId || "").trim();
  if (!cleanVideoId) return 0;
  const cleanCursor = cursor ? JSON.stringify(cursor) : null;
  const result = db.prepare(`
    UPDATE videos
    SET
      comment_sync_cursor = ?,
      comment_scan_status = CASE WHEN ? IS NULL THEN comment_scan_status ELSE 'partial' END,
      comment_retry_after = NULL,
      updated_at = ?
    WHERE id = ?
  `).run(cleanCursor, cleanCursor, nowIso(), cleanVideoId);
  return result.changes || 0;
}

let commentStatements = null;

function getCommentStatements() {
  if (!commentStatements) {
    commentStatements = {
      upsert: db.prepare(`
        INSERT INTO comments (
          id, video_id, channel_id, author, author_channel_url, text, like_count,
          published_at, updated_at, parent_id, source, fetched_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          video_id = excluded.video_id,
          channel_id = excluded.channel_id,
          author = excluded.author,
          author_channel_url = excluded.author_channel_url,
          text = excluded.text,
          like_count = excluded.like_count,
          published_at = excluded.published_at,
          updated_at = excluded.updated_at,
          parent_id = excluded.parent_id,
          source = excluded.source,
          fetched_at = excluded.fetched_at
        RETURNING rowid
      `),
      deleteFtsByRowid: db.prepare("DELETE FROM comment_fts WHERE rowid = ?"),
      insertFts: db.prepare(`
        INSERT INTO comment_fts (rowid, text, comment_id, video_id, channel_id)
        VALUES (?, ?, ?, ?, ?)
      `),
    };
  }
  return commentStatements;
}

export function upsertComment(comment, { fetchedAt = nowIso() } = {}) {
  const statements = getCommentStatements();
  const row = statements.upsert.get(
    comment.id,
    comment.videoId,
    comment.channelId,
    comment.author || null,
    comment.authorChannelUrl || null,
    comment.text,
    Number(comment.likeCount || 0),
    comment.publishedAt || null,
    comment.updatedAt || null,
    comment.parentId || null,
    comment.source || "api",
    fetchedAt,
  );
  const commentRowid = row?.rowid;
  statements.deleteFtsByRowid.run(commentRowid);
  statements.insertFts.run(commentRowid, comment.text, comment.id, comment.videoId, comment.channelId);
  return commentRowid;
}

export function upsertComments(comments = []) {
  const fetchedAt = nowIso();
  return withDbTransaction(() => {
    for (const comment of comments) upsertComment(comment, { fetchedAt });
    return comments.length;
  });
}

export function deleteStaleCommentsForVideo(videoId, fetchedSince) {
  return withDbTransaction(() => {
    db.prepare(`
      DELETE FROM comment_fts
      WHERE rowid IN (
        SELECT rowid FROM comments WHERE video_id = ? AND fetched_at < ?
      )
    `).run(videoId, fetchedSince);
    const result = db.prepare(`
      DELETE FROM comments
      WHERE video_id = ? AND fetched_at < ?
    `).run(videoId, fetchedSince);
    return result.changes || 0;
  });
}

export function startRun({
  source = "api",
  regexMode = false,
  terms,
  channelInputs,
  maxVideosPerChannel,
  maxCommentsPerVideo,
  userId = null,
  termSetId = null,
  matchMode = "any",
}) {
  const id = stableId(`${nowIso()}:${JSON.stringify(channelInputs)}:${Math.random()}`);
  db.prepare(`
    INSERT INTO search_runs (
      id, started_at, status, source, regex_mode, terms_json,
      channel_inputs_json, max_videos_per_channel, max_comments_per_video,
      message, user_id, term_set_id, match_mode
    )
    VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    nowIso(),
    source,
    regexMode ? 1 : 0,
    JSON.stringify(terms),
    JSON.stringify(channelInputs),
    maxVideosPerChannel,
    maxCommentsPerVideo,
    "Scan started.",
    userId,
    termSetId,
    normalizeMatchMode(matchMode),
  );
  return id;
}

export function updateRun(id, patch) {
  const current = db.prepare("SELECT * FROM search_runs WHERE id = ?").get(id);
  if (!current) return;
  db.prepare(`
    UPDATE search_runs
    SET
      completed_at = ?,
      status = ?,
      message = ?,
      videos_scanned = ?,
      comments_scanned = ?,
      matches_found = ?,
      quota_units = ?
    WHERE id = ?
  `).run(
    patch.completedAt ?? current.completed_at,
    patch.status ?? current.status,
    patch.message ?? current.message,
    patch.videosScanned ?? current.videos_scanned,
    patch.commentsScanned ?? current.comments_scanned,
    patch.matchesFound ?? current.matches_found,
    patch.quotaUnits ?? current.quota_units,
    id,
  );
}

export function markInterruptedRuns(message = "Interrupted by server restart.") {
  const timestamp = nowIso();
  const result = db.prepare(`
    UPDATE search_runs
    SET
      completed_at = COALESCE(completed_at, ?),
      status = 'interrupted',
      message = COALESCE(NULLIF(message, ''), ?)
    WHERE status = 'running'
  `).run(timestamp, message);
  return result.changes || 0;
}

export function insertMatch(runId, commentId, term, matchedText) {
  db.prepare(`
    INSERT OR IGNORE INTO matches (run_id, comment_id, term, matched_text, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(runId, commentId, term, matchedText, nowIso());
}

export function insertVideoMatch(runId, videoId, term, matchedText) {
  db.prepare(`
    INSERT OR IGNORE INTO video_matches (run_id, video_id, term, matched_text, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(runId, videoId, term, matchedText, nowIso());
}

function rowToResult(row, terms = []) {
  const matchScope = row.match_scope || "comment";
  const commentId = row.comment_id || (matchScope === "comment" ? row.id : "");
  const text = row.text || row.matched_text || row.video_title || "";
  return {
    comment_id: commentId,
    video_id: row.video_id,
    channel_id: row.channel_id,
    channel_title: row.channel_title || "",
    video_title: row.video_title || "",
    author: row.author || "",
    text,
    excerpt: makeExcerpt(text, terms),
    like_count: row.like_count || 0,
    view_count: row.view_count ?? null,
    published_at: row.published_at || "",
    result_url: commentUrl(row.video_id, commentId),
    term: row.term || "",
    run_id: row.run_id || "",
    match_scope: matchScope,
  };
}

function normalizeFeedbackSearchQuery(query) {
  const cleanQuery = String(query || "").trim().replace(/\s+/g, " ").toLowerCase();
  if (!cleanQuery) {
    throw Object.assign(new Error("Search query is required."), { statusCode: 400 });
  }
  if (cleanQuery.length > 500) {
    throw Object.assign(new Error("Search query is too long."), { statusCode: 400 });
  }
  return cleanQuery;
}

function normalizeResultFeedback(feedback) {
  const cleanFeedback = String(feedback || "").trim().toLowerCase();
  if (!["related", "unrelated", "comment_relevant_video_not"].includes(cleanFeedback)) {
    throw Object.assign(
      new Error("Feedback must be related, unrelated, or comment_relevant_video_not."),
      { statusCode: 400 },
    );
  }
  return cleanFeedback;
}

function normalizeFeedbackTarget(target = {}) {
  const matchScope = String(target.matchScope || target.match_scope || "").trim() === "title"
    ? "title"
    : "comment";
  const targetId = matchScope === "title"
    ? String(target.videoId || target.video_id || target.targetId || target.target_id || "").trim()
    : String(target.commentId || target.comment_id || target.targetId || target.target_id || "").trim();
  if (!targetId) {
    throw Object.assign(new Error("Feedback target is required."), { statusCode: 400 });
  }
  return { matchScope, targetId };
}

function feedbackKey(matchScope, targetId) {
  return `${matchScope}:${targetId}`;
}

function resultFeedbackTarget(result = {}) {
  const matchScope = result.match_scope === "title" ? "title" : "comment";
  const targetId = matchScope === "title" ? result.video_id : result.comment_id;
  if (!targetId) return null;
  return { matchScope, targetId };
}

export function setSearchResultFeedback(userId, input = {}) {
  const cleanUserId = String(userId || "").trim();
  if (!cleanUserId) throw Object.assign(new Error("Sign in first."), { statusCode: 401 });
  const searchQuery = normalizeFeedbackSearchQuery(input.query || input.searchQuery || input.search_query);
  const { matchScope, targetId } = normalizeFeedbackTarget(input);
  const feedback = normalizeResultFeedback(input.feedback);
  const timestamp = nowIso();
  db.prepare(`
    INSERT INTO search_result_feedback (
      user_id, search_query, match_scope, target_id, feedback, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, search_query, match_scope, target_id) DO UPDATE SET
      feedback = excluded.feedback,
      updated_at = excluded.updated_at
  `).run(cleanUserId, searchQuery, matchScope, targetId, feedback, timestamp, timestamp);
  return db.prepare(`
    SELECT search_query, match_scope, target_id, feedback, created_at, updated_at
    FROM search_result_feedback
    WHERE user_id = ? AND search_query = ? AND match_scope = ? AND target_id = ?
  `).get(cleanUserId, searchQuery, matchScope, targetId);
}

export function deleteSearchResultFeedback(userId, input = {}) {
  const cleanUserId = String(userId || "").trim();
  if (!cleanUserId) throw Object.assign(new Error("Sign in first."), { statusCode: 401 });
  const searchQuery = normalizeFeedbackSearchQuery(input.query || input.searchQuery || input.search_query);
  const { matchScope, targetId } = normalizeFeedbackTarget(input);
  db.prepare(`
    DELETE FROM search_result_feedback
    WHERE user_id = ? AND search_query = ? AND match_scope = ? AND target_id = ?
  `).run(cleanUserId, searchQuery, matchScope, targetId);
  return { ok: true };
}

export function applySearchResultFeedback(results = [], { userId = "", query = "" } = {}) {
  const cleanUserId = String(userId || "").trim();
  if (!cleanUserId || !query || !results.length) return results;
  const searchQuery = normalizeFeedbackSearchQuery(query);
  const rows = db.prepare(`
    SELECT match_scope, target_id, feedback
    FROM search_result_feedback
    WHERE user_id = ? AND search_query = ?
  `).all(cleanUserId, searchQuery);
  if (!rows.length) return results;
  const feedbackByTarget = new Map(rows.map((row) => [
    feedbackKey(row.match_scope, row.target_id),
    row.feedback,
  ]));
  return results.map((result) => {
    const target = resultFeedbackTarget(result);
    const feedback = target ? feedbackByTarget.get(feedbackKey(target.matchScope, target.targetId)) || "" : "";
    return feedback ? { ...result, search_feedback: feedback } : result;
  });
}

export function normalizeSearchSort(sort = "date_desc") {
  const cleanSort = String(sort || "").trim().toLowerCase().replaceAll("-", "_");
  if (["relevance", "date_desc", "date_asc", "likes_desc", "views_desc"].includes(cleanSort)) {
    return cleanSort;
  }
  return "date_desc";
}

function videoTitleOrder(sort) {
  switch (normalizeSearchSort(sort)) {
    case "date_asc":
      return "COALESCE(v.published_at, v.updated_at) ASC, v.id ASC";
    case "likes_desc":
      return "COALESCE(v.published_at, v.updated_at) DESC, v.id ASC";
    case "views_desc":
      return "COALESCE(v.view_count, -1) DESC, COALESCE(v.published_at, v.updated_at) DESC, v.id ASC";
    case "date_desc":
    case "relevance":
    default:
      return "COALESCE(v.published_at, v.updated_at) DESC, v.id ASC";
  }
}

function commentSearchOrder(sort) {
  switch (normalizeSearchSort(sort)) {
    case "date_desc":
      return "COALESCE(c.published_at, c.fetched_at) DESC, c.id ASC";
    case "date_asc":
      return "COALESCE(c.published_at, c.fetched_at) ASC, c.id ASC";
    case "likes_desc":
      return "COALESCE(c.like_count, 0) DESC, COALESCE(c.published_at, c.fetched_at) DESC, c.id ASC";
    case "views_desc":
      return "COALESCE(v.view_count, -1) DESC, COALESCE(c.published_at, c.fetched_at) DESC, c.id ASC";
    case "relevance":
    default:
      return "rank";
  }
}

function resultDateValue(result) {
  const timestamp = Date.parse(result.published_at || "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function resultNumberValue(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function compareResultFallback(left, right) {
  return (
    String(left.video_title || "").localeCompare(String(right.video_title || "")) ||
    String(left.comment_id || left.video_id || "").localeCompare(String(right.comment_id || right.video_id || ""))
  );
}

function sortSearchResults(results, sort) {
  switch (normalizeSearchSort(sort)) {
    case "date_desc":
      return [...results].sort((left, right) => (
        resultDateValue(right) - resultDateValue(left) ||
        compareResultFallback(left, right)
      ));
    case "date_asc":
      return [...results].sort((left, right) => (
        resultDateValue(left) - resultDateValue(right) ||
        compareResultFallback(left, right)
      ));
    case "likes_desc":
      return [...results].sort((left, right) => (
        resultNumberValue(right.like_count) - resultNumberValue(left.like_count) ||
        resultDateValue(right) - resultDateValue(left) ||
        compareResultFallback(left, right)
      ));
    case "views_desc":
      return [...results].sort((left, right) => (
        resultNumberValue(right.view_count, -1) - resultNumberValue(left.view_count, -1) ||
        resultDateValue(right) - resultDateValue(left) ||
        resultNumberValue(right.like_count) - resultNumberValue(left.like_count) ||
        compareResultFallback(left, right)
      ));
    case "relevance":
    default:
      return results;
  }
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (character) => `\\${character}`);
}

function runRegexSearchWorker(payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./regex-search-worker.js", import.meta.url), {
      workerData: {
        ...payload,
        dbPath: DB_PATH,
      },
    });
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      const error = Object.assign(
        new Error(`Regex search exceeded the ${REGEX_SEARCH_TIMEOUT_MS}ms execution limit.`),
        { statusCode: 408 },
      );
      worker.terminate().catch(() => {});
      finish(reject, error);
    }, REGEX_SEARCH_TIMEOUT_MS);

    worker.once("message", (message) => {
      if (message?.ok) {
        finish(resolve, message.result);
        return;
      }
      finish(reject, Object.assign(new Error(message?.error?.message || "Regex search failed."), { statusCode: 422 }));
    });
    worker.once("error", (error) => finish(reject, error));
    worker.once("exit", (code) => {
      if (code !== 0) finish(reject, new Error(`Regex search worker exited with code ${code}.`));
    });
  });
}

function videoTitleResults(query, { limit = 100, sort = "date_desc", publishedAfter = "" } = {}) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return [];
  const cappedLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
  const orderBy = videoTitleOrder(sort);
  const filters = searchFilters(["v.title"], "v.published_at", { ignoredPhrases: getIgnoredPhrases(), publishedAfter });

  const tokens = parseSearchTokens(cleanQuery);
  if (!tokens.length) return [];
  const conditions = tokens.map(() => "LOWER(v.title) LIKE ? ESCAPE '\\'");
  const params = tokens.map((token) => `%${escapeLike(token).toLowerCase()}%`);
  const rows = db.prepare(`
    SELECT
      'title' AS match_scope, NULL AS comment_id, v.id AS video_id,
      v.channel_id, '' AS author, v.title AS text, 0 AS like_count,
      v.view_count, v.published_at, v.title AS video_title, ch.title AS channel_title
    FROM videos v
    JOIN channels ch ON ch.id = v.channel_id
    WHERE ${conditions.join(" AND ")} AND ${filters.sql}
    ORDER BY ${orderBy}
    LIMIT ?
  `).all(...params, ...filters.params, cappedLimit);
  return rows.map((row) => rowToResult(row, tokens));
}

export function searchComments(query, { regexMode = false, limit = 100, sort = "date_desc", publishedAfter = "" } = {}) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return [];
  if (regexMode) {
    throw new Error("Regex searches must use searchCommentsAsync().");
  }
  const cappedLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
  const cleanSort = normalizeSearchSort(sort);
  const titleResults = videoTitleResults(cleanQuery, { limit: cappedLimit, sort: cleanSort, publishedAfter });
  const filters = searchFilters(["c.text", "v.title"], "c.published_at", { ignoredPhrases: getIgnoredPhrases(), publishedAfter });

  const tokens = parseSearchTokens(cleanQuery);
  const rows = db.prepare(`
    SELECT
      c.id AS comment_id, c.video_id, c.channel_id, c.author, c.text, c.like_count,
      v.view_count, c.published_at, v.title AS video_title, ch.title AS channel_title
    FROM comment_fts f
    JOIN comments c ON c.rowid = f.rowid
    JOIN videos v ON v.id = c.video_id
    JOIN channels ch ON ch.id = c.channel_id
    WHERE comment_fts MATCH ? AND ${filters.sql}
    ORDER BY ${commentSearchOrder(cleanSort)}
    LIMIT ?
  `).all(ftsQuery(cleanQuery), ...filters.params, cappedLimit);
  return sortSearchResults([...titleResults, ...rows.map((row) => rowToResult(row, tokens))], cleanSort)
    .slice(0, cappedLimit);
}

export async function searchCommentsAsync(query, { regexMode = false, limit = 100, sort = "date_desc", publishedAfter = "" } = {}) {
  if (!regexMode) return searchComments(query, { regexMode: false, limit, sort, publishedAfter });
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return [];
  assertSafeRegexPattern(cleanQuery);
  const cappedLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
  const workerResult = await runRegexSearchWorker({
    action: "search",
    ignoredPhrases: getIgnoredPhrases(),
    publishedAfter,
    query: cleanQuery,
    limit: cappedLimit,
    sort: normalizeSearchSort(sort),
  });
  const results = [
    ...workerResult.titleRows.map((row) => rowToResult(row, [cleanQuery])),
    ...workerResult.commentRows.map((row) => rowToResult(row, [cleanQuery])),
  ];
  return sortSearchResults(results, workerResult.sort).slice(0, cappedLimit);
}

export function searchMatchSet({ terms = [], matchMode = "any", regexMode = false, limit = 100, publishedAfter = "" } = {}) {
  const cleanTerms = uniqueTerms(terms);
  if (!cleanTerms.length) return [];
  if (cleanTerms.length > 100) throw new Error("Match sets are limited to 100 terms.");
  if (regexMode) {
    throw new Error("Regex match sets must use searchMatchSetAsync().");
  }
  const cappedLimit = Math.max(1, Math.min(Number(limit) || 100, 1000));
  const normalizedMatchMode = normalizeMatchMode(matchMode);
  const matchers = compileMatchers(cleanTerms);
  const joiner = normalizedMatchMode === "all" ? " AND " : " OR ";
  const params = cleanTerms.map((term) => `%${escapeLike(term).toLowerCase()}%`);
  const commentConditions = cleanTerms.map(() => "LOWER(c.text) LIKE ? ESCAPE '\\'").join(joiner);
  const titleConditions = cleanTerms.map(() => "LOWER(v.title) LIKE ? ESCAPE '\\'").join(joiner);
  const filters = { ignoredPhrases: getIgnoredPhrases(), publishedAfter };
  const commentFilters = searchFilters(["c.text", "v.title"], "c.published_at", filters);
  const titleFilters = searchFilters(["v.title"], "v.published_at", filters);
  const commentRows = db.prepare(`
    SELECT
      'comment' AS match_scope, c.id AS comment_id, c.video_id, c.channel_id,
      c.author, c.text, c.like_count, c.published_at,
      v.view_count, v.title AS video_title, ch.title AS channel_title
    FROM comments c
    JOIN videos v ON v.id = c.video_id
    JOIN channels ch ON ch.id = c.channel_id
    WHERE (${commentConditions}) AND ${commentFilters.sql}
    ORDER BY COALESCE(c.published_at, c.fetched_at) DESC, c.id ASC
    LIMIT ?
  `).all(...params, ...commentFilters.params, cappedLimit);
  const titleRows = db.prepare(`
    SELECT
      'title' AS match_scope, NULL AS comment_id, v.id AS video_id,
      v.channel_id, '' AS author, v.title AS text, 0 AS like_count,
      v.view_count, v.published_at, v.title AS video_title, ch.title AS channel_title
    FROM videos v
    JOIN channels ch ON ch.id = v.channel_id
    WHERE (${titleConditions}) AND ${titleFilters.sql}
    ORDER BY COALESCE(v.published_at, v.updated_at) DESC, v.id ASC
    LIMIT ?
  `).all(...params, ...titleFilters.params, cappedLimit);

  const results = [...commentRows, ...titleRows]
    .map((row) => ({ row, matchedTerms: findTermMatches(row.text || "", matchers) }))
    .filter(({ matchedTerms }) => (
      normalizedMatchMode === "all"
        ? matchedTerms.length === matchers.length
        : matchedTerms.length > 0
    ))
    .slice(0, cappedLimit)
    .map(({ row, matchedTerms }) => rowToResult({
      ...row,
      term: matchedTerms[0],
    }, cleanTerms));
  return sortSearchResults(results, "date_desc").slice(0, cappedLimit);
}

export async function searchMatchSetAsync(options = {}) {
  const cleanTerms = uniqueTerms(options.terms || []);
  if (!options.regexMode) return searchMatchSet({ ...options, terms: cleanTerms, regexMode: false });
  if (!cleanTerms.length) return [];
  if (cleanTerms.length > 100) throw new Error("Match sets are limited to 100 terms.");
  for (const term of cleanTerms) assertSafeRegexPattern(term);
  const cappedLimit = Math.max(1, Math.min(Number(options.limit) || 100, 1000));
  const workerResult = await runRegexSearchWorker({
    action: "match-set",
    ignoredPhrases: getIgnoredPhrases(),
    publishedAfter: options.publishedAfter || "",
    terms: cleanTerms,
    matchMode: normalizeMatchMode(options.matchMode),
    limit: cappedLimit,
  });
  const results = [
    ...workerResult.titleRows.map((row) => rowToResult(row, cleanTerms)),
    ...workerResult.commentRows.map((row) => rowToResult(row, cleanTerms)),
  ];
  return sortSearchResults(results, workerResult.sort).slice(0, cappedLimit);
}

export function listMatches({ runId = "", term = "", limit = 100, uniqueComments = false, userId = "", publishedAfter = "" } = {}) {
  const rawLimit = Number(limit);
  const hasLimit = rawLimit !== 0;
  const cappedLimit = Math.max(1, Math.min(rawLimit || 100, 500));
  const conditions = [];
  const params = [];

  if (userId) {
    conditions.push("sr.user_id = ?");
    params.push(userId);
  }

  if (runId) {
    conditions.push("m.run_id = ?");
    params.push(runId);
  }
  if (term) {
    conditions.push("m.term = ?");
    params.push(term);
  }

  const filters = { ignoredPhrases: getIgnoredPhrases(), publishedAfter };
  const commentFilters = searchFilters(["c.text", "v.title"], "c.published_at", filters);
  const titleFilters = searchFilters(["v.title"], "v.published_at", filters);
  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "WHERE 1=1";
  const limitClause = hasLimit ? "LIMIT ?" : "";
  const limitParams = hasLimit ? [cappedLimit] : [];

  const commentRows = db.prepare(`
    SELECT
      'comment' AS match_scope, m.created_at,
      m.run_id, m.comment_id, m.term, m.matched_text AS text,
      c.video_id, c.channel_id, c.author, c.like_count, c.published_at,
      v.view_count, v.title AS video_title, ch.title AS channel_title
    FROM matches m
    JOIN search_runs sr ON sr.id = m.run_id
    JOIN comments c ON c.id = m.comment_id
    JOIN videos v ON v.id = c.video_id
    JOIN channels ch ON ch.id = c.channel_id
    ${whereClause} AND ${commentFilters.sql}
    ORDER BY m.created_at DESC
    ${limitClause}
  `).all(...params, ...commentFilters.params, ...limitParams);
  const videoRows = db.prepare(`
    SELECT
      'title' AS match_scope, vm.created_at,
      vm.run_id, NULL AS comment_id, vm.term, vm.matched_text AS text,
      v.id AS video_id, v.channel_id, '' AS author, 0 AS like_count,
      v.view_count, v.published_at, v.title AS video_title, ch.title AS channel_title
    FROM video_matches vm
    JOIN search_runs sr ON sr.id = vm.run_id
    JOIN videos v ON v.id = vm.video_id
    JOIN channels ch ON ch.id = v.channel_id
    ${whereClause.replaceAll("m.", "vm.")} AND ${titleFilters.sql}
    ORDER BY vm.created_at DESC
    ${limitClause}
  `).all(...params, ...titleFilters.params, ...limitParams);
  const rows = [...commentRows, ...videoRows]
    .sort((left, right) => String(right.created_at || "").localeCompare(String(left.created_at || "")));
  const limitedRows = hasLimit ? rows.slice(0, cappedLimit) : rows;
  const results = limitedRows.map((row) => rowToResult(row, [row.term]));
  if (!uniqueComments) return results;

  const seen = new Set();
  return results.filter((result) => {
    const key =
      result.match_scope === "title"
        ? `title:${result.video_id}:${result.term}`
        : `comment:${result.comment_id}:${result.term}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function listRuns(limit = 20, { userId = "" } = {}) {
  const whereClause = userId ? "WHERE user_id = ?" : "";
  const params = userId ? [userId] : [];
  return db
    .prepare(`SELECT * FROM search_runs ${whereClause} ORDER BY started_at DESC LIMIT ?`)
    .all(...params, Math.max(1, Math.min(Number(limit) || 20, 100)))
    .map((run) => ({
      ...run,
      regex_mode: Boolean(run.regex_mode),
      terms: JSON.parse(run.terms_json || "[]"),
      channel_inputs: JSON.parse(run.channel_inputs_json || "[]"),
    }));
}

export function quotaEstimate(now = new Date(), extraRuns = []) {
  const window = quotaWindow(now);
  const rows = db.prepare(`
    SELECT
      id, started_at, status, quota_units, videos_scanned,
      comments_scanned, matches_found, message
    FROM search_runs
    WHERE started_at >= ? AND started_at < ?
    ORDER BY started_at DESC
  `).all(window.start.toISOString(), window.end.toISOString());

  const runMap = new Map(rows.map((run) => [run.id, run]));
  for (const run of extraRuns) {
    if (!run?.id || runMap.has(run.id)) continue;
    if (run.started_at < window.start.toISOString() || run.started_at >= window.end.toISOString()) continue;
    runMap.set(run.id, run);
  }

  const runs = [...runMap.values()].sort((left, right) => String(right.started_at).localeCompare(String(left.started_at)));
  const usedUnits = runs.reduce((total, run) => total + Number(run.quota_units || 0), 0);
  const dailyLimitUnits = dailyQuotaLimitUnits();
  return {
    source: "local-runs",
    estimated: true,
    timeZone: window.timeZone,
    quotaDate: window.quotaDate,
    windowStart: window.start.toISOString(),
    windowEnd: window.end.toISOString(),
    dailyLimitUnits,
    usedUnits,
    remainingUnits: Math.max(0, dailyLimitUnits - usedUnits),
    percentUsed: Math.min(100, Math.round((usedUnits / dailyLimitUnits) * 1000) / 10),
    runs,
  };
}

export function stats() {
  const one = (sql) => db.prepare(sql).get();
  return {
    channels: one("SELECT count(*) AS count FROM channels").count,
    watched_channels: one("SELECT count(*) AS count FROM watch_channels").count,
    watched_terms: one("SELECT count(*) AS count FROM watch_terms").count,
    videos: one("SELECT count(*) AS count FROM videos").count,
    comments: one("SELECT count(*) AS count FROM comments").count,
    matches: one("SELECT (SELECT count(*) FROM matches) + (SELECT count(*) FROM video_matches) AS count").count,
    runs: one("SELECT count(*) AS count FROM search_runs").count,
    last_synced_at: one(`
      SELECT MAX(completed_at) AS completed_at FROM search_runs
      WHERE status IN ('complete', 'quota-paused')
    `).completed_at,
  };
}

initDb();
