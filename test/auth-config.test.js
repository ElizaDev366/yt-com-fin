import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dataDir = mkdtempSync(path.join(tmpdir(), "yt-comment-search-auth-config-"));
process.env.YT_COMMENT_SEARCH_DATA_DIR = dataDir;
process.env.HOST = "127.0.0.1";
process.env.LOCAL_AUTH_ENABLED = "false";
process.env.AUTH_ALLOWED_PROVIDERS = "google";
process.env.GOOGLE_CLIENT_ID = "google-client-id";
process.env.GOOGLE_CLIENT_SECRET = "google-client-secret";
process.env.APPLE_CLIENT_ID = "apple-client-id";
process.env.APPLE_CLIENT_SECRET = "apple-client-secret";

const { startServer } = await import(`../src/server.js?test=${Date.now()}`);
const { closeDb } = await import("../src/db.js");

let server;

test.before(async () => {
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

test("Google-only auth mode disables local auth and hides other providers", async () => {
  const meResponse = await fetch(appUrl("/api/auth/me"));
  const configResponse = await fetch(appUrl("/api/config"));
  const loginResponse = await fetch(appUrl("/api/auth/login"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "local-user", password: "review-password" }),
  });
  const registerResponse = await fetch(appUrl("/api/auth/register"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "local-user", password: "review-password" }),
  });
  const appleResponse = await fetch(appUrl("/api/auth/apple/start"), { redirect: "manual" });

  assert.equal(meResponse.status, 200);
  assert.equal(configResponse.status, 200);
  assert.equal(loginResponse.status, 403);
  assert.equal(registerResponse.status, 403);
  assert.equal(appleResponse.status, 404);

  const me = await meResponse.json();
  const config = await configResponse.json();

  assert.equal(me.localAuthEnabled, false);
  assert.equal(me.registrationAllowed, false);
  assert.deepEqual(me.ssoProviders, [{ id: "google", label: "Google" }]);
  assert.equal(config.localAuthEnabled, false);
  assert.deepEqual(config.ssoProviders, [{ id: "google", label: "Google" }]);
});

test("backfill controls require an authenticated user even before bootstrap", async () => {
  const backfillResponse = await fetch(appUrl("/api/backfill"));
  const runResponse = await fetch(appUrl("/api/backfill/run"), { method: "POST" });
  const termsResponse = await fetch(appUrl("/api/terms"));

  assert.equal(backfillResponse.status, 401);
  assert.equal(runResponse.status, 401);
  assert.equal(termsResponse.status, 401);
});
