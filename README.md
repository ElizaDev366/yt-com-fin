# YT Comment Search

YT Comment Search is a local Node app for syncing YouTube channel comments into
a local SQLite archive, then searching those cached comments locally. It stores
channels, videos, top-level comments, replies, sync runs, optional matches,
local user accounts, and per-user match sets.

The first version uses the official YouTube Data API. It does not depend on
third-party comment-search websites, because those are useful manually but do
not usually expose stable public APIs.

## Requirements

- Node.js 24+
- A YouTube Data API key

Node 24 is required because the app uses the built-in `node:sqlite` module.

## Run Locally

Copy `.env.example` to `.env` and set `YOUTUBE_API_KEY` to a YouTube Data API
key with access to the YouTube Data API v3.

```bash
cp .env.example .env
npm start
```

The default local URL is <http://127.0.0.1:3333>. If `.env` sets a different
`PORT`, use the URL printed by `npm start` instead. The app reads `.env`
automatically at startup.

Useful local settings:

- `YOUTUBE_API_KEY`: required for syncing comments from YouTube.
- `YT_COMMENT_SEARCH_DATA_DIR`: directory for the SQLite database and local app
  data. Defaults to `./data`.
- `HOST`: bind address. Defaults to `127.0.0.1` for local-only access.
- `PORT`: web server port. Defaults to `3333`.
- `APP_BASE_URL`: public browser URL used for OAuth redirect URLs.
- `LOCAL_AUTH_ENABLED`: set to `false` to disable username/password login and
  account creation.
- `AUTH_ALLOWED_PROVIDERS`: comma-separated OAuth provider allowlist. Use
  `google` to force Google-only sign-in.
- `PUBLIC_REGISTRATION_ENABLED`: set to `true` only when anyone who can reach
  the app should be able to create an account. The first account can always be
  created; later registrations are disabled by default.
- `YT_COMMENT_SEARCH_REGEX_TIMEOUT_MS`: hard execution limit for isolated
  local regex searches. Defaults to `5000` and is capped at 30 seconds.

Create an account in the web UI to keep your saved matches and match sets
private to your login. Each match set has its own terms and logic mode:

- `Any term`: record/show items matching at least one term.
- `All terms`: record/show items only when all terms are present.

## Single Sign-On

The app can also create or link accounts through OpenID Connect sign-in
providers. Buttons appear only for providers configured in `.env`.

Google:

- Set `APP_BASE_URL`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET`.
- Add this authorized redirect URI in Google Cloud:
  `APP_BASE_URL/api/auth/google/callback`.
- To require Google sign-in, set `LOCAL_AUTH_ENABLED=false` and
  `AUTH_ALLOWED_PROVIDERS=google`.

Apple:

- Set `APP_BASE_URL` and `APPLE_CLIENT_ID`.
- Set either `APPLE_CLIENT_SECRET`, or set `APPLE_TEAM_ID`, `APPLE_KEY_ID`,
  and `APPLE_PRIVATE_KEY_PATH`/`APPLE_PRIVATE_KEY` so the app can generate the
  Apple client secret JWT.
- Add this return URL in Apple Developer:
  `APP_BASE_URL/api/auth/apple/callback`.

SSO users still use the app's local HttpOnly session cookie after the provider
callback completes.

## CLI

Sync saved channel comments into the local archive:

```bash
npm run sync -- --max-videos 0 --max-comments 0
```

`0` means all available videos or comments exposed by the YouTube Data API.
Use smaller numbers while testing to conserve quota.

Sync channel comments and record matches for terms:

```bash
npm run scan -- \
  --channel https://www.youtube.com/@Yubico/videos \
  --term csr \
  --term "certificate signing request" \
  --max-videos 25 \
  --max-comments 100
