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
  };
}

export function planBackfillCommentQueue(items = []) {
  const normalized = items.map(normalizeItem);
  const unfilled = normalized.filter((item) => item.commentSyncCursor || !item.lastCommentScanAt);

  if (unfilled.length) {
    return {
      phase: "comment-batches",
      items: unfilled,
      skippedPreviouslyScanned: normalized.length - unfilled.length,
    };
  }

  return {
    phase: "refresh-comments",
    items: [...normalized].sort(
      (left, right) => compareTimestamp(left.lastCommentScanAt, right.lastCommentScanAt) || left.index - right.index,
    ),
    skippedPreviouslyScanned: 0,
  };
}
