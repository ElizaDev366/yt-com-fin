import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "yt-search-filters-"));
process.env.YT_COMMENT_SEARCH_DATA_DIR = dataDir;
process.env.LOCAL_AUTH_ENABLED = "true";
const {
  closeDb, createUser, createTermSet, getIgnoredPhrases, saveIgnoredPhrases,
  upsertChannel, upsertVideo, upsertComment, startRun, insertMatch, insertVideoMatch,
  searchComments, searchCommentsAsync, searchMatchSetAsync, listMatches,
} = await import("../src/db.js");
const { startServer } = await import("../src/server.js");
const channelId = "filter-channel";
const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
let server;
let cookie;
let user;

function video(id, title, days) {
  upsertVideo({ id, title, channelId, publishedAt: ago(days) });
}
function comment(id, videoId, text, days) {
  upsertComment({ id, videoId, channelId, text, publishedAt: ago(days) });
}
function run(terms) {
  return startRun({ terms, channelInputs: ["@filters"], maxVideosPerChannel: 0, maxCommentsPerVideo: 0, userId: user.id });
}
function url(endpoint) {
  return `http://127.0.0.1:${server.address().port}${endpoint}`;
}

test.before(async () => {
  user = createUser("filter-user", "test-password");
  upsertChannel({ id: channelId, title: "Filters", input: "@filters" });
  server = startServer(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const response = await fetch(url("/api/auth/login"), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "filter-user", password: "test-password" }),
  });
  cookie = response.headers.get("set-cookie").split(";", 1)[0];
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

test("global literal ignores and publication dates apply before limits in every search path", async () => {
  video("clean-video", "filterneedle clean title", 2);
  video("blocked-video", "filterneedle HEAD OVER HEELS", 1);
  video("old-video", "filterneedle old title", 500);
  comment("clean-comment", "clean-video", "filterneedle useful result", 0.2);
  comment("blocked-comment", "clean-video", "filterneedle Head Over Heels", 0.1);
  comment("blocked-by-title", "blocked-video", "filterneedle otherwise useful", 0.1);
  comment("wildcard-comment", "clean-video", "filterneedle 100%_done", 0.1);
  comment("old-comment", "clean-video", "filterneedle old result", 500);
  const runId = run(["filterneedle"]);
  for (const id of ["clean-comment", "blocked-comment", "blocked-by-title", "wildcard-comment", "old-comment"]) {
    insertMatch(runId, id, "filterneedle", "filterneedle excerpt");
  }
  for (const id of ["clean-video", "blocked-video", "old-video"]) {
    insertVideoMatch(runId, id, "filterneedle", "filterneedle excerpt");
  }
  assert.deepEqual(saveIgnoredPhrases([" head over heels ", "HEAD OVER HEELS", "100%_done", ""]), ["head over heels", "100%_done"]);
  assert.deepEqual(getIgnoredPhrases(), ["head over heels", "100%_done"]);
  const options = { publishedAfter: ago(7), limit: 1 };
  assert.equal(searchComments("filterneedle", options)[0].comment_id, "clean-comment");
  for (const regexMode of [false, true]) {
    const searches = [
      await searchCommentsAsync("filterneedle", { ...options, regexMode, limit: 100 }),
      await searchMatchSetAsync({ terms: ["filterneedle"], ...options, regexMode, limit: 100 }),
    ];
    for (const results of searches) {
      assert.deepEqual(results.map((result) => result.comment_id || result.video_id).sort(), ["clean-comment", "clean-video"]);
    }
  }
  assert.deepEqual(listMatches({ runId, publishedAfter: ago(7), limit: 1 }).map((result) => result.comment_id), ["clean-comment"]);
  assert.deepEqual(listMatches({ runId, publishedAfter: ago(7), limit: 0 }).map((result) => result.comment_id || result.video_id).sort(), ["clean-comment", "clean-video"]);
  // Removing the list restores data without syncing again.
  saveIgnoredPhrases([]);
  assert.equal(searchComments("filterneedle", { publishedAfter: ago(7) }).length, 6);
});

test("ignore wildcards and quotes are literal, and invalid lists leave settings intact", () => {
  comment("literal-near-match", "clean-video", "literalneedle 100XXdone", 1);
  comment("literal-match", "clean-video", "literalneedle 100%_done", 1);
  comment("literal-quote", "clean-video", "literalneedle it's ignored", 1);
  saveIgnoredPhrases(["100%_done", "it's ignored"]);
  assert.deepEqual(searchComments("literalneedle").map((result) => result.comment_id), ["literal-near-match"]);
  for (const invalid of ["wrong", [42], ["x".repeat(201)], Array.from({ length: 101 }, (_, index) => `phrase ${index}`)]) {
    assert.throws(() => saveIgnoredPhrases(invalid), { statusCode: 400 });
  }
  assert.deepEqual(getIgnoredPhrases(), ["100%_done", "it's ignored"]);
  saveIgnoredPhrases([]);
});

test("API protects shared ignores and supports all four periods in search, matches, and match sets", async () => {
  const unauthenticated = await fetch(url("/api/ignored-phrases"), {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ phrases: ["bad"] }),
  });
  assert.equal(unauthenticated.status, 401);
  const saved = await fetch(url("/api/ignored-phrases"), {
    method: "PUT", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ phrases: [" head over heels "] }),
  });
  assert.deepEqual(await saved.json(), { phrases: ["head over heels"] });
  const read = await fetch(url("/api/ignored-phrases"), { headers: { cookie } });
  assert.deepEqual(await read.json(), { phrases: ["head over heels"] });
  const runId = run(["rangeneedle"]);
  for (const days of [2, 20, 200, 500]) {
    const id = `range-${days}`;
    comment(id, "clean-video", "rangeneedle", days);
    insertMatch(runId, id, "rangeneedle", "rangeneedle");
  }
  const termSet = createTermSet(user.id, { name: "Date filters", terms: ["rangeneedle"] });
  for (const [period, expected] of [["week", 1], ["month", 2], ["year", 3], ["all", 4]]) {
    for (const endpoint of [
      "/api/search?q=rangeneedle",
      "/api/search?q=rangeneedle&regex_mode=true",
      `/api/matches?run_id=${runId}`,
      `/api/match-set-results?set_id=${termSet.id}`,
    ]) {
      const response = await fetch(url(`${endpoint}&period=${period}`), { headers: { cookie } });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.equal((payload.results || payload.matches).length, expected, `${endpoint}: ${period}`);
    }
  }
  const invalid = await fetch(url("/api/search?q=rangeneedle&period=invalid"), { headers: { cookie } });
  assert.equal(invalid.status, 400);
});
