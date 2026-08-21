import test from "node:test";
import assert from "node:assert/strict";

import { QuotaBudgetReached, YouTubeApi } from "../src/youtube-api.js";

class FakeYouTubeApi extends YouTubeApi {
  constructor(pages) {
    super("test-api-key");
    this.pages = pages;
    this.calls = [];
  }

  async request(resource, params) {
    this.calls.push({ resource, params });
    return this.pages.shift() || { items: [] };
  }
}

function commentThread(id) {
  return {
    id: `thread-${id}`,
    snippet: {
      topLevelComment: {
        id,
        snippet: {
          videoId: "video-1",
          textOriginal: `comment ${id}`,
        },
      },
    },
  };
}

function response({ status = 200, payload = {}, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers[String(name).toLowerCase()] || null;
      },
    },
    async json() {
      return payload;
    },
  };
}

test("listComments marks an exact final batch complete", async () => {
  const youtube = new FakeYouTubeApi([
    { items: Array.from({ length: 10 }, (_, index) => commentThread(`c-${index}`)) },
  ]);

  const result = await youtube.listComments("video-1", 10, { includeReplies: false });

  assert.equal(result.comments.length, 10);
  assert.equal(result.complete, true);
  assert.equal(result.cursor, null);
  assert.equal(youtube.calls[0].params.maxResults, 10);
});

test("listComments returns and resumes ten-comment batch cursors", async () => {
  const firstPage = new FakeYouTubeApi([
    {
      items: Array.from({ length: 10 }, (_, index) => commentThread(`c-${index}`)),
      nextPageToken: "page-2",
    },
  ]);

  const firstResult = await firstPage.listComments("video-1", 10, { includeReplies: false });

  assert.equal(firstResult.complete, false);
  assert.deepEqual(firstResult.cursor, { pageToken: "page-2", startedAt: "" });

  const secondPage = new FakeYouTubeApi([
    { items: [commentThread("c-10")] },
  ]);

  const secondResult = await secondPage.listComments("video-1", 10, {
    includeReplies: false,
    cursor: firstResult.cursor,
  });

  assert.equal(secondPage.calls[0].params.pageToken, "page-2");
  assert.equal(secondResult.comments.length, 1);
  assert.equal(secondResult.complete, true);
  assert.equal(secondResult.cursor, null);
});

test("request treats a zero quota budget as exhausted", async () => {
  const youtube = new YouTubeApi("test-api-key", { quotaBudgetUnits: 0 });

  await assert.rejects(
    () => youtube.request("channels", { part: "snippet", id: "channel-1" }),
    QuotaBudgetReached,
  );
  assert.equal(youtube.quotaUnits, 0);
});

test("request retries a transient network failure", async () => {
  let requestCount = 0;
  const youtube = new YouTubeApi("test-api-key", {
    maxRequestRetries: 2,
    retryBaseDelayMs: 0,
    fetchImpl: async () => {
      requestCount += 1;
      if (requestCount === 1) throw new TypeError("fetch failed");
      return response({ payload: { items: [{ id: "channel-1" }] } });
    },
  });

  const payload = await youtube.request("channels", { part: "snippet", id: "channel-1" });

  assert.equal(payload.items[0].id, "channel-1");
  assert.equal(requestCount, 2);
  assert.equal(youtube.quotaUnits, 2);
});

test("request retries stay inside the configured quota budget", async () => {
  let requestCount = 0;
  const youtube = new YouTubeApi("test-api-key", {
    quotaBudgetUnits: 1,
    maxRequestRetries: 2,
    retryBaseDelayMs: 0,
    fetchImpl: async () => {
      requestCount += 1;
      throw new TypeError("fetch failed");
    },
  });

  await assert.rejects(
    () => youtube.request("channels", { part: "snippet", id: "channel-1" }),
    QuotaBudgetReached,
  );
  assert.equal(requestCount, 1);
  assert.equal(youtube.quotaUnits, 1);
});

test("request retries retryable YouTube server errors", async () => {
  let requestCount = 0;
  const youtube = new YouTubeApi("test-api-key", {
    maxRequestRetries: 1,
    retryBaseDelayMs: 0,
    fetchImpl: async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return response({
          status: 503,
          payload: { error: { message: "Backend unavailable", errors: [{ reason: "backendError" }] } },
        });
      }
      return response({ payload: { items: [] } });
    },
  });

  await youtube.request("commentThreads", { part: "snippet", videoId: "video-1" });

  assert.equal(requestCount, 2);
  assert.equal(youtube.quotaUnits, 2);
});

test("request does not retry a permanent YouTube error", async () => {
  let requestCount = 0;
  const youtube = new YouTubeApi("test-api-key", {
    maxRequestRetries: 3,
    retryBaseDelayMs: 0,
    fetchImpl: async () => {
      requestCount += 1;
      return response({
        status: 403,
        payload: { error: { message: "Comments disabled", errors: [{ reason: "commentsDisabled" }] } },
      });
    },
  });

  await assert.rejects(
    () => youtube.request("commentThreads", { part: "snippet", videoId: "video-1" }),
    /Comments disabled/,
  );
  assert.equal(requestCount, 1);
  assert.equal(youtube.quotaUnits, 1);
});

test("listComments returns a durable unavailable reason", async () => {
  const youtube = new YouTubeApi("test-api-key", {
    maxRequestRetries: 0,
    fetchImpl: async () => response({
      status: 403,
      payload: { error: { message: "Comments disabled", errors: [{ reason: "commentsDisabled" }] } },
    }),
  });

  const result = await youtube.listComments("video-1", 10, { includeReplies: false });

  assert.equal(result.unavailable, true);
  assert.equal(result.unavailableReason, "commentsDisabled");
  assert.equal(result.cursor, null);
});

test("listUploadPage returns videos and a resumable cursor", async () => {
  const youtube = new FakeYouTubeApi([
    {
      items: [
        {
          contentDetails: {
            videoId: "video-1",
            videoPublishedAt: "2026-01-01T00:00:00.000Z",
          },
          snippet: {
            title: "First upload",
          },
        },
      ],
      nextPageToken: "next-page",
    },
  ]);

  const result = await youtube.listUploadPage({
    id: "UCtest",
    title: "Test channel",
    uploadsPlaylistId: "UUtest",
  }, { maxResults: 25 });

  assert.equal(result.complete, false);
  assert.deepEqual(result.cursor, { pageToken: "next-page" });
  assert.equal(result.videos[0].id, "video-1");
  assert.equal(result.videos[0].channelId, "UCtest");
  assert.equal(youtube.calls[0].params.maxResults, 25);
});

test("listVideoStats returns view counts keyed by video id", async () => {
  const youtube = new FakeYouTubeApi([
    {
      items: [
        { id: "video-1", statistics: { viewCount: "1234" } },
        { id: "video-2", statistics: { viewCount: "0" } },
      ],
    },
  ]);

  const stats = await youtube.listVideoStats(["video-1", "video-2", "video-1"]);

  assert.equal(stats.get("video-1").viewCount, 1234);
  assert.equal(stats.get("video-2").viewCount, 0);
  assert.equal(youtube.calls.length, 1);
  assert.equal(youtube.calls[0].resource, "videos");
  assert.equal(youtube.calls[0].params.part, "statistics");
  assert.equal(youtube.calls[0].params.id, "video-1,video-2");
});
