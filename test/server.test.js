import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "yt-comment-search-server-"));
process.env.YT_COMMENT_SEARCH_DATA_DIR = dataDir;
process.env.HOST = "127.0.0.1";
process.env.LOCAL_AUTH_ENABLED = "true";
process.env.PUBLIC_REGISTRATION_ENABLED = "false";
process.env.YOUTUBE_DAILY_QUOTA_UNITS = "100";

const { dailyBackfillDue, startServer } = await import(`../src/server.js?test=${Date.now()}`);
const {
  closeDb,
  createUser,
  startRun,
  updateRun,
  upsertChannel,
  upsertComment,
  upsertVideo,
} = await import("../src/db.js");

let server;

test.before(async () => {
  createUser("server-review", "review-password");
  server = startServer(0);
  await new Promise((resolve) => server.once("listening", resolve));
});

test.after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

function appUrl(pathname) {
  return `http://127.0.0.1:${server.address().port}${pathname}`;
}

async function loginCookie(username, password = "review-password") {
  const response = await fetch(appUrl("/api/auth/login"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie").split(";", 1)[0];
}

test("daily backfill schedule is fixed to 4 AM Eastern time", () => {
  const settings = {
    enabled: true,
    timeLocal: "04:00",
    timeZone: "America/New_York",
    lastStartedAt: "",
  };

  assert.equal(dailyBackfillDue(settings, new Date("2026-01-02T08:59:00.000Z")), false);
  assert.equal(dailyBackfillDue(settings, new Date("2026-01-02T09:00:00.000Z")), true);
  assert.equal(dailyBackfillDue(settings, new Date("2026-08-02T08:00:00.000Z")), true);
  assert.equal(dailyBackfillDue(settings, new Date("2026-08-02T09:00:00.000Z")), false);
  assert.equal(
    dailyBackfillDue({
      ...settings,
      lastStartedAt: "2026-08-02T08:00:10.000Z",
    }, new Date("2026-08-02T08:00:45.000Z")),
    false,
  );
});

test("archive and diagnostic routes require authentication after bootstrap", async () => {
  const channelResponse = await fetch(appUrl("/api/channels"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: "@anonymous" }),
  });
  const logsResponse = await fetch(appUrl("/api/logs"));
  const configResponse = await fetch(appUrl("/api/config"));

  assert.equal(channelResponse.status, 401);
  assert.equal(logsResponse.status, 401);
  assert.equal(configResponse.status, 200);
});

test("authenticated control requests succeed and oversized bodies are rejected", async () => {
  const loginResponse = await fetch(appUrl("/api/auth/login"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "server-review", password: "review-password" }),
  });
  const cookie = loginResponse.headers.get("set-cookie").split(";", 1)[0];
  const channelResponse = await fetch(appUrl("/api/channels"), {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ input: "@authenticated" }),
  });
  const oversizedResponse = await fetch(appUrl("/api/channels"), {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ input: "x".repeat(300 * 1024) }),
  });

  assert.equal(loginResponse.status, 200);
  assert.equal(channelResponse.status, 201);
  assert.equal(oversizedResponse.status, 413);
});

test("later public account registration is disabled by default", async () => {
  const response = await fetch(appUrl("/api/auth/register"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "second-user", password: "review-password" }),
  });

  assert.equal(response.status, 403);
});

test("saved match terms are private per authenticated user", async () => {
  const ownerCookie = await loginCookie("server-review");
  createUser("private-review", "review-password");
  const otherCookie = await loginCookie("private-review");
  const term = "private saved match";

  const anonymousResponse = await fetch(appUrl("/api/terms"));
  const saveResponse = await fetch(appUrl("/api/terms"), {
    method: "POST",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({ term }),
  });
  const ownerResponse = await fetch(appUrl("/api/terms"), { headers: { cookie: ownerCookie } });
  const otherResponse = await fetch(appUrl("/api/terms"), { headers: { cookie: otherCookie } });
  const otherDeleteResponse = await fetch(appUrl(`/api/terms?term=${encodeURIComponent(term)}`), {
    method: "DELETE",
    headers: { cookie: otherCookie },
  });
  const ownerAfterOtherDeleteResponse = await fetch(appUrl("/api/terms"), { headers: { cookie: ownerCookie } });

  assert.equal(anonymousResponse.status, 401);
  assert.equal(saveResponse.status, 201);
  assert.equal(ownerResponse.status, 200);
  assert.equal(otherResponse.status, 200);
  assert.equal(otherDeleteResponse.status, 200);
  assert.equal(ownerAfterOtherDeleteResponse.status, 200);

  const ownerTerms = await ownerResponse.json();
  const otherTerms = await otherResponse.json();
  const ownerAfterOtherDeleteTerms = await ownerAfterOtherDeleteResponse.json();

  assert.ok(ownerTerms.terms.some((row) => row.term === term));
  assert.ok(!otherTerms.terms.some((row) => row.term === term));
  assert.ok(ownerAfterOtherDeleteTerms.terms.some((row) => row.term === term));
});

