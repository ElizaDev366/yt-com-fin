import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "yt-comment-search-db-"));
process.env.YT_COMMENT_SEARCH_DATA_DIR = dataDir;

const {
  closeDb,
  authenticateUser,
  createTermSet,
  createUser,
  deleteStaleCommentsForVideo,
  getBackfillSettings,
  getDb,
  insertMatch,
  listMatches,
  listRuns,
  listWatchChannels,
  listVideoCommentCandidatesForChannel,
  markVideoCommentUnavailable,
  saveWatchChannel,
  searchComments,
  searchCommentsAsync,
  searchMatchSet,
  searchMatchSetAsync,
  startRun,
  updateBackfillSettings,
  updateRun,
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

test("watch channels expose readable sync inputs and merge resolved duplicates", () => {
  const readableChannelId = "UCreadable_channel";
  upsertChannel({
    id: readableChannelId,
    input: "https://www.youtube.com/channel/UCreadable_channel",
    title: "Readable ASMR",
    handle: "@readableasmr",
    uploadsPlaylistId: "UUreadable_channel",
  });

  saveWatchChannel("https://www.youtube.com/channel/UCreadable_channel", "Readable ASMR", readableChannelId);
  const saved = listWatchChannels().find((channel) => channel.channel_id === readableChannelId);

  assert.equal(saved.channel_title, "Readable ASMR");
  assert.equal(saved.channel_handle, "@readableasmr");
  assert.equal(saved.sync_input, "https://www.youtube.com/@readableasmr");

  saveWatchChannel("https://www.youtube.com/@readableasmr", "Readable ASMR", readableChannelId);
  const rows = listWatchChannels().filter((channel) => channel.channel_id === readableChannelId);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].input, "https://www.youtube.com/@readableasmr");
  assert.equal(rows[0].sync_input, "https://www.youtube.com/@readableasmr");
});

test("local auth validation returns client error status codes", () => {
  assert.throws(
    () => createUser("bad@example.com", "review-password"),
    (error) => error.statusCode === 400 && /Usernames must be/.test(error.message),
  );
  assert.throws(
    () => createUser("valid-user", "short"),
    (error) => error.statusCode === 400 && /Passwords must be/.test(error.message),
  );

  createUser("valid-user", "review-password");

  assert.throws(
    () => createUser("valid-user", "review-password"),
    (error) => error.statusCode === 409 && /already taken/.test(error.message),
  );
  assert.throws(
    () => authenticateUser("valid-user", "wrong-password"),
    (error) => error.statusCode === 401 && /Invalid username or password/.test(error.message),
  );
});

test("backfill scheduler settings are fixed server defaults", () => {
  updateBackfillSettings({
    enabled: false,
    timeLocal: "23:30",
    timeZone: "UTC",
    timeUtc: "23:30",
    maxQuotaUnits: 1,
    requestDelayMs: 9999,
    maxVideosPerChannel: 3,
    maxCommentsPerVideo: 7,
    nextChannelIndex: 2,
  });

  const settings = getBackfillSettings();

  assert.equal(settings.enabled, true);
  assert.equal(settings.timeLocal, "04:00");
  assert.equal(settings.timeZone, "America/New_York");
  assert.equal(settings.timeUtc, "09:00");
  assert.equal(settings.requestDelayMs, 250);
  assert.equal(settings.maxVideosPerChannel, 0);
  assert.equal(settings.maxCommentsPerVideo, 0);
  assert.equal(settings.nextChannelIndex, 2);
});

