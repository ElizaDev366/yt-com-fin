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

Copy `.env.example` to `.env` and set `YOUTUBE_API_KEY`.

```bash
cp .env.example .env
npm start
```

Open <http://127.0.0.1:3333>.

Create an account in the web UI to keep your match sets separate from other
users. Each match set has its own terms and logic mode:

- `Any term`: record/show items matching at least one term.
- `All terms`: record/show items only when all terms are present.

## Single Sign-On

The app can also create or link accounts through OpenID Connect sign-in
providers. Buttons appear only for providers configured in `.env`.

Google:

- Set `APP_BASE_URL`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET`.
- Add this authorized redirect URI in Google Cloud:
  `APP_BASE_URL/api/auth/google/callback`.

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
npm run search -- --regex "upload\\s+csr|certificate.*request"
```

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
- The Backfill panel can run a terms-free archive sync across all saved
  channels. It lists uploads first, fetches top-level comments in 10-comment
  batches for as many unfinished videos as possible, resumes each video's next
  batch on later runs, then refreshes already-filled videos after initial
  coverage is complete. It uses a configurable request delay and pauses at the
  configured quota budget.
- The Backfill panel also shows a local daily quota estimate for the current
  Pacific Time quota day. Set `YOUTUBE_DAILY_QUOTA_UNITS` if Google grants the
  project a non-default daily limit. Google Cloud Console remains the source of
  truth when other apps or API keys share the same project quota.
- API calls are sequential to keep quota and failure behavior predictable.
- Scan results are cached in SQLite, so local searches are fast after comments
  have been fetched once.
- Regex mode is supported for matching and local search, but patterns are capped
  to avoid accidentally expensive searches.

## Oracle Cloud Free

The app is VM-friendly: it uses Node.js and local SQLite only. For Oracle Cloud
Infrastructure Always Free, copy `.env.oracle-free.example` to `.env`, set
`HOST=0.0.0.0`, and keep `YT_COMMENT_SEARCH_DATA_DIR` on persistent storage.
See `deploy/oracle-cloud-free.md`.