test("search result feedback is private to the user and query", async () => {
  upsertChannel({
    id: "UCfeedback_channel",
    input: "@feedback",
    title: "Feedback Channel",
  });
  upsertVideo({
    id: "feedback-video",
    channelId: "UCfeedback_channel",
    title: "Feedback Video",
    publishedAt: "2026-01-04T00:00:00.000Z",
  });
  upsertComment({
    id: "feedback-comment",
    videoId: "feedback-video",
    channelId: "UCfeedback_channel",
    author: "Commenter",
    text: "thinking out of the box",
    publishedAt: "2026-01-04T01:00:00.000Z",
  });

  const ownerCookie = await loginCookie("server-review");
  createUser("feedback-review", "review-password");
  const otherCookie = await loginCookie("feedback-review");
  const searchPath = "/api/search?q=box&limit=10";

  const initialResponse = await fetch(appUrl(searchPath), { headers: { cookie: ownerCookie } });
  const initial = await initialResponse.json();
  const target = initial.results.find((result) => result.comment_id === "feedback-comment");
  assert.equal(initialResponse.status, 200);
  assert.ok(target);
  assert.equal(target.search_feedback, undefined);

  const markResponse = await fetch(appUrl("/api/search-feedback"), {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({
      query: "box",
      matchScope: "comment",
      commentId: "feedback-comment",
      videoId: "feedback-video",
      feedback: "unrelated",
    }),
  });
  assert.equal(markResponse.status, 200);

  const ownerResponse = await fetch(appUrl(searchPath), { headers: { cookie: ownerCookie } });
  const otherResponse = await fetch(appUrl(searchPath), { headers: { cookie: otherCookie } });
  const differentQueryResponse = await fetch(appUrl("/api/search?q=thinking&limit=10"), {
    headers: { cookie: ownerCookie },
  });
  const owner = await ownerResponse.json();
  const other = await otherResponse.json();
  const differentQuery = await differentQueryResponse.json();

  assert.equal(
    owner.results.find((result) => result.comment_id === "feedback-comment").search_feedback,
    "unrelated",
  );
  assert.equal(
    other.results.find((result) => result.comment_id === "feedback-comment").search_feedback,
    undefined,
  );
  assert.equal(
    differentQuery.results.find((result) => result.comment_id === "feedback-comment").search_feedback,
    undefined,
  );

  const commentRelevantVideoNotResponse = await fetch(appUrl("/api/search-feedback"), {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({
      query: "box",
      matchScope: "comment",
      commentId: "feedback-comment",
      videoId: "feedback-video",
      feedback: "comment_relevant_video_not",
    }),
  });
  assert.equal(commentRelevantVideoNotResponse.status, 200);

  const commentRelevantVideoNotSearchResponse = await fetch(appUrl(searchPath), { headers: { cookie: ownerCookie } });
  const commentRelevantVideoNotSearch = await commentRelevantVideoNotSearchResponse.json();
  assert.equal(
    commentRelevantVideoNotSearch.results.find((result) => result.comment_id === "feedback-comment").search_feedback,
    "comment_relevant_video_not",
  );

  const updateResponse = await fetch(appUrl("/api/search-feedback"), {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({
      query: "box",
      matchScope: "comment",
      commentId: "feedback-comment",
      videoId: "feedback-video",
      feedback: "related",
    }),
  });
  assert.equal(updateResponse.status, 200);

  const relatedResponse = await fetch(appUrl(searchPath), { headers: { cookie: ownerCookie } });
  const related = await relatedResponse.json();
  assert.equal(
    related.results.find((result) => result.comment_id === "feedback-comment").search_feedback,
    "related",
  );

  const clearResponse = await fetch(
    appUrl("/api/search-feedback?q=box&match_scope=comment&comment_id=feedback-comment&video_id=feedback-video"),
    { method: "DELETE", headers: { cookie: ownerCookie } },
  );
  assert.equal(clearResponse.status, 200);

  const clearedResponse = await fetch(appUrl(searchPath), { headers: { cookie: ownerCookie } });
  const cleared = await clearedResponse.json();
  assert.equal(
    cleared.results.find((result) => result.comment_id === "feedback-comment").search_feedback,
    undefined,
  );
});

test("unsafe regex searches are rejected without blocking the server", async () => {
  const loginResponse = await fetch(appUrl("/api/auth/login"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "server-review", password: "review-password" }),
  });
  const cookie = loginResponse.headers.get("set-cookie").split(";", 1)[0];
  const regexResponse = await fetch(appUrl("/api/search?q=%28a%2B%29%2B%24&regex_mode=true"), {
    headers: { cookie },
  });
  const configResponse = await fetch(appUrl("/api/config"));

  assert.equal(regexResponse.status, 400);
  assert.equal(configResponse.status, 200);
});

test("backfill reset is explicit that recorded quota remains", async () => {
  const runId = startRun({
    terms: [],
    channelInputs: ["@quota"],
    maxVideosPerChannel: 0,
    maxCommentsPerVideo: 0,
  });
  updateRun(runId, { status: "complete", completedAt: new Date().toISOString(), quotaUnits: 10 });
  const loginResponse = await fetch(appUrl("/api/auth/login"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "server-review", password: "review-password" }),
  });
  const cookie = loginResponse.headers.get("set-cookie").split(";", 1)[0];
  const resetResponse = await fetch(appUrl("/api/backfill/reset"), {
    method: "POST",
    headers: { cookie },
  });
  const quotaResponse = await fetch(appUrl("/api/quota"), { headers: { cookie } });
  const reset = await resetResponse.json();
  const quota = await quotaResponse.json();

  assert.equal(resetResponse.status, 200);
  assert.match(reset.settings.lastMessage, /quota usage is unchanged/i);
  assert.equal(quota.usedUnits, 10);
});
