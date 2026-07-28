import {
  deleteStaleCommentsForVideo,
  getVideoCommentState,
  insertMatch,
  insertVideoMatch,
  listWatchChannels,
  listWatchTerms,
  markVideoCommentScan,
  saveWatchChannel,
  saveWatchTerm,
  startRun,
  updateRun,
  updateVideoCommentCursor,
  upsertChannel,
  upsertComment,
  upsertVideo,
} from "./db.js";
import { planBackfillCommentQueue } from "./backfill-plan.js";
import { YOUTUBE_API_KEY } from "./config.js";
import { log } from "./logger.js";
import { compileMatchers, findTermMatches, normalizeTerms } from "./query.js";
import { unique, nowIso } from "./utils.js";
import { QuotaBudgetReached, YouTubeApi, YouTubeApiError } from "./youtube-api.js";

const BACKFILL_COMMENT_BATCH_SIZE = 10;

function scanLimit(value, fallback) {
  if (value === Infinity) return Infinity;
  const number = Number(value);
  if (number === 0) return Infinity;
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.max(1, Math.floor(number));
}

function runLimitValue(value) {
  return Number.isFinite(value) ? value : 0;
}

function isYouTubeQuotaExceeded(error) {
  return error instanceof YouTubeApiError && String(error.reason || "").toLowerCase() === "quotaexceeded";
}

function logicalMatches(text, matchers, matchMode) {
  if (!matchers.length) return [];
  const matchedTerms = findTermMatches(text, matchers);
  if (matchMode === "all" && matchedTerms.length !== matchers.length) return [];
  return matchedTerms;
}

function progress(onProgress, payload) {
  log("scan.progress", {
    phase: payload.phase,
    message: payload.message,
    totals: payload.totals,
    channel: payload.channel?.title || payload.channel?.id || "",
    video: payload.video?.title || payload.video?.id || "",
  });
  onProgress({
    at: nowIso(),
    ...payload,
  });
}

function updateRunTotals(runId, totals) {
  updateRun(runId, {
    videosScanned: totals.videosScanned,
    commentsScanned: totals.commentsScanned,
    matchesFound: totals.matchesFound,
    quotaUnits: totals.quotaUnits,
    message: `Scanned ${totals.videosScanned} videos and ${totals.commentsScanned} comments.`,
  });
}

function parseCommentCursor(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return { pageToken: String(value) };
  }
}

function commentCursorForState(state, startedAt) {
  const cursor = parseCommentCursor(state?.comment_sync_cursor);
  return {
    ...(cursor || {}),
    startedAt: cursor?.startedAt || startedAt,
  };
}

function saveCommentsForVideo({ comments, channel, video, matchers, matchMode, runId, totals }) {
  for (const comment of comments) {
    upsertComment({
      ...comment,
      channelId: channel.id,
      videoId: video.id,
    });

    const matchedTerms = logicalMatches(comment.text, matchers, matchMode);
    for (const term of matchedTerms) {
      insertMatch(runId, comment.id, term, comment.text);
    }
    totals.matchesFound += matchedTerms.length;
  }

  totals.commentsScanned += comments.length;
}

