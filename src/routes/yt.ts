import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import express from 'express';
import { ApiError } from '../errors.ts';
import { searchVideos } from '../lib/youtube.ts';
import { getVideoInfo, parseVideoId, type PlayableFormat } from '../lib/ytdlp.ts';

const router = express.Router();

const ALLOWED_THUMBNAIL_HOSTS = new Set([
  'i.ytimg.com',
  'img.youtube.com',
  'i9.ytimg.com',
  'yt3.ggpht.com',
]);

router.use((req, _res, next) => {
  console.log(new Date().toISOString(), `'${req.path}'`, req.query);
  next();
});

const setCacheHeaders = (res: express.Response, maxAgeSeconds: number) => {
  res.set('Cache-Control', `public, max-age=${maxAgeSeconds}`);
};

router.get('/search', async (req, res) => {
  const q = req.query.q;
  if (typeof q !== 'string' || q.trim().length === 0) {
    throw new ApiError(400, 'query parameter q is required');
  }
  const pageToken = typeof req.query.pageToken === 'string' && req.query.pageToken.trim().length > 0
    ? req.query.pageToken.trim()
    : undefined;
  const result = await searchVideos(q, pageToken);
  setCacheHeaders(res, 3600);
  res.json(result);
});

router.get('/info', async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  const { info } = await getVideoInfo(videoId);
  setCacheHeaders(res, 3600);
  res.json(info);
});

router.get('/resolve', async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  const { info, format } = await getVideoInfo(videoId);
  setCacheHeaders(res, 3600);
  res.json({
    info,
    format: format ? {
      formatId: format.formatId,
      ext: format.ext,
      mimeType: format.mimeType,
      width: format.width,
      height: format.height,
    } : null,
  });
});

router.get('/format', async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  const { format } = await getVideoInfo(videoId);
  if (!format) {
    throw new ApiError(422, 'Video found, but not available to watch');
  }
  setCacheHeaders(res, 3600);
  res.json({
    formatId: format.formatId,
    ext: format.ext,
    mimeType: format.mimeType,
    width: format.width,
    height: format.height,
  });
});

const fetchUpstream = (format: PlayableFormat, range: string | undefined): Promise<Response> =>
  fetch(format.url, {
    headers: {
      ...format.httpHeaders,
      ...(range ? { Range: range } : {}),
    },
  });

const MEDIA_RETRY_DELAYS_MS = [1200, 800, 1500];

router.get('/watch', async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;

  let resolved = await getVideoInfo(videoId);
  if (!resolved.format) {
    throw new ApiError(422, 'Video found, but not available to watch');
  }
  let format = resolved.format;
  let upstream = await fetchUpstream(format, range);

  // Media URLs occasionally 403 briefly right after extraction, or after they expire.
  // Retry the same URL first, then re-extract and retry again.
  for (let attempt = 0; attempt < MEDIA_RETRY_DELAYS_MS.length && (upstream.status === 403 || upstream.status === 410); attempt++) {
    await upstream.body?.cancel();
    await delay(MEDIA_RETRY_DELAYS_MS[attempt] ?? 1000);
    if (attempt >= 1) {
      resolved = await getVideoInfo(videoId, { bypassCache: true });
      if (!resolved.format) {
        throw new ApiError(422, 'Video found, but not available to watch');
      }
      format = resolved.format;
    }
    upstream = await fetchUpstream(format, range);
  }

  if (upstream.status === 416) {
    res.status(416);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.set('content-range', contentRange);
    res.end();
    return;
  }
  if (!upstream.ok) {
    throw new ApiError(502, `Upstream video request failed with status ${upstream.status}`);
  }
  if (!upstream.body) {
    throw new ApiError(502, 'Upstream video response had no body');
  }

  res.status(upstream.status);
  for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(header);
    if (value) res.set(header, value);
  }
  if (!res.get('content-type')) res.set('content-type', format.mimeType);

  const body = Readable.fromWeb(upstream.body as unknown as WebReadableStream<Uint8Array>);
  res.on('close', () => {
    body.destroy();
  });

  try {
    await pipeline(body, res);
  } catch (error) {
    if (!res.writableEnded && !res.destroyed && (error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error('Streaming error:', error instanceof Error ? error.message : error);
    }
  }
});

router.get('/thumbnail', async (req, res) => {
  const url = req.query.url;
  if (typeof url !== 'string') {
    throw new ApiError(400, 'query parameter url is required');
  }

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new ApiError(400, 'invalid url');
  }

  let upstream: Response | undefined;
  try {
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (target.protocol !== 'https:' || !ALLOWED_THUMBNAIL_HOSTS.has(target.hostname)) {
        throw new ApiError(400, 'url host is not allowed');
      }
      const response = await fetch(target, { redirect: 'manual' });
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        target = new URL(location, target);
        continue;
      }
      upstream = response;
      break;
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(404, 'Thumbnail unavailable');
  }
  if (!upstream) {
    throw new ApiError(404, 'Thumbnail unavailable');
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel();
    throw new ApiError(404, 'Thumbnail unavailable');
  }

  res.status(upstream.status);
  const contentType = upstream.headers.get('content-type');
  if (contentType) res.set('content-type', contentType);
  const contentLength = upstream.headers.get('content-length');
  if (contentLength) res.set('content-length', contentLength);
  setCacheHeaders(res, 3600);

  const body = Readable.fromWeb(upstream.body as unknown as WebReadableStream<Uint8Array>);
  res.on('close', () => {
    body.destroy();
  });
  try {
    await pipeline(body, res);
  } catch (error) {
    if (!res.writableEnded && !res.destroyed && (error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error('Thumbnail streaming error:', error instanceof Error ? error.message : error);
    }
  }
});

export default router;
