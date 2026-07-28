# Oracle Cloud Free VM Notes

This app can run on an Oracle Cloud Infrastructure Always Free VM because it only
needs Node.js, local SQLite storage, and outbound HTTPS access to the YouTube
Data API.

## Environment

Use `.env.oracle-free.example` as the starting point:

```bash
cp .env.oracle-free.example .env
```

Set:

```bash
HOST=0.0.0.0
PORT=3333
YT_COMMENT_SEARCH_DATA_DIR=/home/opc/yt-comment-search-data
APP_BASE_URL=https://your-domain.example
```

Keep `SESSION_COOKIE_SECURE=false` for direct HTTP testing. Set it to `true`
only when the app is served through HTTPS. For Google or Apple sign-in,
`APP_BASE_URL` must match the public browser URL used in the provider's
configured redirect URI.

## Run

```bash
npm install
npm start
```

For a long-running service, adapt `deploy/yt-comment-search.service` and install
it with `systemd`.

## Network

Open the chosen TCP port in both places:

- The OCI subnet security list or network security group.
- The VM firewall.

For Oracle Linux with firewalld:

```bash
sudo firewall-cmd --zone=public --permanent --add-port=3333/tcp
sudo firewall-cmd --reload
```

For internet-facing use, prefer a reverse proxy with HTTPS and expose only 80
and 443 publicly.