async function syncVideoComments({
  youtube,
  runId,
  channel,
  video,
  cappedComments,
  matchers,
  matchMode,
  totals,
  onProgress,
  persistCursor = false,
  state = null,
  includeReplies = true,
}) {
  log("scan.video.comments.start", {
    runId,
    channel: channel.title || channel.id,
    videoId: video.id,
    videoTitle: video.title,
    cappedComments: Number.isFinite(cappedComments) ? cappedComments : 0,
    persistCursor,
    includeReplies,
    existingCursor: Boolean(state?.comment_sync_cursor),
  });
  progress(onProgress, {
    phase: "comments",
    message: `Fetching comments: ${video.title}`,
    channel,
    video,
    totals: { ...totals, quotaUnits: youtube.quotaUnits },
  });

  const existingCursor = parseCommentCursor(state?.comment_sync_cursor);
  const videoSyncStartedAt = existingCursor?.startedAt || nowIso();
  const cursor = persistCursor ? commentCursorForState(state, videoSyncStartedAt) : null;

  const result = await youtube.listComments(video.id, cappedComments, {
    cursor,
    includeReplies,
    onPage: persistCursor
      ? async (page) => {
        saveCommentsForVideo({
          comments: page.comments,
          channel,
          video,
          matchers,
          matchMode,
          runId,
          totals,
        });
        updateVideoCommentCursor(
          video.id,
          page.cursor ? { ...page.cursor, startedAt: videoSyncStartedAt } : null,
        );
        totals.quotaUnits = youtube.quotaUnits;
        updateRunTotals(runId, totals);
      }
      : null,
  });

  if (!persistCursor) {
    saveCommentsForVideo({
      comments: result.comments,
      channel,
      video,
      matchers,
      matchMode,
      runId,
      totals,
    });
  }

  if (result.complete) {
    markVideoCommentScan(video.id, nowIso());
  } else if (persistCursor && result.cursor) {
    updateVideoCommentCursor(video.id, { ...result.cursor, startedAt: videoSyncStartedAt });
  }

  totals.videosScanned += 1;
  totals.quotaUnits = youtube.quotaUnits;

  if (result.complete && includeReplies) {
    deleteStaleCommentsForVideo(video.id, videoSyncStartedAt);
  }

  updateRunTotals(runId, totals);
  log("scan.video.comments.done", {
    runId,
    channel: channel.title || channel.id,
    videoId: video.id,
    videoTitle: video.title,
    commentsInResult: result.comments.length,
    complete: result.complete,
    hasCursor: Boolean(result.cursor),
    totals,
  });
}

