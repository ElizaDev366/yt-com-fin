import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  APP_BASE_URL,
  HOST,
  LOCAL_AUTH_ENABLED,
  PORT,
  PUBLIC_REGISTRATION_ENABLED,
  ROOT_DIR,
  SESSION_COOKIE_SECURE,
  YOUTUBE_API_KEY,
} from "./config.js";
import {
  authenticateUser,
  applySearchResultFeedback,
  createSession,
  createTermSet,
  createUser,
  deleteWatchChannel,
  deleteSession,
  deleteSearchResultFeedback,
  deleteTermSet,
  deleteTermSetTerm,
  ensureDefaultTermSet,
  findOrCreateOAuthUser,
  getBackfillSettings,
  getIgnoredPhrases,
  getTermSet,
  getUserBySessionToken,
  listMatches,
  listRuns,
  listTermSets,
  listWatchChannels,
  markInterruptedRuns,
  quotaEstimate,
  saveWatchChannel,
  saveIgnoredPhrases,
  saveTermSetTerm,
  setSearchResultFeedback,
  searchCommentsAsync,
  searchMatchSetAsync,
  stats,
  updateTermSet,
  updateBackfillSettings,
  userCount,
} from "./db.js";
import { log, LOG_PATH, readRecentLogs } from "./logger.js";
import { enabledOAuthProviders, exchangeAuthorizationCode, oauthAuthorizationUrl, oauthProvider } from "./oauth.js";
import { scanChannels } from "./scanner.js";
import { asArray, parseLines, unique } from "./utils.js";

const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const jobs = new Map();
const oauthStates = new Map();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_REQUEST_BODY_BYTES = 256 * 1024;
export const FIXED_BACKFILL_SCHEDULE = Object.freeze({
  timeLocal: "04:00",
  timeZone: "America/New_York",
});
let schedulerTimer = null;
let activeBackfillJobId = "";

function sendJson(response, statusCode, payload, headers = {}) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  response.end(JSON.stringify(payload, null, 2));
}

function sendError(response, statusCode, error) {
  sendJson(response, statusCode, {
    error: error.message || String(error),
  });
}

function routeError(response, error) {
  log("route.error", {
    statusCode: error.statusCode || 500,
    message: error.message,
    error,
  });
  sendError(response, error.statusCode || 500, error);
}

function redirect(response, location, statusCode = 302, headers = {}) {
  response.writeHead(statusCode, {
    location,
    ...headers,
  });
  response.end();
}

async function readRequestBody(request) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      request.resume();
      throw Object.assign(new Error("Request body is too large."), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
}

async function readJson(request) {
  const text = await readRequestBody(request);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Request body must contain valid JSON."), { statusCode: 400 });
  }
}

async function readForm(request) {
  const text = await readRequestBody(request);
  if (!text) return {};
  if ((request.headers["content-type"] || "").includes("application/json")) {
    try {
      return JSON.parse(text);
    } catch {
      throw Object.assign(new Error("Request body must contain valid JSON."), { statusCode: 400 });
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

function parseCookies(header = "") {
  return Object.fromEntries(
    String(header)
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...valueParts] = part.split("=");
        return [decodeURIComponent(name), decodeURIComponent(valueParts.join("="))];
      }),
  );
}

