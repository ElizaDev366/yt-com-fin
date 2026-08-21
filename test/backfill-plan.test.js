import test from "node:test";
import assert from "node:assert/strict";

import { planBackfillCommentQueue } from "../src/backfill-plan.js";

test("backfill queues never-scanned videos before refreshing scanned videos", () => {
  const plan = planBackfillCommentQueue([
    { video: { id: "ready-1" }, state: { last_comment_scan_at: "2026-01-02T00:00:00.000Z" } },
    { video: { id: "new-1" }, state: null },
    { video: { id: "ready-2" }, state: { last_comment_scan_at: "2026-01-01T00:00:00.000Z" } },
    { video: { id: "new-2" }, state: { last_comment_scan_at: "" } },
  ]);

  assert.equal(plan.phase, "comment-batches");
  assert.equal(plan.skippedPreviouslyScanned, 2);
  assert.deepEqual(plan.items.map((item) => item.video.id), ["new-1", "new-2"]);
});

test("backfill continues partial comment cursors before completed videos", () => {
  const plan = planBackfillCommentQueue([
    { video: { id: "done" }, state: { last_comment_scan_at: "2026-01-02T00:00:00.000Z" } },
    {
      video: { id: "partial" },
      state: {
        last_comment_scan_at: "2026-01-01T00:00:00.000Z",
        comment_sync_cursor: JSON.stringify({ pageToken: "next-page" }),
      },
    },
  ]);

  assert.equal(plan.phase, "comment-batches");
  assert.equal(plan.skippedPreviouslyScanned, 1);
  assert.deepEqual(plan.items.map((item) => item.video.id), ["partial"]);
});

test("backfill refreshes oldest scanned videos after coverage is complete", () => {
  const plan = planBackfillCommentQueue([
    { video: { id: "newer" }, state: { last_comment_scan_at: "2026-01-03T00:00:00.000Z" } },
    { video: { id: "oldest" }, state: { last_comment_scan_at: "2026-01-01T00:00:00.000Z" } },
    { video: { id: "middle" }, state: { last_comment_scan_at: "2026-01-02T00:00:00.000Z" } },
  ]);

  assert.equal(plan.phase, "refresh-comments");
  assert.equal(plan.skippedPreviouslyScanned, 0);
  assert.deepEqual(plan.items.map((item) => item.video.id), ["oldest", "middle", "newer"]);
});

test("backfill defers unavailable videos until their retry date", () => {
  const plan = planBackfillCommentQueue([
    {
      video: { id: "unavailable" },
      state: {
        last_comment_scan_at: "2026-01-03T00:00:00.000Z",
        comment_scan_status: "unavailable:commentsDisabled",
        comment_retry_after: "2026-01-10T00:00:00.000Z",
      },
    },
    {
      video: { id: "ready" },
      state: { last_comment_scan_at: "2026-01-02T00:00:00.000Z" },
    },
  ], { now: new Date("2026-01-05T00:00:00.000Z") });

  assert.equal(plan.phase, "refresh-comments");
  assert.equal(plan.deferredRetryCount, 1);
  assert.deepEqual(plan.items.map((item) => item.video.id), ["ready"]);
});