test("unavailable comment scans persist a retry date", () => {
  seedVideo("video-unavailable");
  markVideoCommentUnavailable("video-unavailable", "commentsDisabled", {
    timestamp: "2026-01-01T00:00:00.000Z",
    retryDelayMs: 7 * 24 * 60 * 60 * 1000,
  });

  const candidate = listVideoCommentCandidatesForChannel(CHANNEL_ID)
    .find((item) => item.video.id === "video-unavailable");

  assert.equal(candidate.state.comment_scan_status, "unavailable:commentsDisabled");
  assert.equal(candidate.state.comment_retry_after, "2026-01-08T00:00:00.000Z");
  assert.equal(candidate.state.last_comment_scan_at, "2026-01-01T00:00:00.000Z");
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

test("search comments can sort by date, likes, and video views", async () => {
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

  assert.equal(searchComments("sortingneedle")[0].comment_id, "sort-comment-new");
  assert.equal((await searchCommentsAsync("sortingneedle"))[0].comment_id, "sort-comment-new");
  assert.equal(searchComments("sortingneedle", { sort: "date_desc" })[0].comment_id, "sort-comment-new");
  assert.equal(searchComments("sortingneedle", { sort: "date_asc" })[0].comment_id, "sort-comment-old-liked");
  assert.equal(searchComments("sortingneedle", { sort: "likes_desc" })[0].comment_id, "sort-comment-old-liked");
  assert.equal(searchComments("sortingneedle", { sort: "views_desc" })[0].comment_id, "sort-comment-viewed");
  assert.equal(
    (await searchCommentsAsync("sortingneedle", { regexMode: true, sort: "likes_desc" }))[0].comment_id,
    "sort-comment-old-liked",
  );
});

test("match-set searches filter the full archive before limiting results", async () => {
  seedVideo("scale-video", "2026-01-10T00:00:00.000Z");
  const database = getDb();
  const insert = database.prepare(`
    INSERT INTO comments (
      id, video_id, channel_id, author, text, like_count, published_at,
      source, fetched_at
    ) VALUES (?, 'scale-video', ?, '', ?, 0, ?, 'api', ?)
  `);
  const recentAt = "2026-01-10T00:00:00.000Z";
  database.exec("BEGIN");
  for (let index = 0; index < 50000; index += 1) {
    insert.run(`scale-new-${index}`, CHANNEL_ID, "ordinary scale text", recentAt, recentAt);
  }
  insert.run("scale-old-match", CHANNEL_ID, "uniquely-old-match", "2000-01-01T00:00:00.000Z", recentAt);
  database.exec("COMMIT");

  const plainResults = searchMatchSet({ terms: ["uniquely-old-match"], limit: 10 });
  const regexResults = await searchCommentsAsync("uniquely-old-match", { regexMode: true, limit: 10 });

  assert.equal(plainResults[0].comment_id, "scale-old-match");
  assert.equal(regexResults[0].comment_id, "scale-old-match");
});

test("term sets persist regex mode and use it when showing cached results", async () => {
  seedVideo("regex-set-video");
  upsertComment({
    id: "regex-set-comment",
    videoId: "regex-set-video",
    channelId: CHANNEL_ID,
    text: "Upload   CSR now",
  });
  const user = createUser("regex-review", "review-password");
  const termSet = createTermSet(user.id, {
    name: "Regex set",
    regexMode: true,
    terms: ["upload\\s+csr"],
  });

  const results = await searchMatchSetAsync({
    terms: termSet.terms.map((term) => term.term),
    matchMode: termSet.match_mode,
    regexMode: termSet.regex_mode,
  });

  assert.equal(termSet.regex_mode, true);
  assert.equal(results[0].comment_id, "regex-set-comment");
});

test("saved match results and runs are scoped to their user", () => {
  seedVideo("private-match-video");
  upsertComment({
    id: "private-match-comment",
    videoId: "private-match-video",
    channelId: CHANNEL_ID,
    text: "private match visibility",
  });
  const owner = createUser("private-owner", "review-password");
  const other = createUser("private-other", "review-password");
  const publicRunId = startRun({
    terms: ["public-legacy-term"],
    channelInputs: ["@test"],
    maxVideosPerChannel: 1,
    maxCommentsPerVideo: 1,
  });
  const ownerRunId = startRun({
    terms: ["owner-private-term"],
    channelInputs: ["@test"],
    maxVideosPerChannel: 1,
    maxCommentsPerVideo: 1,
    userId: owner.id,
  });
  const otherRunId = startRun({
    terms: ["other-private-term"],
    channelInputs: ["@test"],
    maxVideosPerChannel: 1,
    maxCommentsPerVideo: 1,
    userId: other.id,
  });

  updateRun(publicRunId, { status: "complete", completedAt: new Date().toISOString() });
  updateRun(ownerRunId, { status: "complete", completedAt: new Date().toISOString() });
  updateRun(otherRunId, { status: "complete", completedAt: new Date().toISOString() });
  insertMatch(publicRunId, "private-match-comment", "public-legacy-term", "private match visibility");
  insertMatch(ownerRunId, "private-match-comment", "owner-private-term", "private match visibility");
  insertMatch(otherRunId, "private-match-comment", "other-private-term", "private match visibility");

  const ownerTerms = listMatches({ userId: owner.id, limit: 0 }).map((match) => match.term);
  const ownerRunIds = listRuns(50, { userId: owner.id }).map((run) => run.id);

  assert.deepEqual(ownerTerms, ["owner-private-term"]);
  assert.deepEqual(ownerRunIds, [ownerRunId]);
});
