# Configuration

Most of Kima is configured in the web app, under **Settings**. Environment variables cover the few things that have to be known before the app starts: where the database is, the secrets, and the address Lidarr should call back to.

## Settings in the web app

Settings has five pages. Everyone sees **You**; the other four are for administrators.

| Page | Section | What it holds |
| --- | --- | --- |
| You | Account | Password, two-factor authentication |
| You | Apps | Linking the phone app, Subsonic-client tokens and the server address to give a client |
| You | Playback | Streaming quality, track title format, and (admins) the queue limit |
| You | Scrobbling | A ListenBrainz user token, to record your plays there |
| Library | Status | The six enrichment steps and the fingerprints, with what failed |
| Library | Actions | Sync new, retry what didn't work, re-run from a chosen step, re-file albums by tags, clear caches, clean up stale jobs |
| Library | Corrupt tracks | Files that could not be read |
| Library | Performance | Transcode cache size, auto sync, metadata fetch speed, worker counts, and the NVIDIA GPU switches (Linux on x86-64 only) |
| Library | Start over | Start over on everything, and wipe and re-run |
| Sources | Downloads | Primary download source, Soulseek concurrent downloads, and Member Downloads (off by default: only admins can start downloads unless it is on) |
| Sources | Lidarr | Connection and profiles |
| Sources | Soulseek | Connection |
| Sources | Audiobookshelf | Connection |
| Sources | Podcasts | The country whose Apple Podcasts charts drive podcast discovery (default United States) |
| Server | Address and storage | The server address, the music library path, and Check for updates (a daily look at GitHub for a newer release) |
| Server | Artwork | Fanart.tv and AcoustID keys |
| People | Users | Create and delete accounts, set roles, and whether people can sign up |

Streaming quality is Original (lossless), 320 kbps, 192 kbps or 128 kbps. Anything below Original is transcoded on the fly, and the transcoded files are cached.

## Environment variables

### Required

| Variable | What it is |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. The all-in-one image sets this itself. |
| `REDIS_URL` | Redis connection string. The all-in-one image sets this itself. |
| `MUSIC_PATH` | Where the library is, inside the container. Always `/music` in Docker. |
| `SESSION_SECRET` | Signs sessions and login tokens. At least 32 characters. |
| `SETTINGS_ENCRYPTION_KEY` | Encrypts the credentials you save in Settings. Set it once and keep it: a new key cannot read what the old one wrote. |

Generate the two secrets with `openssl rand -base64 32`.

In the all-in-one image you set neither. On first start the image creates both and stores them in `/data/secrets/`. Values you pass in as `SESSION_SECRET` or `SETTINGS_ENCRYPTION_KEY` are ignored there. This is why `/data` needs a backup: without `/data/secrets/encryption_key` the stored credentials cannot be decrypted.

With the split stack (`docker-compose.yml`), set both in a `.env` file next to the Compose file. Kima refuses to start without `SETTINGS_ENCRYPTION_KEY` (or with the placeholder `default-encryption-key-change-me`). The older name `ENCRYPTION_KEY` is still read when `SETTINGS_ENCRYPTION_KEY` is unset. Do not change it on an install that already has saved credentials: they could not be read again.

### Common options

