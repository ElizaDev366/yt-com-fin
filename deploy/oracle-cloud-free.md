# Oracle Cloud Free VM Deployment

This guide deploys YT Comment Search on an Oracle Cloud Infrastructure Always
Free VM. The app needs only Node.js 24+, local SQLite storage, and outbound
HTTPS access to the YouTube Data API.

This guide uses Ubuntu because that is the image used by the current Oracle VM.
If you choose Oracle Linux instead, the SSH user is usually `opc` and the
package-manager commands use `dnf`.

The simplest production shape is:

- OCI Compute VM running Ubuntu.
- The app checked out at `/home/ubuntu/yt-comment-search`.
- Persistent app data in `/home/ubuntu/yt-comment-search-data`.
- `systemd` keeps the Node server running.
- Direct HTTP on port `3333` for first smoke tests.
- Optional reverse proxy with HTTPS for regular internet-facing use.

## 1. Create the VM

In the OCI console:

1. Open **Compute** > **Instances** > **Create instance**.
2. Choose an Always Free-eligible image, such as Ubuntu.
3. Choose an Always Free-eligible shape. `VM.Standard.A1.Flex` with 1 OCPU and
   4-6 GB memory is comfortable for this app. `VM.Standard.E2.1.Micro` can work
   for light use, but has much less memory.
4. Put the VM in a public subnet and assign a public IPv4 address.
5. Add or download an SSH key pair before creating the instance.

If OCI reports "out of host capacity" for an Always Free shape, try another
availability domain in the same home region, lower the shape size, or wait and
try again.

## 2. Connect Over SSH

From your local machine:

```bash
chmod 400 /path/to/ssh-key.key
ssh -i /path/to/ssh-key.key ubuntu@YOUR_PUBLIC_IP
```

`ubuntu` is the default SSH user for Ubuntu images. Oracle Linux images usually
use `opc`.

## 3. Install System Packages

On the VM:

```bash
sudo apt update
sudo apt upgrade -y
sudo apt install -y git curl ca-certificates sqlite3
```

Install Node.js 24+. One practical option on Ubuntu is NodeSource:

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node --version
npm --version
```

Confirm `node --version` prints `v24` or newer. The app uses Node's built-in
`node:sqlite` module, so older Node versions will not work.

## 4. Install the App

Clone the repo and install dependencies:

```bash
cd /home/ubuntu
git clone YOUR_REPO_URL yt-comment-search
cd /home/ubuntu/yt-comment-search
npm install
```

Create the persistent data directory:

```bash
mkdir -p /home/ubuntu/yt-comment-search-data
chmod 700 /home/ubuntu/yt-comment-search-data
```

Create the environment file:

```bash
cp .env.oracle-free.example .env
nano .env
```

For direct HTTP smoke testing, use:

```env
YOUTUBE_API_KEY=your-youtube-data-api-key
YOUTUBE_DAILY_QUOTA_UNITS=10000
YT_COMMENT_SEARCH_DATA_DIR=/home/ubuntu/yt-comment-search-data
HOST=0.0.0.0
PORT=3333
SESSION_COOKIE_SECURE=false
LOCAL_AUTH_ENABLED=true
AUTH_ALLOWED_PROVIDERS=google,apple
PUBLIC_REGISTRATION_ENABLED=false
APP_BASE_URL=http://YOUR_PUBLIC_IP:3333
```

If you later put the app behind HTTPS, change `APP_BASE_URL` to the HTTPS URL
and set `SESSION_COOKIE_SECURE=true`.

To require Google sign-in, configure Google OAuth, then set
`LOCAL_AUTH_ENABLED=false` and `AUTH_ALLOWED_PROVIDERS=google`.

## 5. Open Network Access

For direct HTTP testing on port `3333`, open the port in both OCI networking
and the VM firewall.

In OCI, add an ingress rule to the subnet security list or a network security
group attached to the instance:

- Source CIDR: your own public IP with `/32` for private testing, or
  `0.0.0.0/0` for public access.
- IP protocol: TCP.
- Destination port range: `3333`.

On the VM, if `ufw` is enabled:

```bash
sudo ufw allow 3333/tcp
sudo ufw status
```

Ubuntu images often leave `ufw` inactive by default. The OCI ingress rule is
still required either way.

## 6. Smoke Test

Start the app manually:

```bash
cd /home/ubuntu/yt-comment-search
npm start
```

Open:

```text
http://YOUR_PUBLIC_IP:3333
```

You can also check the API from the VM:

```bash
curl -sS http://127.0.0.1:3333/api/config
```

Stop the manual server with `Ctrl+C` before installing the service.

## 7. Run With systemd

Install the included service file:

```bash
sudo cp /home/ubuntu/yt-comment-search/deploy/yt-comment-search.service /etc/systemd/system/yt-comment-search.service
sudo systemctl daemon-reload
sudo systemctl enable --now yt-comment-search
```

Check status and logs:

```bash
systemctl status yt-comment-search --no-pager
journalctl -u yt-comment-search -f
```

The service expects:

- App directory: `/home/ubuntu/yt-comment-search`.
- Data directory from `.env`: `/home/ubuntu/yt-comment-search-data`.
- `npm` available at `/usr/bin/npm`.

If `npm` is somewhere else, update `ExecStart` in
`/etc/systemd/system/yt-comment-search.service` and run:

```bash
sudo systemctl daemon-reload
sudo systemctl restart yt-comment-search
```

## 8. Recommended HTTPS Setup

For regular internet-facing use, put a reverse proxy in front of the app and
expose only ports `80` and `443` publicly.

1. Point a DNS `A` record for your domain to the VM public IP.
2. Change `.env`:

   ```env
   HOST=127.0.0.1
   PORT=3333
   APP_BASE_URL=https://your-domain.example
   SESSION_COOKIE_SECURE=true
   ```

3. Restart the app:

   ```bash
   sudo systemctl restart yt-comment-search
   ```

4. Configure Caddy, nginx, or another reverse proxy to forward traffic to
   `http://127.0.0.1:3333`.