function sessionCookie(token, expiresAt) {
  const attributes = [
    `ytcs_session=${encodeURIComponent(token || "")}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (expiresAt) attributes.push(`Expires=${new Date(expiresAt).toUTCString()}`);
  if (!token) attributes.push("Max-Age=0");
  if (SESSION_COOKIE_SECURE) attributes.push("Secure");
  return attributes.join("; ");
}

function currentUser(request) {
  const token = parseCookies(request.headers.cookie || "").ytcs_session || "";
  return getUserBySessionToken(token);
}

function requireUser(request) {
  const user = currentUser(request);
  if (!user) throw Object.assign(new Error("Sign in first."), { statusCode: 401 });
  return user;
}

function requireControlUser(request) {
  if (userCount() === 0) return currentUser(request);
  return requireUser(request);
}

function registrationAllowed() {
  return userCount() === 0 || PUBLIC_REGISTRATION_ENABLED;
}

function localRegistrationAllowed() {
  return LOCAL_AUTH_ENABLED && registrationAllowed();
}

function requireLocalAuth() {
  if (!LOCAL_AUTH_ENABLED) {
    throw Object.assign(new Error("Username/password sign-in is disabled. Use Google sign-in."), { statusCode: 403 });
  }
}

function pathPart(pathname, prefix) {
  if (!pathname.startsWith(prefix)) return "";
  return pathname.slice(prefix.length).split("/").filter(Boolean)[0] || "";
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  return "application/octet-stream";
}

function requestBaseUrl(request) {
  if (APP_BASE_URL) return APP_BASE_URL;
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const forwardedHost = String(request.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const protocol = forwardedProto || (SESSION_COOKIE_SECURE ? "https" : "http");
  const host = forwardedHost || request.headers.host || `${HOST}:${PORT}`;
  return `${protocol}://${host}`.replace(/\/+$/, "");
}

function oauthRedirectUri(request, providerId) {
  return `${requestBaseUrl(request)}/api/auth/${providerId}/callback`;
}

function cleanupOAuthStates() {
  const cutoff = Date.now() - OAUTH_STATE_TTL_MS;
  for (const [state, record] of oauthStates) {
    if (record.createdAt < cutoff) oauthStates.delete(state);
  }
}

function parseOAuthProfile(payload) {
  if (!payload.user) return null;
  try {
    return JSON.parse(payload.user);
  } catch {
    return null;
  }
}

function startOAuth(request, response, providerId, user = null) {
  oauthProvider(providerId);
  cleanupOAuthStates();
  const state = crypto.randomBytes(24).toString("base64url");
  const nonce = crypto.randomBytes(24).toString("base64url");
  oauthStates.set(state, {
    providerId,
    nonce,
    createdAt: Date.now(),
    linkUserId: user?.id || "",
  });
  redirect(response, oauthAuthorizationUrl(providerId, {
    redirectUri: oauthRedirectUri(request, providerId),
    state,
    nonce,
  }));
}

async function finishOAuth(request, response, requestUrl, providerId) {
  const payload = request.method === "POST"
    ? await readForm(request)
    : Object.fromEntries(requestUrl.searchParams);
  const error = payload.error_description || payload.error;
  if (error) throw new Error(error);

  const stateRecord = oauthStates.get(payload.state || "");
  oauthStates.delete(payload.state || "");
  if (!stateRecord || stateRecord.providerId !== providerId || Date.now() - stateRecord.createdAt > OAUTH_STATE_TTL_MS) {
    throw new Error("Sign-in session expired. Please try again.");
  }
  if (!payload.code) throw new Error("Sign-in callback did not include an authorization code.");

  const profile = await exchangeAuthorizationCode(providerId, {
    code: payload.code,
    redirectUri: oauthRedirectUri(request, providerId),
    nonce: stateRecord.nonce,
    profile: parseOAuthProfile(payload),
  });
  const nextUser = findOrCreateOAuthUser(profile, {
    linkUserId: stateRecord.linkUserId,
    allowCreate: registrationAllowed(),
  });
  const session = createSession(nextUser.id);
  redirect(response, "/", 303, {
    "set-cookie": sessionCookie(session.token, session.expiresAt),
  });
}

function serveStatic(requestUrl, response) {
  const requestedPath = requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname;
  const filePath = path.resolve(PUBLIC_DIR, `.${decodeURIComponent(requestedPath)}`);
  const insidePublic = filePath === PUBLIC_DIR || filePath.startsWith(`${PUBLIC_DIR}${path.sep}`);
  if (!insidePublic || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return false;
  }
  response.writeHead(200, { "content-type": contentType(filePath) });
  fs.createReadStream(filePath).pipe(response);
  return true;
}

function scanInputs(body) {
  return {
    channelInputs: unique([
      ...parseLines(body.channelText),
      ...asArray(body.channels),
    ]),
    terms: unique([
      ...parseLines(body.termText),
      ...asArray(body.terms),
    ]),
  };
}

function publishedAfter(requestUrl) {
  const period = requestUrl.searchParams.get("period") || "all";
  if (period === "all") return "";
  const days = { week: 7, month: 30, year: 365 }[period];
  if (!Number.isInteger(days)) throw Object.assign(new Error("Choose week, month, year, or all."), { statusCode: 400 });
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function numberOption(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  return Number(value);
}

function anyJobRunning() {
  return [...jobs.values()].some((job) => job.status === "running");
}

function activeQuotaRuns() {
  return [...jobs.values()]
    .filter((job) => job.status === "running" && job.progress?.totals)
    .map((job) => {
      const totals = job.progress.totals || {};
      return {
        id: totals.runId || job.id,
        started_at: job.started_at,
        status: job.status,
        quota_units: Number(totals.quotaUnits || 0),
        videos_scanned: Number(totals.videosScanned || 0),
        comments_scanned: Number(totals.commentsScanned || 0),
        matches_found: Number(totals.matchesFound || 0),
        message: job.message || "",
      };
    });
}

function backfillChannelInputs() {
  const seen = new Set();
  return listWatchChannels({ enabledOnly: true })
    .filter((channel) => {
      const key = channel.channel_id || String(channel.input || "").trim().toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((channel) => channel.input)
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }));
}

function rotateInputs(inputs, startIndex) {
  if (!inputs.length) return [];
  const normalizedStart = Math.max(0, Math.floor(Number(startIndex) || 0)) % inputs.length;
  return [...inputs.slice(normalizedStart), ...inputs.slice(0, normalizedStart)];
}

function backfillQuotaBudget(settings, now = new Date()) {
  const quota = quotaEstimate(now, activeQuotaRuns());
  const configuredLimit = Math.max(1, Math.floor(Number(settings.maxQuotaUnits) || quota.dailyLimitUnits));
  const budgetUnits = Math.max(0, Math.min(
    configuredLimit - Number(quota.usedUnits || 0),
    Number(quota.remainingUnits || 0),
  ));
  return {
    quota,
    configuredLimit,
    budgetUnits,
  };
}

function startScanJob(body, user = null) {
  if (anyJobRunning()) {
    throw Object.assign(new Error("A sync job is already running."), { statusCode: 409 });
  }
  const id = crypto.randomUUID();
  const inputs = scanInputs(body);
  const termSet = user && body.termSetId ? getTermSet(user.id, body.termSetId) : null;
  const terms = inputs.terms.length ? inputs.terms : termSet?.terms?.map((term) => term.term) || [];
  const regexMode = body.regexMode === undefined ? Boolean(termSet?.regex_mode) : Boolean(body.regexMode);
  log("scan.job.queued", {
    jobId: id,
    channelCount: inputs.channelInputs.length,
    channelSample: inputs.channelInputs.slice(0, 10),
    termCount: terms.length,
    maxVideosPerChannel: numberOption(body.maxVideosPerChannel, 25),
    maxCommentsPerVideo: numberOption(body.maxCommentsPerVideo, 100),
    regexMode,
    matchMode: body.matchMode || termSet?.match_mode || "any",
    userId: user?.id || null,
    termSetId: termSet?.id || null,
  });
  const job = {
    id,
    status: "running",
    message: "Sync queued.",
    started_at: new Date().toISOString(),
    completed_at: "",
    progress: {},
    result: null,
    error: "",
    user_id: user?.id || null,
  };
  jobs.set(id, job);

  scanChannels({
    channelInputs: inputs.channelInputs,
    terms,
    maxVideosPerChannel: numberOption(body.maxVideosPerChannel, 25),
    maxCommentsPerVideo: numberOption(body.maxCommentsPerVideo, 100),
    regexMode,
    matchMode: body.matchMode || termSet?.match_mode || "any",
    userId: user?.id || null,
    termSetId: termSet?.id || null,
    onProgress(event) {
      job.message = event.message || job.message;
      job.progress = event;
      log("scan.job.progress", {
        jobId: id,
        phase: event.phase,
        message: event.message,
        totals: event.totals,
        channel: event.channel?.title || event.channel?.id || "",
        video: event.video?.title || event.video?.id || "",
      });
    },
  })
    .then((result) => {
      job.status = result.status || "complete";
      job.completed_at = new Date().toISOString();
      job.message = result.message || "Sync complete.";
      job.result = result;
      log("scan.job.finished", {
        jobId: id,
        status: job.status,
        message: job.message,
        result,
      });
    })
    .catch((error) => {
      job.status = "failed";
      job.completed_at = new Date().toISOString();
      job.message = error.message;
      job.error = error.message;
      log("scan.job.failed", {
        jobId: id,
        message: error.message,
        error,
      });
    });

  return job;
}

function startBackfillJob({ reason = "manual" } = {}) {
  if (anyJobRunning()) {
    throw Object.assign(new Error("A sync job is already running."), { statusCode: 409 });
  }

  const currentSettings = getBackfillSettings();
  const allChannelInputs = backfillChannelInputs();
  if (!allChannelInputs.length) {
    throw Object.assign(new Error("Add at least one channel before running backfill."), { statusCode: 400 });
  }
  const startIndex = currentSettings.nextChannelIndex % allChannelInputs.length;
  const channelInputs = rotateInputs(allChannelInputs, startIndex);
  const quotaBudget = backfillQuotaBudget(currentSettings);
  if (quotaBudget.budgetUnits <= 0) {
    throw Object.assign(
      new Error("No local YouTube quota remains for the current Pacific Time quota day."),
      { statusCode: 429 },
    );
  }
  const settings = updateBackfillSettings({
    lastStartedAt: new Date().toISOString(),
    lastCompletedAt: "",
    lastStatus: "running",
    lastMessage: `${reason === "daily" ? "Daily" : "Manual"} backfill started.`,
    nextChannelIndex: startIndex,
  });
  const id = crypto.randomUUID();
  activeBackfillJobId = id;
  log("backfill.job.queued", {
    jobId: id,
    reason,
    channelCount: allChannelInputs.length,
    startIndex,
    startChannel: channelInputs[0] || "",
    maxVideosPerChannel: settings.maxVideosPerChannel,
    maxCommentsPerVideo: settings.maxCommentsPerVideo,
    maxQuotaUnits: settings.maxQuotaUnits,
    quotaBudgetUnits: quotaBudget.budgetUnits,
    quotaUsedUnits: quotaBudget.quota.usedUnits,
    dailyLimitUnits: quotaBudget.quota.dailyLimitUnits,
    requestDelayMs: settings.requestDelayMs,
  });
  const job = {
    id,
    type: "backfill",
    status: "running",
    message: settings.lastMessage,
    started_at: settings.lastStartedAt,
    completed_at: "",
    progress: {},
    result: null,
    error: "",
    backfill: {
      channelCount: allChannelInputs.length,
      startChannelIndex: startIndex,
      startChannel: channelInputs[0] || "",
      quotaBudgetUnits: quotaBudget.budgetUnits,
      quotaUsedUnits: quotaBudget.quota.usedUnits,
      dailyLimitUnits: quotaBudget.quota.dailyLimitUnits,
    },
  };
  jobs.set(id, job);

  scanChannels({
    channelInputs,
    terms: [],
    useSavedTerms: false,
    maxVideosPerChannel: settings.maxVideosPerChannel,
    maxCommentsPerVideo: settings.maxCommentsPerVideo,
    quotaBudgetUnits: quotaBudget.budgetUnits,
    requestDelayMs: settings.requestDelayMs,
    coverageFirstBackfill: true,
    regexMode: false,
    onProgress(event) {
      job.message = event.message || job.message;
      job.progress = event;
      log("backfill.job.progress", {
        jobId: id,
        phase: event.phase,
        message: event.message,
        totals: event.totals,
        channel: event.channel?.title || event.channel?.id || "",
        video: event.video?.title || event.video?.id || "",
      });
    },
  })
    .then((result) => {
      job.status = result.status || "complete";
      job.completed_at = new Date().toISOString();
      job.message = result.message || "Backfill complete.";
      job.result = result;
      const channelsScanned = Math.max(0, Math.floor(Number(result.channelsScanned) || 0));
      const nextChannelIndex = result.status === "complete"
        ? 0
        : (startIndex + channelsScanned) % allChannelInputs.length;
      updateBackfillSettings({
        lastCompletedAt: job.completed_at,
        lastRunId: result.runId || "",
        lastStatus: job.status,
        lastMessage: job.message,
        nextChannelIndex,
      });
      log("backfill.job.finished", {
        jobId: id,
        status: job.status,
        message: job.message,
        nextChannelIndex,
        result,
      });
    })
    .catch((error) => {
      job.status = "failed";
      job.completed_at = new Date().toISOString();
      job.message = error.message;
      job.error = error.message;
      updateBackfillSettings({
        lastCompletedAt: job.completed_at,
        lastStatus: "failed",
        lastMessage: error.message,
      });
      log("backfill.job.failed", {
        jobId: id,
        message: error.message,
        error,
      });
    })
    .finally(() => {
      if (activeBackfillJobId === id) activeBackfillJobId = "";
    });

  return job;
}

function timeZoneParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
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
    hour: parts.hour,
    minute: parts.minute,
  };
}