| Variable | Default | What it does |
| --- | --- | --- |
| `KIMA_CALLBACK_URL` | `http://host.docker.internal:3030` (all-in-one), `http://backend:3006` (split stack) | The address Lidarr uses to call Kima. Lidarr resolves it, not Kima. See [integrations.md](integrations.md#lidarr). |
| `ALLOWED_ORIGINS` | unset | Comma-separated list of origins allowed to call the API from a browser. Unset means any origin; login still protects the API. The split stack's Compose file sets it to `http://localhost:3000,http://localhost:3030` unless you override it. |
| `SECURE_COOKIES` | `false` | Set to `true` when Kima is served over HTTPS, so the session cookie is only sent over HTTPS. |
| `LOG_LEVEL` | `warn` in production (the Compose files set `info`), `debug` otherwise | One of `debug`, `info`, `warn`, `error`, `silent`, in any case. Any other value logs at the default with a warning. |
| `TZ` | `UTC` | The server's time zone, as an IANA name such as `America/Chicago` or `Europe/London`. The daily mixes and Discover Weekly roll over at midnight in this zone, and Discover Weekly makes the new week's playlist on Monday at 05:00 here. |
| `TRANSCODE_CACHE_MAX_GB` | `10` | Size limit for cached transcoded audio. |
| `MUSICBRAINZ_BASE_URL` | `https://musicbrainz.org/ws/2` | Point Kima at your own MusicBrainz mirror. |
| `ACOUSTID_CLIENT_KEY` | a shared key | Your own AcoustID key, if you want to lift the shared key's rate limit. Also settable in Settings under Artwork. |
| `DISABLE_CLAP` | unset | Set to `true` or `1` to stop the vibe analyzer from starting in the all-in-one image. Without it there are no sound vectors, so the vibe features do not work. The container health check then stops expecting it. |
| `ACOUSTID_DISABLED` | unset | Set to `true` to turn off AcoustID fingerprint identification, as if the fingerprinting program AcoustID uses (`fpcalc`) were not installed. |
| `DATABASE_POOL_SIZE` | `20` | The most database connections the API server keeps open. `DATABASE_POOL_TIMEOUT` (default `30`) is how many seconds a request waits for one. |
| `ADMIN_RESET_PASSWORD` | unset | Set it and restart to reset the password of one administrator account (with several, Kima picks one). It must be at least 6 characters; a shorter one is refused with a line in the log and the password stays as it was. Remove it afterwards, or the password resets again on every start. The reset signs that account out everywhere. |
| `RECONCILE_MODE` | `delete` | What the scan does with tracks whose files are gone, so the library follows the disk. `delete` (default) retires tracks **confirmed gone by two consecutive scans**: the first scan flags, the next scan that still cannot find the file deletes the track and everything hanging off it (plays, likes, playlist items, stages, embeddings), and `RemovalLog` records what left. Admins can read it at `GET /api/library/removals`. There is no time limit: if a mount drops mid-scan, the tracks are flagged, the files are found again on the next scan, and nothing is lost. A track replaced by another copy of the same song on the same album (same disc, track number and title) hands its plays, likes, playlist places and bookmarks to that copy first. An empty music folder marks nothing missing. `flag` only flags them and never deletes anything. Any other value stops Kima from starting. |
| mass-missing guard | on | If ten or more tracks AND more than 10% of the library are absent at once, nothing is retired in that scan. That pattern is a dropped mount or a failing sync, not you cleaning up. The scan logs why nothing was retired. |

### Docker Compose helpers

`docker-compose.prod.yml` reads these from your shell or a `.env` file:

| Variable | Default | What it does |
| --- | --- | --- |
| `MUSIC_PATH` | `/path/to/your/music` | The folder on the host to mount at `/music`. |
| `PORT` | `3030` | The port on the host. |
| `VERSION` | `latest` | The image tag. |
| `DOCKERHUB_USERNAME` | `chevron7locked` | The image namespace. |

### Audio analysis (split stack)

These are read by `docker-compose.yml`. In the all-in-one image the analyzers use the image's own settings, and you change worker counts in Settings, under Library > Performance.

| Variable | Default | What it does |
| --- | --- | --- |
| `AUDIO_ANALYSIS_WORKERS` | `2` | Audio analysis workers, until you set a number in Settings. Each needs about 1 to 1.5 GB of memory, up to 2 to 3 GB at peak. |
| `AUDIO_ANALYSIS_THREADS_PER_WORKER` | `1` | Threads per analysis worker. |
| `AUDIO_BRPOP_TIMEOUT` | `30` | Seconds the analyzer waits for work before checking again. |
| `AUDIO_MODEL_IDLE_TIMEOUT` | `300` | Seconds before an idle analyzer unloads its models. `0` keeps them loaded. |
| `CLAP_WORKERS` | `2` | Vibe embedding workers. |
| `CLAP_THREADS_PER_WORKER` | `1` | Threads per vibe embedding worker. |
| `CLAP_MODEL_IDLE_TIMEOUT` | `300` | Seconds before an idle vibe analyzer unloads its model. |

Audio analysis reads the middle 90 seconds of each song, or the whole song when it is shorter. The vibe analyzer takes five 10-second samples spread across the song and averages them into one sound vector.

### Public vibe feed

Off unless you turn it on. When it is on, one user's library map and live listening are served at `/api/public/vibe` to a server you name, and every request must carry a bearer token.

| Variable | What it is |
| --- | --- |
| `KIMA_PUBLIC_VIBE` | `true` turns the feed on. |
| `KIMA_PUBLIC_VIBE_TOKEN` | The bearer token. At least 32 characters; `openssl rand -hex 32` makes one. |
| `KIMA_PUBLIC_VIBE_USER` | The username whose library and listening are shared. |

If the token or the user is missing, the routes stay off and the log says why.

## Reaching Kima from outside your network

Put a reverse proxy with HTTPS in front of port 3030, and set `SECURE_COOKIES=true`. The browser talks to the web app on 3030, which passes `/api` requests to the API server, so one address is enough.

If you restrict origins, list every address people use to open Kima:

```env
ALLOWED_ORIGINS=http://localhost:3030,https://kima.example.com
```

With the split stack you can also build the web app with `NEXT_PUBLIC_API_URL` set, so the browser calls an API address directly. Leave it empty unless you need that. It is fixed when the web app is built.

## Ports

| Port | What | Where |
| --- | --- | --- |
| 3030 | Web app. The only port you publish. | All setups |
| 3006 | API server | Inside the all-in-one image; published by the split stack |
| 5432 | Postgres | Inside the all-in-one image; published by the split stack on this machine only (`127.0.0.1`) |
| 6379 | Redis | Inside the all-in-one image; published by the split stack on this machine only (`127.0.0.1`) |
| 5455, 6390 | Postgres and Redis for development | `docker-compose.dev.yml` |

## Storage paths

| Path in the image | What it holds |
| --- | --- |
| `/music` | Your library |
| `/data/postgres` | The database |
| `/data/redis` | Redis data |
| `/data/secrets` | The generated session secret and encryption key |
| `/data/cache` | Cover art and transcoded audio |