5. In OCI and the VM firewall, open `80/tcp` and `443/tcp`. Remove public
   access to `3333/tcp`.

For Caddy, the site config is as small as:

```text
your-domain.example {
  reverse_proxy 127.0.0.1:3333
}
```

## 9. Daily Backfill

The daily Backfill scheduler runs inside the Node server process. With
`systemd` enabled, it keeps running after logout and starts again after reboot.

In the web UI:

1. Add archive channels.
2. Check **Daily safe backfill**.
3. Set the time in UTC.
4. Click **Save Daily**.

For 5 AM Eastern time:

- During daylight saving time, use `09:00` UTC.
- During standard time, use `10:00` UTC.

If the server is down for the entire scheduled day, that day's run is missed.
If the server starts after the scheduled time on the same UTC day, it checks
immediately and can run the daily backfill then.

## 10. Backups

The important state is the SQLite database and logs under
`YT_COMMENT_SEARCH_DATA_DIR`.

Create a quick backup:

```bash
mkdir -p /home/ubuntu/yt-comment-search-backups
sqlite3 /home/ubuntu/yt-comment-search-data/comments.sqlite3 \
  ".backup '/home/ubuntu/yt-comment-search-backups/comments-$(date +%F).sqlite3'"
```

For a long-lived deployment, back up `/home/ubuntu/yt-comment-search-data` to
OCI Block Volume backups, Object Storage, or another machine.

## Troubleshooting

Port does not load:

- Confirm the service is running: `systemctl status yt-comment-search`.
- Confirm the app is listening locally:
  `curl -sS http://127.0.0.1:3333/api/config`.
- Confirm `.env` uses `HOST=0.0.0.0` for direct public access, or
  `HOST=127.0.0.1` when behind a reverse proxy.
- Confirm both OCI ingress rules and the VM firewall allow the chosen port.
- On Ubuntu, check `sudo ufw status` if you enabled `ufw`.

YouTube requests fail:

- Confirm `YOUTUBE_API_KEY` is set in `.env`.
- Confirm the API key has access to YouTube Data API v3.
- Check service logs with `journalctl -u yt-comment-search -f`.

OAuth redirects fail:

- Confirm `APP_BASE_URL` exactly matches the browser URL.
- Confirm provider redirect URLs use:
  `APP_BASE_URL/api/auth/google/callback` or
  `APP_BASE_URL/api/auth/apple/callback`.
- Use `SESSION_COOKIE_SECURE=true` only when the browser reaches the app over
  HTTPS.

## References

- Oracle Always Free resources:
  <https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm>
- Oracle SSH connection docs:
  <https://docs.oracle.com/en-us/iaas/Content/Compute/Tasks/connect-to-linux-instance.htm>
- Oracle security rules and VM firewall notes:
  <https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm>
- Node.js downloads:
  <https://nodejs.org/en/download>