function timeZoneDateKey(date, timeZone) {
  const parts = timeZoneParts(date, timeZone);
  return [
    String(parts.year).padStart(4, "0"),
    String(parts.month).padStart(2, "0"),
    String(parts.day).padStart(2, "0"),
  ].join("-");
}

function safeTimeZoneDateKey(value, timeZone) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return timeZoneDateKey(date, timeZone);
}

function backfillSchedule(settings = {}) {
  const timeLocal = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(settings.timeLocal || ""))
    ? settings.timeLocal
    : FIXED_BACKFILL_SCHEDULE.timeLocal;
  return {
    timeLocal,
    timeZone: settings.timeZone || FIXED_BACKFILL_SCHEDULE.timeZone,
  };
}

export function dailyBackfillDue(settings, now = new Date()) {
  if (!settings.enabled || anyJobRunning()) return false;
  const { timeLocal, timeZone } = backfillSchedule(settings);
  const [hour, minute] = timeLocal.split(":").map(Number);
  const nowParts = timeZoneParts(now, timeZone);
  if (nowParts.hour !== hour || nowParts.minute !== minute) return false;
  const todayKey = timeZoneDateKey(now, timeZone);
  if (settings.lastStartedAt && safeTimeZoneDateKey(settings.lastStartedAt, timeZone) === todayKey) {
    return false;
  }
  return true;
}

