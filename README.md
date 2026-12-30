# api.video.xwu.us

Backend API for **uTube** (frontend: [`video.xwu.us`](../video.xwu.us)). It proxies YouTube search, metadata and video streaming.

## Stack

- Node.js >= 24 running TypeScript directly (native type stripping, no build step)
- [Express 5](https://expressjs.com) + `cors`
- [googleapis](https://github.com/googleapis/google-api-nodejs-client) for YouTube Data API search
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) CLI for video info, format selection and media URLs

## Requirements

- Node.js >= 24
- [pnpm](https://pnpm.io)
- `yt-dlp` available on `PATH` (or set `YT_DLP_PATH`)

## Development

```sh
pnpm install
cp .env.example .env   # fill in YOUTUBE_API_KEY, keep NODE_ENV=development
pnpm dev
```

The API listens on <http://localhost:4000>. In development it allows CORS from `http://localhost:5173` (Vite) and `http://localhost:3000`.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `YOUTUBE_API_KEY` | — | Required for `/yt/search` (YouTube Data API v3 key) |
| `NODE_ENV` | `production` | `development` enables localhost CORS origins |
| `PORT` | `4000` | Server port |
| `YT_DLP_PATH` | `yt-dlp` | Path to the yt-dlp binary |
| `INFO_CACHE_TTL_MS` | `900000` | In-memory cache TTL for extracted video info/URLs |
| `INFO_CACHE_MAX_ENTRIES` | `500` | Maximum cached video resolutions |
| `CORS_ORIGINS` | — | Extra comma-separated allowed origins |
| `TRUST_PROXY` | — | Number of trusted reverse-proxy hops used for client IP detection |

## Endpoints

API routes are prefixed with `/yt`; `/health` is mounted at the root.

| Endpoint | Description |
| --- | --- |
| `GET /health` | Health check (`{ "status": "ok" }`) |
| `GET /yt/search?q=&pageToken=` | Search videos → `{ items: [{ videoId, title, thumbnail, channelTitle, publishedAt, viewCount, duration, liveBroadcastContent }], nextPageToken? }` (9 per page). Enriches results with one `videos.list` call. |
| `GET /yt/info?v=` | Video metadata → `{ id, title, thumbnail, duration, author, channel, isLive }` |
| `GET /yt/resolve?v=` | Metadata, playable format, and caption tracks together → `{ info, format, captions }`; `format` is `null` when only metadata could be extracted |
| `GET /yt/format?v=` | Selected playable format → `{ formatId, ext, mimeType, width, height }` |
| `GET /yt/watch?v=` | Streams the selected combined audio/video format; supports `Range` requests |
| `GET /yt/captions?v=&track=` | Proxies a WebVTT caption track identified by `id` from `/yt/resolve` |
| `GET /yt/thumbnail?url=` | Proxies YouTube thumbnail images (only `i.ytimg.com`, `img.youtube.com`, `i9.ytimg.com`, `yt3.ggpht.com`); returns `404` if the upstream image fails |

`v` must be an 11-character YouTube video ID. Errors are returned as `{ "error": "..." }` with status `400` (bad input), `404` (video or captions not found), `422` (not playable), `429` (rate limited), `502` (upstream failure), or `503` (busy/unconfigured).

Media URLs extracted by yt-dlp expire; they are cached for `INFO_CACHE_TTL_MS` and re-extracted automatically if an upstream request returns 403/410. Failed lookups and videos without a playable format are cached briefly, extraction concurrency is bounded, and routes are rate-limited per client IP.

## Scripts

| Command | Description |
| --- | --- |
| `pnpm dev` | Start with `node --watch` and load `.env` |
| `pnpm start` | Start the server (production) |
| `pnpm serve` | Alias of `pnpm start`, used by Render's start command |
| `pnpm build` | Type-check the sources (`tsc --noEmit`; there is no emit step) |
| `pnpm typecheck` | Run `tsc --noEmit` |

## Docker

The `Dockerfile` uses `node:24-alpine`, installs `yt-dlp` via `apk`, installs production dependencies, and runs `node src/index.ts`. Pass secrets as runtime environment variables (for example `YOUTUBE_API_KEY`); `.env` is excluded from the image.
