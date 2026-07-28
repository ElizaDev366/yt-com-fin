import test from "node:test";
import assert from "node:assert/strict";

import { YouTubeApi } from "../src/youtube-api.js";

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