function checkDailyBackfill() {
  const settings = getBackfillSettings();
  if (!dailyBackfillDue(settings)) return;
  try {
    log("backfill.daily.due", {
      timeLocal: settings.timeLocal,
      timeZone: settings.timeZone,
      nextChannelIndex: settings.nextChannelIndex,
    });
    startBackfillJob({ reason: "daily" });
  } catch (error) {
    updateBackfillSettings({
      lastCompletedAt: new Date().toISOString(),
      lastStatus: "failed",
      lastMessage: error.message,
    });
    log("backfill.daily.failed", {
      message: error.message,
      error,
    });
  }
}

function markInterruptedBackfillOnStartup() {
  const interruptedRuns = markInterruptedRuns("Interrupted by server restart.");
  if (interruptedRuns) {
    log("runs.interrupted-on-startup", { count: interruptedRuns });
  }
  const settings = getBackfillSettings();
  if (settings.lastStatus !== "running") return;
  const nextSettings = updateBackfillSettings({
    lastCompletedAt: new Date().toISOString(),
    lastStatus: "interrupted",
    lastMessage: "Backfill interrupted by server restart. It can resume from saved cursors.",
  });
  log("backfill.interrupted-on-startup", {
    lastStartedAt: settings.lastStartedAt,
    lastRunId: settings.lastRunId,
    nextChannelIndex: nextSettings.nextChannelIndex,
  });
}

