# Sonolus Minimai server

A [Sonolus](https://sonolus.com) server for simai charts. It runs the [minimai](https://github.com/YarNix/sonolus-minimai-engine) engine, which plays simai charts in Sonolus, and serves a library of songs built from a folder laid out like other simai players. The folder can be on disk, or a Google Drive folder the server fetches from directly. Built on `@sonolus/express`.

Note: This project is not affiliated with the big S, four letters company.

## Features

- **Song library:** every chart in the folder becomes a level, grouped into playlists by song, with versions, categories, internal levels and aliases from community song data. Search by title, artist, chart designer, level, difficulty, version and more.
- **Files built on demand:** music, previews, covers, backgrounds and level data are built from the originals when first asked for, and can be served from a public bucket (S3 API).
- **Accounts and results:** players sign in with Sonolus, submit their plays, and get leaderboards per level, best scores (achievement, grade, DX score) and replays anyone can watch.
- **Players:** a Players screen, profiles with stats and recent replays, and a replay search by level, player and score.
- **Player rating:** each player's rating from their best 15 levels of the newest versions and best 35 of the others, as the arcade counts it, shown on their profile with the 50 levels behind it, and a ranking by rating.
- **Moderation:** roles for admins and moderators, bans, deleting and restoring replays, removing records, a search for hidden levels, levels that don't build and levels whose note counts differ from the official ones, and an activity log of what admins, moderators and the server did.
- **Administration in the app:** announcements, editing and hiding songs, archiving leaderboards, reviewed catalog updates with roll back, and a status page.
- **Web UI:** Sonolus's web interface, built and served at `/`, with a Watch button that plays a level or replay in the browser.

## Deployment

### What you need

- Node.js 22 or newer, and ffmpeg (tracks and previews are re-encoded to MP3).
- A checkout of the [minimai engine](https://github.com/YarNix/sonolus-minimai-engine), for its skins, effects and particles.
- A folder of songs: on disk, or a Google Drive folder. For Drive, a Google API key with the Drive API enabled is much faster (a shared folder can be read without one).
- For accounts and results: a Postgres database (local pglite or hosted works).
- Optional: a public bucket to serve files from.

### Install and configure

    npm install
    cp config.example.json config.json

Fill in `config.json` (see [Configuration](#configuration)). `config.json` holds secrets: keep it out of git (it is ignored) and readable by you only.

### Build the pack

    npm run pack:build -- <your minimai checkout>

This packs Minimai's skins, effects and particles from the engine checkout into `sonolus.packPath`. Build them in the engine first (see its [`minimai/resources/flat/README.md`](https://github.com/YarNix/sonolus-minimai-engine/blob/master/minimai/resources/flat/README.md)).

### Build the song data, then ingest

    npm run songs:build          # data/songs.json from the folder of songs, with song metadata and aliases
    npm run ingest               # every song: downloads the charts, builds level data, writes data/catalog.json

`songs:build` pairs each song folder with its song in the community song data and prints the folders it could not pair; fix those with a rule in `src/songdb/names.ts` or an entry in `FOLDER_OVERRIDES` (`src/songdb/match.ts`). Once the server runs, it updates the catalog itself (see [Maintenance](#maintenance)). `npm run ingest` refuses while a server answers on `port`; update a running one from the #SERVER post.

### Start it

    npm start

The server applies the database migrations at start, then listens on `port`. Add `address` in the Sonolus app.

To make yourself an admin, sign in once, then give your player the role in the database:

    update players set roles = array['admin'] where handle = '<your handle>';

(`admin.userIds` does the same by Sonolus user id, and is the only way without a database.) Roles take effect at the next request. What each role may do is `PERMISSIONS` in `src/admin/permissions.ts`.

### The web UI

    git submodule update --init
    npm run web:build

builds the web UI (the submodule `vendor/sonolus-server-web`) into `sonolusShare.publicPath`, which the server serves at `/`. Updating the web UI is moving the submodule to a newer commit. Or set `sonolusShare` to redirect browsers to `open.sonolus.com` instead, with nothing to build.

The submodule is [a fork](https://github.com/YarNix/sonolus-server-web/tree/watch) of Sonolus's web UI that adds a watch page for levels and replays, in the browser, with the player from [Next RUSH preview](https://github.com/UntitledCharts/sonolus-next-rush-preview).

With a public bucket, the watch page reads music, level data and replays from the bucket's address, so the bucket needs a CORS rule allowing `GET` and `HEAD` from the server's address. Without one, Watch can't load files from the bucket.

### Try it on the fixtures

    CONFIG=fixtures/config.json npm run ingest
    CONFIG=fixtures/config.json npm start

runs a small server on port 3100 from the songs in `fixtures/`, writing only to `fixtures/.out/` (PowerShell: `$env:CONFIG='fixtures/config.json'` first). Levels open but don't play without the real pack (above).

## Maintenance

- **Catalog updates:** set `admin.maintenanceSchedule` for a weekly or daily update. It applies by itself when its checks pass, and otherwise waits for an admin's review in the #SERVER post (`src/admin/catalogUpdate.ts`). One missed while the server was down runs 10 minutes after the next start.
- **Cleanup:** runs a minute after each start and on `admin.cleanupSchedule`, and can be triggered in the #SERVER post; the rules are in `src/db/retention.ts` and `src/results/retention.ts`. The update and the cleanup run one at a time: one due while the other runs waits for it.
- **Health:** `GET /healthz` answers 200 with the running commit, or 503 when the database or bucket fails; details are in the app's status post (`src/admin/status.ts`).
- **Activity log:** read in the app with the #LOG button.
- **Scripts and cron:** with `admin.token` set, the `/admin` routes start an update or a cleanup, reload the catalog, report status, and drain the server (no new job starts) or undrain it (`src/admin/http.ts`).
- **Stopping:** SIGINT and SIGTERM stop the server gracefully: requests in flight get up to 20 seconds to finish. A job cut off is marked interrupted in the activity log at the next start.
- **Database:** migrations in `supabase/migrations/` apply at start. Add a newer file for each change, never edit an applied one, and keep changes additive: a deploy that rolls back runs the old code against the migrated schema.
- **Backups:** back up the database, and `data/catalogs/` (the applied catalogs). The rest of `data/` can be rebuilt by an ingest.
- **Engine updates:** bump `sonolus-minimai-engine`, `npm install`, `npm test`, then release it (below). New scoring rules archive open leaderboards at the next catalog update.

## Configuration

Settings come from `config.json` in the project folder; `CONFIG=<file>` reads another one. `config.example.json` lists every key. An empty string or a missing key takes the default, and the server names every wrong key at start.

| Key | Default | |
| --- | --- | --- |
| `address` | `http://localhost:3000` | Must equal the address added in the Sonolus app |
| `port`, `host` | `3000`, all interfaces | `host: "127.0.0.1"` keeps the server local, behind a tunnel or proxy |
| `ffmpeg` | `ffmpeg` | The ffmpeg executable; without it, tracks and previews can't be built |
| `sonolus.packPath` | `./data/pack` | Minimai's skins, effects and particles (`npm run pack:build`) |
| `sonolus.engine` | `minimai-flat`, `black`, `minimai-flat`, `minimai-flat` | The engine's default `skin`, `background`, `effect` and `particle`, by name |
| `sonolusShare` | `{ "mode": "spa", "publicPath": "./data/web" }` | What browsers get at `/`: the built web UI, or `{ "mode": "redirect", "root": "<host>" }` for `open.sonolus.com/<host>` |
| `web.title`, `web.description` | `Minimai Servers`, `Play simai charts in Sonolus!` | The web UI's title and link preview |
| `data.catalog` | `./data/catalog.json` | The catalog ingest writes and the server serves |
| `data.songs`, `data.zetaraku`, `data.aliases`, `data.devSongs` | under `./data` | Ingest's inputs (`songs:build` writes the first three; `fixtures/dev-songs.txt` is a starting `devSongs` list to copy) |
| `drive.root` | the folder itself, for `folder:` | The Drive folder of songs (its id); for a folder on disk, a path inside it |
| `drive.googleApiKey` | | A Google API key for the Drive API; without it Drive's public pages are read |
| `drive.source` | `auto` | `folder:<dir>` reads the songs from a folder on disk; otherwise Drive, through its API with a key, else its public pages (`http` forces those) |
| `admin.token` | | Turns on the `/admin` HTTP routes |
| `admin.userIds` | `[]` | Sonolus user ids that are admins without a role in the database |
| `admin.maintenanceSchedule` | | The catalog update, weekly (`sun 04:00`) or daily (`04:00`), in UTC; none when unset |
| `admin.cleanupSchedule` | | The cleanup (old replays, expired sessions, unused files), in the same form; unset, it runs only a minute after each start |
| `admin.maintenanceScope` | `all` | `dev` updates only the songs in `data.devSongs` |
| `coverCdns.zetaraku` | its CDN | A cover shown until ours is built; empty to turn it off |
| `database.url` | | `postgres://...` (`?sslmode=disable` for a local server without TLS), `pglite:<dir>` or `pglite:memory`. Without it: no accounts or results |
| `database.caFile` | | The CA certificate of the database's TLS certificate |
| `resultValidation` | `log` | Plays that fail the check: `log` keeps them unranked; `enforce` refuses them. A change applies to new plays; stored ones keep their verdict |
| `limits.databaseMb`, `limits.bucketGb` | `500`, `10` | Sizes the status page warns against |
| `storage` | `{ "kind": "disk", "dir": "./data/store" }` | The working store (below): `disk`, `memory`, or `{ "kind": "s3", ... }` |
| `publicBucket` | off | The public bucket (below): `endpoint`, `accessKeyId`, `secretAccessKey`, `bucket`, `publicUrl` |

### Storage

- **The working store** (`storage`) is private to the server: the originals files are built from (copied from the folder or downloaded from Drive), every level's data (checking a play reads it), and files not yet in the public bucket. Never make it public.
- **The public bucket** (`publicBucket`, needs a database) holds only what players may download. Files are copied there the first time they are served, then served from its `publicUrl`. Never point both settings at one bucket.

## Development

    npm run typecheck
    npm run lint
    npm test

The tests need no accounts or network: storage is in memory or a temp folder, Drive is a folder of fixtures, and the database is PGlite in memory. When Docker runs, the S3 store is also tested against a throwaway [RustFS](https://rustfs.com) container. Tests that reach outside take environment variables: `TEST_DATABASE_URL` (a database they may empty), `DRIVE_LIVE=1` (with `GOOGLE_API_KEY` and `DRIVE_ROOT`), and `STORAGE_S3_*`.

A local Supabase (the CLI is a dev dependency; `supabase/config.toml` turns on the transaction pooler):

    npx supabase start -x gotrue,realtime,storage-api,imgproxy,mailpit,postgrest,edge-runtime,logflare,vector
    "database": { "url": "postgresql://postgres.pooler-dev:postgres@127.0.0.1:54329/postgres?sslmode=disable" }

The simai parser, level builder and scoring rules come from the engine's npm package; `src/converter/index.ts` only adapts it.

### Releasing and deploying

    tools/release.sh patch --push        # or minor, major, or a version: 1.4.0

bumps the version, commits and tags it `v<version>`, and pushes. A pushed `v*` tag runs the Deploy workflow: the checks, then `tools/deploy.sh` on the server over SSH, which drains the server, checks out the commit, restarts `minimai.service` and rolls back if `/healthz` doesn't answer with the new commit. Once it's up, the deploy rebuilds the web UI if the submodule, the build tools or the dependencies changed (a failed build keeps the one before). The script's header lists its options; it needs `admin.token`. The pack isn't deployed.

The workflow reads these secrets from a `production` environment: `DEPLOY_SSH_TARGET` (`user@host`) and `DEPLOY_KEY` (a key the server lets run only `tools/deploy.sh`). `tools/deploy-ssh.pub` is the server's host key.

Cloudflare (optional). If `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` is set, the workflow connects to SSH through a Cloudflare tunnel. Otherwise, it connects to `DEPLOY_SSH_TARGET` directly.

## Thanks

- AstroDX for the chart library
- [@zetaraku](https://github.com/zetaraku) of [arcade-songs](https://github.com/zetaraku/arcade-songs) for the song metadata
- [@trustytrojan](https://github.com/trustytrojan) of [adx-convert-db](https://github.com/trustytrojan/adx-convert-db) for the mapping between AstroDX and zetaraku's song database
- @Lomo and the [GCM bot](https://github.com/lomotos10/GCM-bot) community for the song alias names
