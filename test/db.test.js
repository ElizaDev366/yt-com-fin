import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "yt-comment-search-db-"));
process.env.YT_COMMENT_SEARCH_DATA_DIR = dataDir;

const {
  closeDb,
  deleteStaleCommentsForVideo,
  getDb,
  listVideoCommentCandidatesForChannel,
  saveWatchChannel,
  searchComments,
  upsertChannel,
  upsertComment,
  upsertVideo,
  withDbTransaction,
} = await import(`../src/db.js?test=${Date.now()}`);

const CHANNEL_ID = "UCtest_channel";

function seedVideo(id, publishedAt = "2026-01-01T00:00:00.000Z", viewCount = null) {
  upsertChannel({
    id: CHANNEL_ID,
    input: "@test",
    title: "Test Channel",
    uploadsPlaylistId: "UUtest_channel",
  });
  upsertVideo({
    id,
    channelId: CHANNEL_ID,
    title: `Video ${id}`,
    publishedAt,
    viewCount,
  });
}

test.after(() => {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

test("comment FTS rows stay aligned to comment rowids across updates", () => {
  seedVideo("video-1");

  const firstRowid = upsertComment({
    id: "comment-1",
    videoId: "video-1",
    channelId: CHANNEL_ID,
    author: "A",
    text: "soft spoken first version",
    publishedAt: "2026-01-01T01:00:00.000Z",
  });

  assert.equal(
    getDb().prepare("SELECT rowid FROM comments WHERE id = ?").get("comment-1").rowid,
    firstRowid,
  );
  assert.deepEqual(
    getDb().prepare("SELECT comment_id FROM comment_fts WHERE rowid = ?").all(firstRowid).map((row) => row.comment_id),
    ["comment-1"],
  );
  assert.equal(searchComments("soft spoken").length, 1);

  const secondRowid = upsertComment({
    id: "comment-1",
    videoId: "video-1",
    channelId: CHANNEL_ID,
    author: "A",
    text: "rain sounds updated version",
    publishedAt: "2026-01-01T01:00:00.000Z",
  });

  assert.equal(secondRowid, firstRowid);
  assert.equal(
    getDb().prepare("SELECT count(*) AS count FROM comment_fts WHERE rowid = ?").get(firstRowid).count,
    1,
  );
  assert.equal(searchComments("soft spoken").length, 0);
  assert.equal(searchComments("rain sounds").length, 1);
});

test("stale comment deletion removes matching FTS rows by rowid", () => {
  seedVideo("video-2");
  upsertComment({
    id: "comment-2",
    videoId: "video-2",
    channelId: CHANNEL_ID,
    text: "stale whisper",
  }, { fetchedAt: "2026-01-01T00:00:00.000Z" });

  assert.equal(searchComments("stale whisper").length, 1);
  assert.equal(deleteStaleCommentsForVideo("video-2", "2026-01-02T00:00:00.000Z"), 1);
  assert.equal(getDb().prepare("SELECT count(*) AS count FROM comments WHERE id = ?").get("comment-2").count, 0);
  assert.equal(searchComments("stale whisper").length, 0);
});

test("watch channels cache canonical channel IDs and candidate videos sort unfinished first", () => {
  seedVideo("video-3", "2026-01-03T00:00:00.000Z");
  seedVideo("video-4", "2026-01-04T00:00:00.000Z");
  saveWatchChannel("@test", "Test Channel", CHANNEL_ID);
  getDb().prepare("UPDATE videos SET comment_sync_cursor = ? WHERE id = ?").run(
    JSON.stringify({ pageToken: "next" }),
    "video-4",
  );

  const watchRow = getDb().prepare("SELECT channel_id FROM watch_channels WHERE input = ?").get("@test");
  const candidates = listVideoCommentCandidatesForChannel(CHANNEL_ID);

  assert.equal(watchRow.channel_id, CHANNEL_ID);
  assert.equal(candidates[0].video.id, "video-4");
  assert.ok(candidates.some((item) => item.video.id === "video-3"));
});

test("write transactions roll back batched comment writes", () => {
  seedVideo("video-5");

  assert.throws(() => {
    withDbTransaction(() => {
      upsertComment({
        id: "comment-rolled-back",
        videoId: "video-5",
        channelId: CHANNEL_ID,
        text: "temporary text",
      });
      throw new Error("stop");
    });
  }, /stop/);

  assert.equal(
    getDb().prepare("SELECT count(*) AS count FROM comments WHERE id = ?").get("comment-rolled-back").count,
    0,
  );
  assert.equal(searchComments("temporary text").length, 0);
});

test("search comments can sort by date, likes, and video views", () => {
  seedVideo("sort-video-low-views", "2026-01-01T00:00:00.000Z", 10);
  seedVideo("sort-video-high-views", "2026-01-02T00:00:00.000Z", 5000);
  seedVideo("sort-video-mid-views", "2026-01-03T00:00:00.000Z", 250);

  upsertComment({
    id: "sort-comment-old-liked",
    videoId: "sort-video-low-views",
    channelId: CHANNEL_ID,
    author: "A",
    text: "sortingneedle old liked",
    likeCount: 75,
    publishedAt: "2026-01-01T01:00:00.000Z",
  });
  upsertComment({
    id: "sort-comment-new",
    videoId: "sort-video-mid-views",
    channelId: CHANNEL_ID,
    author: "B",
    text: "sortingneedle newest",
    likeCount: 5,
    publishedAt: "2026-01-03T01:00:00.000Z",
  });
  upsertComment({
    id: "sort-comment-viewed",
    videoId: "sort-video-high-views",
    channelId: CHANNEL_ID,
    author: "C",
    text: "sortingneedle viewed",
    likeCount: 20,
    publishedAt: "2026-01-02T01:00:00.000Z",
  });

  assert.equal(searchComments("sortingneedle", { sort: "date_desc" })[0].comment_id, "sort-comment-new");
  assert.equal(searchComments("sortingneedle", { sort: "date_asc" })[0].comment_id, "sort-comment-old-liked");
  assert.equal(searchComments("sortingneedle", { sort: "likes_desc" })[0].comment_id, "sort-comment-old-liked");
  assert.equal(searchComments("sortingneedle", { sort: "views_desc" })[0].comment_id, "sort-comment-viewed");
});