async function route(request, response) {
  const requestUrl = new URL(request.url, `http://${request.headers.host || "127.0.0.1"}`);
  const user = currentUser(request);

  if (requestUrl.pathname === "/favicon.ico" && request.method === "GET") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (requestUrl.pathname === "/api/auth/me" && request.method === "GET") {
    sendJson(response, 200, {
      user,
      hasUsers: userCount() > 0,
      localAuthEnabled: LOCAL_AUTH_ENABLED,
      registrationAllowed: localRegistrationAllowed(),
      ssoProviders: enabledOAuthProviders(),
      termSets: user ? listTermSets(user.id) : [],
    });
    return;
  }

  if (requestUrl.pathname === "/api/auth/providers" && request.method === "GET") {
    sendJson(response, 200, { providers: enabledOAuthProviders() });
    return;
  }

  if (requestUrl.pathname === "/api/auth/register" && request.method === "POST") {
    requireLocalAuth();
    if (!localRegistrationAllowed()) {
      throw Object.assign(new Error("New account registration is disabled."), { statusCode: 403 });
    }
    const body = await readJson(request);
    if (!localRegistrationAllowed()) {
      throw Object.assign(new Error("New account registration is disabled."), { statusCode: 403 });
    }
    const nextUser = createUser(body.username, body.password);
    const session = createSession(nextUser.id);
    sendJson(response, 201, {
      user: nextUser,
      termSets: listTermSets(nextUser.id),
    }, {
      "set-cookie": sessionCookie(session.token, session.expiresAt),
    });
    return;
  }

  if (requestUrl.pathname === "/api/auth/login" && request.method === "POST") {
    requireLocalAuth();
    const body = await readJson(request);
    const nextUser = authenticateUser(body.username, body.password);
    const session = createSession(nextUser.id);
    sendJson(response, 200, {
      user: nextUser,
      termSets: listTermSets(nextUser.id),
    }, {
      "set-cookie": sessionCookie(session.token, session.expiresAt),
    });
    return;
  }

  if (requestUrl.pathname === "/api/auth/logout" && request.method === "POST") {
    deleteSession(parseCookies(request.headers.cookie || "").ytcs_session || "");
    sendJson(response, 200, { ok: true }, {
      "set-cookie": sessionCookie("", null),
    });
    return;
  }

  const oauthRoute = requestUrl.pathname.match(/^\/api\/auth\/([^/]+)\/(start|callback)$/);
  if (oauthRoute) {
    const [, providerId, action] = oauthRoute;
    if (action === "start" && request.method === "GET") {
      startOAuth(request, response, providerId, user);
      return;
    }
    if (action === "callback" && (request.method === "GET" || request.method === "POST")) {
      try {
        await finishOAuth(request, response, requestUrl, providerId);
      } catch (error) {
        redirect(response, `/?auth_error=${encodeURIComponent(error.message || "Sign-in failed.")}`, 303);
      }
      return;
    }
  }

  if (requestUrl.pathname === "/api/backfill" && request.method === "GET") {
    requireUser(request);
    sendJson(response, 200, {
      settings: getBackfillSettings(),
      quota: quotaEstimate(new Date(), activeQuotaRuns()),
      activeJob: activeBackfillJobId ? jobs.get(activeBackfillJobId) || null : null,
    });
    return;
  }

  if (requestUrl.pathname === "/api/backfill" && request.method === "PATCH") {
    requireUser(request);
    const body = await readJson(request);
    sendJson(response, 200, { settings: updateBackfillSettings(body) });
    return;
  }

  if (requestUrl.pathname === "/api/backfill/reset" && request.method === "POST") {
    requireUser(request);
    const settings = updateBackfillSettings({
      lastStartedAt: "",
      lastCompletedAt: "",
      lastRunId: "",
      lastStatus: "",
      lastMessage: "Backfill scheduler state reset. Recorded quota usage is unchanged.",
    });
    log("backfill.state-reset", {
      maxQuotaUnits: settings.maxQuotaUnits,
      nextChannelIndex: settings.nextChannelIndex,
    });
    sendJson(response, 200, { settings });
    return;
  }

  if (requestUrl.pathname === "/api/backfill/run" && request.method === "POST") {
    requireUser(request);
    sendJson(response, 202, startBackfillJob({ reason: "manual" }));
    return;
  }

  if (requestUrl.pathname === "/api/term-sets" && request.method === "GET") {
    const requiredUser = requireUser(request);
    sendJson(response, 200, { termSets: listTermSets(requiredUser.id) });
    return;
  }

  if (requestUrl.pathname === "/api/term-sets" && request.method === "POST") {
    const requiredUser = requireUser(request);
    const body = await readJson(request);
    const termSet = createTermSet(requiredUser.id, {
      name: body.name,
      matchMode: body.matchMode,
      regexMode: body.regexMode,
      terms: unique([...parseLines(body.termText), ...asArray(body.terms)]),
    });
    sendJson(response, 201, { termSet, termSets: listTermSets(requiredUser.id) });
    return;
  }

  if (requestUrl.pathname === "/api/match-set-results" && request.method === "GET") {
    const requiredUser = requireUser(request);
    const setId = requestUrl.searchParams.get("set_id") || ensureDefaultTermSet(requiredUser.id).id;
    const termSet = getTermSet(requiredUser.id, setId);
    if (!termSet) {
      sendError(response, 404, new Error("Match set not found."));
      return;
    }
    sendJson(response, 200, {
      termSet,
      results: await searchMatchSetAsync({
        publishedAfter: publishedAfter(requestUrl),
        terms: termSet.terms.map((term) => term.term),
        matchMode: termSet.match_mode,
        regexMode: termSet.regex_mode,
        limit: Number(requestUrl.searchParams.get("limit") || 500),
      }),
    });
    return;
  }

  if (requestUrl.pathname.startsWith("/api/term-sets/")) {
    const requiredUser = requireUser(request);
    const [, , setId, subresource] = requestUrl.pathname.split("/").filter(Boolean);

    if (!setId) {
      sendError(response, 404, new Error("Match set not found."));
      return;
    }

    if (!subresource && request.method === "PATCH") {
      const body = await readJson(request);
      const termSet = updateTermSet(requiredUser.id, setId, {
        name: body.name,
        matchMode: body.matchMode,
        regexMode: body.regexMode,
        terms: body.terms === undefined && body.termText === undefined
          ? undefined
          : unique([...parseLines(body.termText), ...asArray(body.terms)]),
      });
      sendJson(response, 200, { termSet, termSets: listTermSets(requiredUser.id) });
      return;
    }

    if (!subresource && request.method === "DELETE") {
      const fallback = deleteTermSet(requiredUser.id, setId);
      sendJson(response, 200, { ok: true, activeTermSet: fallback, termSets: listTermSets(requiredUser.id) });
      return;
    }

    if (subresource === "terms" && request.method === "POST") {
      const body = await readJson(request);
      const terms = unique([...parseLines(body.term), ...parseLines(body.termText), ...asArray(body.terms)]);
      sendJson(response, 201, { terms: terms.map((term) => saveTermSetTerm(requiredUser.id, setId, term)) });
      return;
    }

    if (subresource === "terms" && request.method === "DELETE") {
      deleteTermSetTerm(requiredUser.id, setId, requestUrl.searchParams.get("term") || "");
      sendJson(response, 200, { ok: true });
      return;
    }
  }

  if (requestUrl.pathname === "/api/config" && request.method === "GET") {
    sendJson(response, 200, {
      hasApiKey: Boolean(YOUTUBE_API_KEY),
      localAuthEnabled: LOCAL_AUTH_ENABLED,
      ssoProviders: enabledOAuthProviders(),
    });
    return;
  }

  if (requestUrl.pathname === "/api/stats" && request.method === "GET") {
    requireControlUser(request);
    sendJson(response, 200, stats());
    return;
  }

  if (requestUrl.pathname === "/api/quota" && request.method === "GET") {
    requireControlUser(request);
    sendJson(response, 200, quotaEstimate(new Date(), activeQuotaRuns()));
    return;
  }

  if (requestUrl.pathname === "/api/logs" && request.method === "GET") {
    requireControlUser(request);
    sendJson(response, 200, {
      path: LOG_PATH,
      logs: readRecentLogs(Number(requestUrl.searchParams.get("limit") || 250)),
    });
    return;
  }

  if (requestUrl.pathname === "/api/channels" && request.method === "GET") {
    requireControlUser(request);
    sendJson(response, 200, { channels: listWatchChannels() });
    return;
  }

  if (requestUrl.pathname === "/api/channels" && request.method === "POST") {
    requireControlUser(request);
    const body = await readJson(request);
    const inputs = unique([...parseLines(body.input), ...parseLines(body.channelText), ...asArray(body.inputs)]);
    const channels = inputs.map((input) => saveWatchChannel(input, body.label || ""));
    log("channels.saved", {
      count: channels.length,
      inputs,
    });
    sendJson(response, 201, { channels });
    return;
  }

  if (requestUrl.pathname === "/api/channels" && request.method === "DELETE") {
    requireControlUser(request);
    const input = requestUrl.searchParams.get("input") || "";
    deleteWatchChannel(input);
    log("channels.deleted", { input });
    sendJson(response, 200, { ok: true });
    return;
  }

  if (requestUrl.pathname === "/api/terms" && request.method === "GET") {
    const requiredUser = requireUser(request);
    const setId = requestUrl.searchParams.get("set_id") || ensureDefaultTermSet(requiredUser.id).id;
    const termSet = getTermSet(requiredUser.id, setId) || ensureDefaultTermSet(requiredUser.id);
    sendJson(response, 200, { terms: termSet.terms, termSet });
    return;
  }

  if (requestUrl.pathname === "/api/terms" && request.method === "POST") {
    const requiredUser = requireUser(request);
    const body = await readJson(request);
    const terms = unique([...parseLines(body.term), ...parseLines(body.termText), ...asArray(body.terms)]);
    const setId = body.setId || ensureDefaultTermSet(requiredUser.id).id;
    sendJson(response, 201, { terms: terms.map((term) => saveTermSetTerm(requiredUser.id, setId, term)) });
    return;
  }

  if (requestUrl.pathname === "/api/terms" && request.method === "DELETE") {
    const requiredUser = requireUser(request);
    const setId = requestUrl.searchParams.get("set_id") || ensureDefaultTermSet(requiredUser.id).id;
    deleteTermSetTerm(requiredUser.id, setId, requestUrl.searchParams.get("term") || "");
    sendJson(response, 200, { ok: true });
    return;
  }

  if (requestUrl.pathname === "/api/scan" && request.method === "POST") {
    requireControlUser(request);
    const body = await readJson(request);
    sendJson(response, 202, startScanJob(body, user));
    return;
  }

  if (requestUrl.pathname.startsWith("/api/jobs/") && request.method === "GET") {
    const requiredUser = requireControlUser(request);
    const id = requestUrl.pathname.split("/").pop();
    const job = jobs.get(id);
    if (!job || (job.user_id && job.user_id !== requiredUser?.id)) {
      sendError(response, 404, new Error("Job not found."));
      return;
    }
    sendJson(response, 200, job);
    return;
  }

  if (requestUrl.pathname === "/api/runs" && request.method === "GET") {
    const requiredUser = requireControlUser(request);
    sendJson(response, 200, {
      runs: listRuns(Number(requestUrl.searchParams.get("limit") || 20), { userId: requiredUser?.id || "" }),
    });
    return;
  }

  if (requestUrl.pathname === "/api/matches" && request.method === "GET") {
    const requiredUser = requireControlUser(request);
    const term = requestUrl.searchParams.get("term") || "";
    const matches = listMatches({
      publishedAfter: publishedAfter(requestUrl),
      runId: requestUrl.searchParams.get("run_id") || "",
      term,
      limit: Number(requestUrl.searchParams.get("limit") || 100),
      uniqueComments: requestUrl.searchParams.get("unique") === "true",
      userId: requiredUser?.id || "",
    });
    sendJson(response, 200, {
      matches: term && requiredUser
        ? applySearchResultFeedback(matches, { userId: requiredUser.id, query: term })
        : matches,
    });
    return;
  }

  if (requestUrl.pathname === "/api/search" && request.method === "GET") {
    const requiredUser = requireControlUser(request);
    const query = requestUrl.searchParams.get("q") || "";
    const results = await searchCommentsAsync(query, {
      publishedAfter: publishedAfter(requestUrl),
      regexMode: requestUrl.searchParams.get("regex_mode") === "true",
      limit: Number(requestUrl.searchParams.get("limit") || 100),
      sort: requestUrl.searchParams.get("sort") || "date_desc",
    });
    sendJson(response, 200, {
      results: requiredUser
        ? applySearchResultFeedback(results, { userId: requiredUser.id, query })
        : results,
    });
    return;
  }

  if (requestUrl.pathname === "/api/ignored-phrases" && request.method === "GET") {
    requireControlUser(request);
    sendJson(response, 200, { phrases: getIgnoredPhrases() });
    return;
  }

  if (requestUrl.pathname === "/api/ignored-phrases" && request.method === "PUT") {
    requireControlUser(request);
    const body = await readJson(request);
    sendJson(response, 200, { phrases: saveIgnoredPhrases(body.phrases) });
    return;
  }

  if (requestUrl.pathname === "/api/search-feedback" && request.method === "PUT") {
    const requiredUser = requireUser(request);
    const body = await readJson(request);
    sendJson(response, 200, {
      feedback: setSearchResultFeedback(requiredUser.id, body),
    });
    return;
  }

  if (requestUrl.pathname === "/api/search-feedback" && request.method === "DELETE") {
    const requiredUser = requireUser(request);
    deleteSearchResultFeedback(requiredUser.id, {
      query: requestUrl.searchParams.get("q") || requestUrl.searchParams.get("query") || "",
      matchScope: requestUrl.searchParams.get("match_scope") || requestUrl.searchParams.get("matchScope") || "",
      commentId: requestUrl.searchParams.get("comment_id") || requestUrl.searchParams.get("commentId") || "",
      videoId: requestUrl.searchParams.get("video_id") || requestUrl.searchParams.get("videoId") || "",
      targetId: requestUrl.searchParams.get("target_id") || requestUrl.searchParams.get("targetId") || "",
    });
    sendJson(response, 200, { ok: true });
    return;
  }

  if (requestUrl.pathname.startsWith("/api/")) {
    sendError(response, 404, new Error("Not found."));
    return;
  }

  if (!serveStatic(requestUrl, response)) {
    sendError(response, 404, new Error("Not found."));
  }
}