export async function scanChannels({
  channelInputs,
  terms,
  useSavedTerms = true,
  maxVideosPerChannel = 25,
  maxCommentsPerVideo = 100,
  quotaBudgetUnits = Infinity,
  requestDelayMs = 0,
  coverageFirstBackfill = false,
  regexMode = false,
  matchMode = "any",
  userId = null,
  termSetId = null,
  source = "api",
  onProgress = () => {},
} = {}) {
  if (source !== "api") {
    throw new Error("Only the official YouTube API source is implemented in this version.");
  }

  const channelsToScan = unique(
    channelInputs?.length
      ? channelInputs
      : listWatchChannels({ enabledOnly: true }).map((channel) => channel.input),
  );
  const termsToMatch = normalizeTerms(
    terms?.length
      ? terms
      : useSavedTerms
        ? listWatchTerms({ enabledOnly: true }).map((term) => term.term)
        : [],
  );

  if (!channelsToScan.length) throw new Error("Add at least one channel to scan.");

  const cappedVideos = scanLimit(maxVideosPerChannel, 25);
  const cappedComments = scanLimit(maxCommentsPerVideo, 100);
  const normalizedMatchMode = matchMode === "all" ? "all" : "any";
  const matchers = compileMatchers(termsToMatch, { regexMode });
  const youtube = new YouTubeApi(YOUTUBE_API_KEY, { quotaBudgetUnits, requestDelayMs });
  const shouldCoverageFirst = Boolean(coverageFirstBackfill) && !termsToMatch.length;

  for (const channelInput of channelsToScan) saveWatchChannel(channelInput);
  for (const term of termsToMatch) saveWatchTerm(term);

  const runId = startRun({
    source,
    regexMode,
    terms: termsToMatch,
    channelInputs: channelsToScan,
    maxVideosPerChannel: runLimitValue(cappedVideos),
    maxCommentsPerVideo: runLimitValue(cappedComments),
    userId,
    termSetId,
    matchMode: normalizedMatchMode,
  });

  const totals = {
    runId,
    status: "running",
    channelsScanned: 0,
    channelsSkipped: 0,
    videosScanned: 0,
    commentsScanned: 0,
    matchesFound: 0,
    quotaUnits: 0,
    message: "",
  };
  log("scan.run.start", {
    runId,
    channelCount: channelsToScan.length,
    channelSample: channelsToScan.slice(0, 10),
    termCount: termsToMatch.length,
    termSample: termsToMatch.slice(0, 10),
    maxVideosPerChannel: runLimitValue(cappedVideos),
    maxCommentsPerVideo: runLimitValue(cappedComments),
    quotaBudgetUnits: Number.isFinite(quotaBudgetUnits) ? quotaBudgetUnits : 0,
    requestDelayMs,
    coverageFirstBackfill: shouldCoverageFirst,
    regexMode,
    matchMode: normalizedMatchMode,
  });
  const backfillCommentBatchLimit = Math.min(cappedComments, BACKFILL_COMMENT_BATCH_SIZE);
  const backfillCandidates = [];

  try {
    for (const input of channelsToScan) {
      try {
        log("scan.channel.start", {
          runId,
          input,
          channelNumber: totals.channelsScanned + 1,
          channelCount: channelsToScan.length,
        });
        progress(onProgress, {
          phase: "resolve-channel",
          message: `Resolving ${input}`,
          totals,
        });

        const channel = await youtube.resolveChannel(input);
        upsertChannel(channel);
        saveWatchChannel(input, channel.title);
        log("scan.channel.resolved", {
          runId,
          input,
          channelId: channel.id,
          channelTitle: channel.title,
          uploadsPlaylistId: channel.uploadsPlaylistId,
          quotaUnits: youtube.quotaUnits,
        });

        progress(onProgress, {
          phase: "list-videos",
          message: `Fetching recent uploads for ${channel.title}`,
          channel,
          totals: { ...totals, quotaUnits: youtube.quotaUnits },
        });

        const videos = await youtube.listUploads(channel, cappedVideos, ({ count }) => {
          progress(onProgress, {
            phase: "list-videos",
            message: `Found ${count} upload${count === 1 ? "" : "s"} for ${channel.title}`,
            channel,
            totals: { ...totals, quotaUnits: youtube.quotaUnits },
          });
        });

        totals.quotaUnits = youtube.quotaUnits;
        log("scan.channel.videos", {
          runId,
          channelId: channel.id,
          channelTitle: channel.title,
          videosFound: videos.length,
          quotaUnits: youtube.quotaUnits,
        });

        for (const video of videos) {
          const videoWithChannel = {
            ...video,
            channelId: channel.id,
          };
          const state = getVideoCommentState(video.id);
          upsertVideo(videoWithChannel);

          if (shouldCoverageFirst) {
            backfillCandidates.push({
              channel,
              video: videoWithChannel,
              state,
            });
            continue;
          }

          const matchedTitleTerms = logicalMatches(video.title, matchers, normalizedMatchMode);
          for (const term of matchedTitleTerms) {
            insertVideoMatch(runId, video.id, term, video.title);
          }
          totals.matchesFound += matchedTitleTerms.length;

          await syncVideoComments({
            youtube,
            runId,
            channel,
            video: videoWithChannel,
            cappedComments,
            matchers,
            matchMode: normalizedMatchMode,
            totals,
            onProgress,
          });
        }

        totals.channelsScanned += 1;
        log("scan.channel.done", {
          runId,
          channelId: channel.id,
          channelTitle: channel.title,
          channelsScanned: totals.channelsScanned,
          totals,
        });
      } catch (error) {
        if (error instanceof QuotaBudgetReached || isYouTubeQuotaExceeded(error)) throw error;
        totals.channelsScanned += 1;
        totals.channelsSkipped += 1;
        totals.quotaUnits = youtube.quotaUnits;
        totals.message = `Skipped ${input}: ${error.message}`;
        updateRun(runId, {
          videosScanned: totals.videosScanned,
          commentsScanned: totals.commentsScanned,
          matchesFound: totals.matchesFound,
          quotaUnits: totals.quotaUnits,
          message: totals.message,
        });
        log("scan.channel.skipped", {
          runId,
          input,
          message: error.message,
          channelsScanned: totals.channelsScanned,
          channelsSkipped: totals.channelsSkipped,
          quotaUnits: totals.quotaUnits,
          error,
        });
        progress(onProgress, {
          phase: "skip-channel",
          message: totals.message,
          totals,
        });
      }
    }

    if (shouldCoverageFirst) {
      const plan = planBackfillCommentQueue(backfillCandidates);
      const skippedMessage = plan.skippedPreviouslyScanned
        ? `; ${plan.skippedPreviouslyScanned} already-scanned video${plan.skippedPreviouslyScanned === 1 ? "" : "s"} deferred`
        : "";
      progress(onProgress, {
        phase: plan.phase,
        message: `Backfill queued ${plan.items.length} video${plan.items.length === 1 ? "" : "s"} for ${backfillCommentBatchLimit}-comment batches${skippedMessage}.`,
        totals: { ...totals, quotaUnits: youtube.quotaUnits },
      });

      for (const item of plan.items) {
        await syncVideoComments({
          youtube,
          runId,
          channel: item.channel,
          video: item.video,
          cappedComments: backfillCommentBatchLimit,
          matchers,
          matchMode: normalizedMatchMode,
          totals,
          onProgress,
          persistCursor: true,
          state: item.state,
          includeReplies: false,
        });
      }
    }

    totals.status = "complete";
    const skippedMessage = totals.channelsSkipped
      ? ` Skipped ${totals.channelsSkipped} channel${totals.channelsSkipped === 1 ? "" : "s"}.`
      : "";
    const completeMessage = (termsToMatch.length
      ? `Complete: ${totals.matchesFound} match${totals.matchesFound === 1 ? "" : "es"} found.`
      : `Complete: cached ${totals.commentsScanned} comment${totals.commentsScanned === 1 ? "" : "s"}.`) + skippedMessage;
    totals.message = completeMessage;
    log("scan.run.complete", {
      runId,
      message: completeMessage,
      totals,
    });
    updateRun(runId, {
      status: "complete",
      completedAt: nowIso(),
      videosScanned: totals.videosScanned,
      commentsScanned: totals.commentsScanned,
      matchesFound: totals.matchesFound,
      quotaUnits: totals.quotaUnits,
      message: completeMessage,
    });
    progress(onProgress, {
      phase: "complete",
      message: completeMessage,
      totals,
    });
    return totals;
  } catch (error) {
    if (error instanceof QuotaBudgetReached || isYouTubeQuotaExceeded(error)) {
      totals.status = "quota-paused";
      totals.quotaUnits = youtube.quotaUnits;
      totals.message = error instanceof QuotaBudgetReached
        ? `Paused at the configured quota budget (${youtube.quotaUnits}/${error.quotaBudgetUnits} units).`
        : `Paused because YouTube reported the project quota is exhausted (${youtube.quotaUnits} local units in this run).`;
      log("scan.run.quota-paused", {
        runId,
        message: totals.message,
        totals,
      });
      updateRun(runId, {
        status: "quota-paused",
        completedAt: nowIso(),
        videosScanned: totals.videosScanned,
        commentsScanned: totals.commentsScanned,
        matchesFound: totals.matchesFound,
        quotaUnits: youtube.quotaUnits,
        message: totals.message,
      });
      progress(onProgress, {
        phase: "quota-paused",
        message: totals.message,
        totals,
      });
      return totals;
    }

    totals.status = "failed";
    log("scan.run.failed", {
      runId,
      message: error.message,
      totals: { ...totals, quotaUnits: youtube.quotaUnits },
      error,
    });
    updateRun(runId, {
      status: "failed",
      completedAt: nowIso(),
      videosScanned: totals.videosScanned,
      commentsScanned: totals.commentsScanned,
      matchesFound: totals.matchesFound,
      quotaUnits: youtube.quotaUnits,
      message: error.message,
    });
    progress(onProgress, {
      phase: "failed",
      message: error.message,
      totals: { ...totals, quotaUnits: youtube.quotaUnits },
    });
    throw error;
  }
}