```

Use files instead:

```bash
npm run scan -- --channels channels.txt --terms terms.txt
```

Search comments already stored locally:

```bash
npm run search -- "certificate signing request"
npm run search -- --sort likes_desc "certificate signing request"
npm run search -- --regex "upload\\s+csr|certificate.*request"
```

The web UI offers **All time**, **Last week**, **Last month**, and **Last year**
filters based on publication dates (rolling 7, 30, and 365 days). The selected
period also applies to saved matches and match sets.

Expand **Ignored phrases** under the search box to save a global ignore list,
one literal phrase per line. Results containing any phrase in their comment or
video title are hidden, regardless of capitalization. This list is shared across
the archive and applies to regular searches, regex searches, and saved matches.
Removing a phrase restores those results without needing to sync again.

The web UI defaults local search results to newest first, and can also sort by
relevance, oldest, most likes, or most video views. Video view counts are stored
when future sync and backfill runs refresh YouTube video statistics.
When signed in, you can mark search results as **Related** or **Unrelated** for
the current query; those labels are private to your account and that exact
search.

## Channel Inputs

Supported inputs:

- `https://www.youtube.com/@handle/videos`
- `https://www.youtube.com/channel/UC...`
- `@handle`
- raw channel IDs beginning with `UC`

Older `/c/...` vanity URLs are not resolved in the first version unless you
convert them to a handle or channel ID.

## Notes

- The app fetches top-level comments through `commentThreads.list`, fetches
  replies through `comments.list`, and matches configured terms against both
  comment text and video titles.
- Matched terms are highlighted in comment/title result text.
- Runs upsert comments, so repeated syncs update cached text, authors, likes,
  timestamps, and new comments. Full per-video syncs also remove stale local
  comments that no longer appear in the API.
- The server runs a fixed daily terms-free archive backfill across all saved
  channels at 4:00 AM `America/New_York` time. It caches resolved channel IDs,
  checks recent uploads, incrementally discovers older uploads, then builds the
  comment queue from local videos. Backfill fetches the first top-level comment
  page in 10-comment batches and resumes continuation pages in up to
  100-comment batches, then refreshes already-filled videos after initial
  coverage is complete. It uses a fixed request delay and pauses when the
  current Pacific Time quota day reaches the configured quota limit.
- The Daily Quota panel shows a local daily quota estimate for the current
  Pacific Time quota day. Set `YOUTUBE_DAILY_QUOTA_UNITS` if Google grants the
  project a non-default daily limit. Google Cloud Console remains the source of
  truth when other apps or API keys share the same project quota.
- API calls are sequential to keep quota and failure behavior predictable.
  Transient network, rate-limit, and YouTube 5xx failures are retried up to
  three times with a 30-second timeout per attempt; every attempt is included in
  the local quota estimate.
- `data/app.log` rotates at 32 MiB with three backups, and the web log viewer
  reads only a bounded tail. Override the defaults with
  `YT_COMMENT_SEARCH_LOG_MAX_BYTES` and `YT_COMMENT_SEARCH_LOG_BACKUP_COUNT`.
- Scan results are cached in SQLite, so local searches are fast after comments
  have been fetched once.
- Regex mode is stored with each match set. Potentially explosive constructs
  such as backreferences and nested quantified groups are rejected, and local
  regex searches run outside the web server thread with a hard timeout.

## Oracle Cloud Free

The app is VM-friendly: it uses Node.js, local SQLite, static browser assets,
and outbound HTTPS calls to the YouTube Data API. It does not require a separate
database server.

For Oracle Cloud Infrastructure, start with `deploy/oracle-cloud-free.md`.
At a high level:

- Create an OCI VM with a public IP address, or put it behind an OCI load
  balancer/reverse proxy.
- Install Node.js 24+ on the VM and clone this repo.
- Copy `.env.oracle-free.example` to `.env`.
- Set `HOST=0.0.0.0` so the VM can accept external traffic.
- Set `APP_BASE_URL` to the public URL users open in their browser.
- Keep `YT_COMMENT_SEARCH_DATA_DIR` on storage that will survive app restarts
  and is included in backups.
- Run with `npm start` for a manual smoke test.
- Install or adapt `deploy/yt-comment-search.service` for a long-running
  `systemd` service.
- Open the app's TCP port in both OCI networking rules and the VM firewall, or
  expose only ports 80/443 through a reverse proxy with HTTPS.

For a public deployment, prefer HTTPS. Set `SESSION_COOKIE_SECURE=true` only
when the browser reaches the app over HTTPS.