export function startServer(port = PORT) {
  markInterruptedBackfillOnStartup();
  const server = http.createServer((request, response) => {
    const started = Date.now();
    const requestUrl = new URL(request.url, `http://${request.headers.host || "127.0.0.1"}`);
    response.on("finish", () => {
      if (requestUrl.pathname.startsWith("/api/")) {
        log("http.request", {
          method: request.method,
          path: requestUrl.pathname,
          queryKeys: [...new Set(requestUrl.searchParams.keys())],
          statusCode: response.statusCode,
          durationMs: Date.now() - started,
        });
      }
    });
    route(request, response).catch((error) => routeError(response, error));
  });
  server.listen(port, HOST, () => {
    const address = server.address();
    const listeningPort = typeof address === "object" && address ? address.port : port;
    console.log(`YT Comment Search running at http://${HOST}:${listeningPort}`);
    log("server.start", {
      host: HOST,
      port: listeningPort,
      dataDir: path.relative(ROOT_DIR, path.dirname(LOG_PATH)) || ".",
      logPath: LOG_PATH,
      hasApiKey: Boolean(YOUTUBE_API_KEY),
    });
  });
  if (!schedulerTimer) {
    schedulerTimer = setInterval(checkDailyBackfill, 60_000);
    schedulerTimer.unref();
    checkDailyBackfill();
  }
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer(PORT);
}
