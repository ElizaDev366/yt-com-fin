import { log } from "./logger.js";
import { commentUrl } from "./utils.js";

const API_ROOT = "https://www.googleapis.com/youtube/v3";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REQUEST_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const RETRYABLE_REASONS = new Set([
  "backenderror",
  "internalerror",
  "ratelimitexceeded",
  "userratelimitexceeded",
]);

export class YouTubeApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.name = "YouTubeApiError";
    this.status = status;
    this.payload = payload;
    this.reason =
      payload?.error?.errors?.[0]?.reason ||
      payload?.error?.status ||
      payload?.error?.message ||
      "";
  }
}

export class QuotaBudgetReached extends Error {
  constructor(message, quotaUnits, quotaBudgetUnits) {
    super(message);
    this.name = "QuotaBudgetReached";
    this.quotaUnits = quotaUnits;
    this.quotaBudgetUnits = quotaBudgetUnits;
  }
}

export function parseChannelInput(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("Channel input is required.");
  if (/^UC[A-Za-z0-9_-]{20,}$/.test(raw)) return { kind: "id", value: raw, raw };
  if (raw.startsWith("@")) return { kind: "handle", value: raw.slice(1), raw };

  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/^www\./, "");
    if (!["youtube.com", "m.youtube.com"].includes(host)) {
      throw new Error("Only youtube.com channel URLs are supported.");
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "channel" && parts[1]) return { kind: "id", value: parts[1], raw };
    if (parts[0]?.startsWith("@")) return { kind: "handle", value: parts[0].slice(1), raw };
    if (parts[0] === "user" && parts[1]) return { kind: "username", value: parts[1], raw };
    if (parts[0] === "c" && parts[1]) {
      throw new Error("Older /c/... URLs need to be converted to a handle or channel ID.");
    }
  } catch (error) {
    if (error instanceof TypeError) {
      return { kind: "handle", value: raw.replace(/^@/, ""), raw };
    }
    throw error;
  }

  return { kind: "handle", value: raw.replace(/^@/, ""), raw };
}

function bestThumbnail(thumbnails = {}) {
  return (
    thumbnails.high?.url ||
    thumbnails.medium?.url ||
    thumbnails.default?.url ||
    ""
  );
}

function channelFromItem(item, input) {
  const snippet = item.snippet || {};
  const contentDetails = item.contentDetails || {};
  return {
    id: item.id,
    input,
    title: snippet.title || item.id,
    handle: snippet.customUrl || "",
    uploadsPlaylistId: contentDetails.relatedPlaylists?.uploads || "",
    thumbnailUrl: bestThumbnail(snippet.thumbnails),
    source: "api",
  };
}

