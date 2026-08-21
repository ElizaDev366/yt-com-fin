function cleanScanTimestamp(value) {
  return String(value || "").trim();
}

function compareTimestamp(left, right) {
  const cleanLeft = cleanScanTimestamp(left);
  const cleanRight = cleanScanTimestamp(right);
  if (cleanLeft && cleanRight && cleanLeft !== cleanRight) return cleanLeft.localeCompare(cleanRight);
  if (cleanLeft && !cleanRight) return 1;
  if (!cleanLeft && cleanRight) return -1;
  return 0;
}

function normalizeItem(item, index) {
  const state = item.state || {};
  return {
    ...item,
    index,
    commentSyncCursor: String(
      item.commentSyncCursor ||
      state.comment_sync_cursor ||
      state.commentSyncCursor ||
      "",
    ).trim(),
    lastCommentScanAt: cleanScanTimestamp(
      item.lastCommentScanAt ||
      state.last_comment_scan_at ||
      state.lastCommentScanAt,
    ),
    commentScanStatus: String(
      item.commentScanStatus ||
      state.comment_scan_status ||
      state.commentScanStatus ||
      "",
    ).trim(),
    commentRetryAfter: cleanScanTimestamp(
      item.commentRetryAfter ||
      state.comment_retry_after ||
      state.commentRetryAfter,
    ),
  };
}

function retryReady(item, nowIso) {
  return !item.commentRetryAfter || item.commentRetryAfter <= nowIso;
}

export function planBackfillCommentQueue(items = [], { now = new Date() } = {}) {
  const normalized = items.map(normalizeItem);
  const currentTime = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const ready = normalized.filter((item) => retryReady(item, currentTime));
  const deferredRetryCount = normalized.length - ready.length;
  const unfilled = ready.filter((item) => item.commentSyncCursor || !item.lastCommentScanAt);

  if (unfilled.length) {
    return {
      phase: "comment-batches",
      items: unfilled,
      skippedPreviouslyScanned: normalized.length - unfilled.length,
      deferredRetryCount,
    };
  }

  return {
    phase: ready.length ? "refresh-comments" : "waiting-retry",
    items: [...ready].sort(
      (left, right) => compareTimestamp(left.lastCommentScanAt, right.lastCommentScanAt) || left.index - right.index,
    ),
    skippedPreviouslyScanned: 0,
    deferredRetryCount,
  };
}
