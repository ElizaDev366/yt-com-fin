import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import { assertSafeRegexPattern } from "./query.js";
import { searchFilters } from "./search-filters.js";

function normalizedSort(value = "date_desc") {
  const sort = String(value || "").trim().toLowerCase().replaceAll("-", "_");
  return ["relevance", "date_desc", "date_asc", "likes_desc", "views_desc"].includes(sort)
    ? sort
    : "date_desc";
}

function dateValue(row) {
  const timestamp = Date.parse(row.published_at || "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function numberValue(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function rowKey(row) {
  return String(row.comment_id || row.video_id || "");
}

function compareRows(left, right, sort) {
  switch (normalizedSort(sort)) {
    case "date_asc":
      return dateValue(left) - dateValue(right) || rowKey(left).localeCompare(rowKey(right));
    case "likes_desc":
      return numberValue(right.like_count) - numberValue(left.like_count) || dateValue(right) - dateValue(left) || rowKey(left).localeCompare(rowKey(right));
    case "views_desc":
      return numberValue(right.view_count, -1) - numberValue(left.view_count, -1) || dateValue(right) - dateValue(left) || rowKey(left).localeCompare(rowKey(right));
    case "date_desc":
    case "relevance":
    default:
      return dateValue(right) - dateValue(left) || rowKey(left).localeCompare(rowKey(right));
  }
}

function pushTopRow(heap, row, limit, sort) {
  const replacing = heap.length >= limit;
  if (replacing && compareRows(row, heap[0], sort) >= 0) return;
  if (replacing) {
    heap[0] = row;
  } else {
    heap.push(row);
  }
  let index = replacing ? 0 : heap.length - 1;
  if (replacing) {
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let worst = index;
      if (left < heap.length && compareRows(heap[left], heap[worst], sort) > 0) worst = left;
      if (right < heap.length && compareRows(heap[right], heap[worst], sort) > 0) worst = right;
      if (worst === index) break;
      [heap[index], heap[worst]] = [heap[worst], heap[index]];
      index = worst;
    }
    return;
  }
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (compareRows(heap[index], heap[parent], sort) <= 0) break;
    [heap[index], heap[parent]] = [heap[parent], heap[index]];
    index = parent;
  }
}

function collectMatches(statement, limit, sort, matcher, params = []) {
  const heap = [];
  for (const row of statement.iterate(...params)) {
    const match = matcher(String(row.text || ""));
    if (!match) continue;
    pushTopRow(heap, typeof match === "string" ? { ...row, term: match } : row, limit, sort);
  }
  return heap.sort((left, right) => compareRows(left, right, sort));
}

function regexes(terms) {
  return terms.map((term) => {
    assertSafeRegexPattern(term);
    return { term, pattern: new RegExp(term, "iu") };
  });
}

function runRegexSearch(database, payload) {
  const limit = Math.max(1, Math.min(Number(payload.limit) || 100, 500));
  const cleanSort = normalizedSort(payload.sort);
  const resultSort = cleanSort === "relevance" ? "date_desc" : cleanSort;
  const [{ pattern }] = regexes([String(payload.query || "").trim()]);
  const titleFilters = searchFilters(["v.title"], "v.published_at", payload);
  const commentFilters = searchFilters(["c.text", "v.title"], "c.published_at", payload);
  const titleStatement = database.prepare(`
    SELECT
      'title' AS match_scope, NULL AS comment_id, v.id AS video_id,
      v.channel_id, '' AS author, v.title AS text, 0 AS like_count,
      v.view_count, v.published_at, v.title AS video_title, ch.title AS channel_title
    FROM videos v
    JOIN channels ch ON ch.id = v.channel_id
    WHERE ${titleFilters.sql}
  `);
  const commentStatement = database.prepare(`
    SELECT
      'comment' AS match_scope, c.id AS comment_id, c.video_id, c.channel_id,
      c.author, c.text, c.like_count, v.view_count, c.published_at,
      v.title AS video_title, ch.title AS channel_title
    FROM comments c
    JOIN videos v ON v.id = c.video_id
    JOIN channels ch ON ch.id = c.channel_id
    WHERE ${commentFilters.sql}
  `);
  return {
    sort: resultSort,
    titleRows: collectMatches(titleStatement, limit, resultSort, (text) => pattern.test(text), titleFilters.params),
    commentRows: collectMatches(commentStatement, limit, resultSort, (text) => pattern.test(text), commentFilters.params),
  };
}

function runRegexMatchSet(database, payload) {
  const terms = [...new Set((payload.terms || []).map((term) => String(term || "").trim()).filter(Boolean))];
  const matchers = regexes(terms);
  const matchAll = payload.matchMode === "all";
  const limit = Math.max(1, Math.min(Number(payload.limit) || 100, 1000));
  const match = (text) => {
    const matchedTerms = matchers.filter(({ pattern }) => pattern.test(text)).map(({ term }) => term);
    if (matchAll ? matchedTerms.length !== matchers.length : matchedTerms.length === 0) return "";
    return matchedTerms[0];
  };
  const titleFilters = searchFilters(["v.title"], "v.published_at", payload);
  const commentFilters = searchFilters(["c.text", "v.title"], "c.published_at", payload);
  const titleStatement = database.prepare(`
    SELECT
      'title' AS match_scope, NULL AS comment_id, v.id AS video_id,
      v.channel_id, '' AS author, v.title AS text, 0 AS like_count,
      v.view_count, v.published_at, v.title AS video_title, ch.title AS channel_title
    FROM videos v
    JOIN channels ch ON ch.id = v.channel_id
    WHERE ${titleFilters.sql}
  `);
  const commentStatement = database.prepare(`
    SELECT
      'comment' AS match_scope, c.id AS comment_id, c.video_id, c.channel_id,
      c.author, c.text, c.like_count, c.published_at, v.view_count,
      v.title AS video_title, ch.title AS channel_title
    FROM comments c
    JOIN videos v ON v.id = c.video_id
    JOIN channels ch ON ch.id = c.channel_id
    WHERE ${commentFilters.sql}
  `);
  return {
    sort: "date_desc",
    titleRows: collectMatches(titleStatement, limit, "date_desc", match, titleFilters.params),
    commentRows: collectMatches(commentStatement, limit, "date_desc", match, commentFilters.params),
  };
}

let database;
try {
  database = new DatabaseSync(workerData.dbPath, { readOnly: true });
  database.exec("PRAGMA busy_timeout=1000");
  database.exec("PRAGMA query_only=ON");
  const result = workerData.action === "match-set"
    ? runRegexMatchSet(database, workerData)
    : runRegexSearch(database, workerData);
  parentPort.postMessage({ ok: true, result });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: {
      name: error.name || "Error",
      message: error.message || String(error),
    },
  });
} finally {
  database?.close();
}