function apiLimit(value, fallback) {
  if (value === Infinity) return Infinity;
  const number = Number(value);
  if (number === 0) return Infinity;
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.max(1, Math.floor(number));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(response) {
  const value = response?.headers?.get?.("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 0;
}

function retryableApiError(error) {
  return RETRYABLE_STATUS_CODES.has(error.status) || RETRYABLE_REASONS.has(String(error.reason || "").toLowerCase());
}

function commentFromSnippet(commentId, snippet, videoId, parentId = null) {
  if (!commentId || (!snippet.textOriginal && !snippet.textDisplay)) return null;
  return {
    id: commentId,
    videoId: snippet.videoId || videoId,
    author: snippet.authorDisplayName || "",
    authorChannelUrl: snippet.authorChannelUrl || "",
    text: snippet.textOriginal || snippet.textDisplay || "",
    likeCount: snippet.likeCount || 0,
    publishedAt: snippet.publishedAt || "",
    updatedAt: snippet.updatedAt || "",
    parentId,
    source: "api",
  };
}

function uploadVideoFromItem(item, channelId) {
  const videoId = item.contentDetails?.videoId;
  if (!videoId) return null;
  return {
    id: videoId,
    channelId,
    title: item.snippet?.title || videoId,
    publishedAt: item.contentDetails?.videoPublishedAt || item.snippet?.publishedAt || "",
    url: commentUrl(videoId),
  };
}

function videoStatsFromItem(item) {
  if (!item?.id) return null;
  const viewCount = Number(item.statistics?.viewCount);
  return {
    id: item.id,
    viewCount: Number.isFinite(viewCount) ? viewCount : null,
  };
}

function requestParamsForLog(params = {}) {
  return Object.fromEntries(
    Object.entries(params)
      .filter(([key, value]) => value !== undefined && value !== null && value !== "")
      .map(([key, value]) => [
        key,
        key === "pageToken" ? `[present:${String(value).length}]` : value,
      ]),
  );
}

export class YouTubeApi {
  constructor(apiKey, {
    quotaBudgetUnits = Infinity,
    requestDelayMs = 0,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    maxRequestRetries = DEFAULT_MAX_REQUEST_RETRIES,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    fetchImpl = globalThis.fetch,
  } = {}) {
    if (!apiKey) {
      throw new Error("Set YOUTUBE_API_KEY in .env before scanning.");
    }
    if (typeof fetchImpl !== "function") {
      throw new Error("A fetch implementation is required for YouTube requests.");
    }
    this.apiKey = apiKey;
    this.quotaUnits = 0;
    const quotaBudgetNumber = Number(quotaBudgetUnits);
    this.quotaBudgetUnits = Number.isFinite(quotaBudgetNumber)
      ? Math.max(0, quotaBudgetNumber)
      : Infinity;
    this.requestDelayMs = Math.max(0, Number(requestDelayMs) || 0);
    this.requestTimeoutMs = Math.max(1, Number(requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxRequestRetries = Math.max(0, Math.min(10, Math.floor(Number(maxRequestRetries) || 0)));
    this.retryBaseDelayMs = Math.max(0, Number(retryBaseDelayMs) || 0);
    this.fetchImpl = fetchImpl;
  }

  async request(resource, params, quotaUnits = 1) {
    const url = new URL(`${API_ROOT}/${resource}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
    url.searchParams.set("key", this.apiKey);

    const maxAttempts = this.maxRequestRetries + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.quotaUnits + quotaUnits > this.quotaBudgetUnits) {
        log("youtube.quota.paused-before-request", {
          resource,
          quotaUnits: this.quotaUnits,
          requestCost: quotaUnits,
          quotaBudgetUnits: this.quotaBudgetUnits,
          attempt,
          maxAttempts,
        });
        throw new QuotaBudgetReached(
          `Quota budget reached before ${resource}.`,
          this.quotaUnits,
          this.quotaBudgetUnits,
        );
      }
      if (this.requestDelayMs > 0 && this.quotaUnits > 0) {
        await delay(this.requestDelayMs);
      }

      const started = Date.now();
      const nextQuotaUnits = this.quotaUnits + quotaUnits;
      log("youtube.request.start", {
        resource,
        requestCost: quotaUnits,
        nextQuotaUnits,
        quotaBudgetUnits: this.quotaBudgetUnits,
        attempt,
        maxAttempts,
        params: requestParamsForLog(params),
      });
      this.quotaUnits += quotaUnits;

      let response;
      let payload;
      try {
        response = await this.fetchImpl(url, {
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
        payload = await response.json();
      } catch (error) {
        const willRetry = attempt < maxAttempts;
        log("youtube.request.network-error", {
          resource,
          durationMs: Date.now() - started,
          quotaUnits: this.quotaUnits,
          attempt,
          maxAttempts,
          willRetry,
          message: error.message,
          error,
        });
        if (!willRetry) throw error;
        const retryDelayMs = this.retryBaseDelayMs * (2 ** (attempt - 1));
        log("youtube.request.retry", {
          resource,
          attempt,
          nextAttempt: attempt + 1,
          delayMs: retryDelayMs,
          reason: error.message,
        });
        if (retryDelayMs > 0) await delay(retryDelayMs);
        continue;
      }

      if (!response.ok) {
        const message = payload?.error?.message || `YouTube API returned ${response.status}`;
        const apiError = new YouTubeApiError(message, response.status, payload);
        const willRetry = attempt < maxAttempts && retryableApiError(apiError);
        log("youtube.request.error", {
          resource,
          status: response.status,
          durationMs: Date.now() - started,
          quotaUnits: this.quotaUnits,
          reason: apiError.reason,
          attempt,
          maxAttempts,
          willRetry,
          message,
        });
        if (!willRetry) throw apiError;
        const retryDelayMs = Math.max(
          retryAfterMs(response),
          this.retryBaseDelayMs * (2 ** (attempt - 1)),
        );
        log("youtube.request.retry", {
          resource,
          attempt,
          nextAttempt: attempt + 1,
          delayMs: retryDelayMs,
          reason: apiError.reason || message,
        });
        if (retryDelayMs > 0) await delay(retryDelayMs);
        continue;
      }

      log("youtube.request.ok", {
        resource,
        status: response.status,
        durationMs: Date.now() - started,
        quotaUnits: this.quotaUnits,
        attempt,
        maxAttempts,
        itemCount: Array.isArray(payload.items) ? payload.items.length : undefined,
        hasNextPageToken: Boolean(payload.nextPageToken),
      });
      return payload;
    }

    throw new Error(`YouTube request failed after ${maxAttempts} attempts.`);
  }

  async resolveChannel(input) {
    const parsed = parseChannelInput(input);
    const attempts = [];
    if (parsed.kind === "id") attempts.push({ id: parsed.value });
    if (parsed.kind === "username") attempts.push({ forUsername: parsed.value });
    if (parsed.kind === "handle") {
      attempts.push({ forHandle: parsed.value.replace(/^@/, "") });
      attempts.push({ forHandle: parsed.value.startsWith("@") ? parsed.value : `@${parsed.value}` });
    }

    let lastError;
    for (const selector of attempts) {
      try {
        const payload = await this.request("channels", {
          part: "snippet,contentDetails",
          ...selector,
          maxResults: 1,
        });
        if (payload.items?.length) return channelFromItem(payload.items[0], input);
      } catch (error) {
        lastError = error;
      }
    }

    if (lastError) throw lastError;
    throw new Error(`Could not resolve channel: ${input}`);
  }

  async listUploads(channel, maxVideos = 50, onPage = () => {}) {
    const videos = [];
    const limit = apiLimit(maxVideos, 50);
    let pageToken = "";
    while (videos.length < limit) {
      const page = await this.listUploadPage(channel, {
        pageToken,
        maxResults: Math.min(50, limit - videos.length),
      });
      videos.push(...page.videos);
      onPage({ count: videos.length, channel });
      pageToken = page.cursor?.pageToken || "";
      if (!pageToken) break;
    }
    return Number.isFinite(limit) ? videos.slice(0, limit) : videos;
  }

  async listUploadPage(channel, { pageToken = "", maxResults = 50 } = {}) {
    const playlistId =
      channel.uploadsPlaylistId ||
      (channel.id?.startsWith("UC") ? `UU${channel.id.slice(2)}` : "");
    if (!playlistId) throw new Error(`No uploads playlist found for ${channel.title || channel.id}.`);

    const payload = await this.request("playlistItems", {
      part: "snippet,contentDetails",
      playlistId,
      maxResults: Math.max(1, Math.min(Number(maxResults) || 50, 50)),
      pageToken,
    });
    const videos = (payload.items || [])
      .map((item) => uploadVideoFromItem(item, channel.id))
      .filter(Boolean);
    const nextPageToken = payload.nextPageToken || "";
    return {
      videos,
      cursor: nextPageToken ? { pageToken: nextPageToken } : null,
      complete: !nextPageToken,
    };
  }

  async listVideoStats(videoIds = []) {
    const cleanIds = [...new Set(videoIds.map((id) => String(id || "").trim()).filter(Boolean))];
    const stats = new Map();

    for (let index = 0; index < cleanIds.length; index += 50) {
      const ids = cleanIds.slice(index, index + 50);
      if (!ids.length) continue;
      const payload = await this.request("videos", {
        part: "statistics",
        id: ids.join(","),
        maxResults: 50,
      });
      for (const item of payload.items || []) {
        const stat = videoStatsFromItem(item);
        if (stat) stats.set(stat.id, stat);
      }
    }

    return stats;
  }

  async listCommentReplies(parentId, maxReplies = Infinity, videoId = "") {
    const comments = [];
    const limit = apiLimit(maxReplies, Infinity);
    let pageToken = "";
    let complete = true;

    while (comments.length < limit) {
      let payload;
      try {
        payload = await this.request("comments", {
          part: "snippet",
          parentId,
          maxResults: Math.min(100, limit - comments.length),
          textFormat: "plainText",
          pageToken,
        });
      } catch (error) {
        if (
          error instanceof YouTubeApiError &&
          ["commentNotFound", "forbidden", "processingFailure"].includes(error.reason)
        ) {
          return { comments, complete: false };
        }
        throw error;
      }

      for (const item of payload.items || []) {
        const snippet = item.snippet || {};
        const comment = commentFromSnippet(item.id, snippet, videoId, parentId);
        if (comment) comments.push(comment);
      }

      pageToken = payload.nextPageToken || "";
      if (!pageToken) break;
    }

    if (Number.isFinite(limit) && comments.length >= limit && pageToken) complete = false;
    return { comments: Number.isFinite(limit) ? comments.slice(0, limit) : comments, complete };
  }

  async listComments(videoId, maxComments = 100, { includeReplies = true, cursor = null, onPage = null } = {}) {
    const comments = [];
    const limit = apiLimit(maxComments, 100);
    let pageToken = cursor?.pageToken || "";
    let complete = true;
    let incompleteCursor = null;

    while (comments.length < limit) {
      const pageComments = [];
      let stoppedBeforePageEnd = false;
      let payload;
      try {
        payload = await this.request("commentThreads", {
          part: "snippet",
          videoId,
          maxResults: Math.min(100, limit - comments.length),
          order: "time",
          textFormat: "plainText",
          pageToken,
        });
      } catch (error) {
        if (
          error instanceof YouTubeApiError &&
          ["commentsDisabled", "videoNotFound", "forbidden", "processingFailure"].includes(error.reason)
        ) {
          return {
            comments,
            complete: false,
            cursor: null,
            unavailable: true,
            unavailableReason: error.reason || "unavailable",
          };
        }
        throw error;
      }

      const items = payload.items || [];
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        const topComment = item.snippet?.topLevelComment;
        const snippet = topComment?.snippet || {};
        const comment = commentFromSnippet(topComment?.id, snippet, videoId);
        if (comment) {
          comments.push(comment);
          pageComments.push(comment);
        }

        if (comment && includeReplies && item.snippet?.totalReplyCount > 0 && comments.length < limit) {
          const remaining = limit - comments.length;
          const replies = await this.listCommentReplies(topComment.id, remaining, videoId);
          comments.push(...replies.comments);
          pageComments.push(...replies.comments);
          complete = complete && replies.complete;
        }

        if (Number.isFinite(limit) && comments.length >= limit) {
          stoppedBeforePageEnd = index < items.length - 1;
          break;
        }
      }

      pageToken = payload.nextPageToken || "";
      if (stoppedBeforePageEnd) complete = false;
      incompleteCursor = !stoppedBeforePageEnd && pageToken ? { pageToken, startedAt: cursor?.startedAt || "" } : null;
      if (onPage && pageComments.length) {
        await onPage({
          comments: pageComments,
          cursor: incompleteCursor,
          complete: complete && !incompleteCursor,
        });
      }
      if (!incompleteCursor) break;
    }

    return {
      comments: Number.isFinite(limit) ? comments.slice(0, limit) : comments,
      complete: complete && !incompleteCursor,
      cursor: incompleteCursor,
    };
  }

  async listTopLevelComments(videoId, maxComments = 100) {
    const result = await this.listComments(videoId, maxComments, { includeReplies: false });
    return result.comments;
  }
}
