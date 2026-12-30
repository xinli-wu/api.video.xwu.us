import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import express from 'express';
import { ApiError, YtDlpError } from '../errors.ts';
import { createRateLimit } from '../lib/rateLimit.ts';
import {
  cancelResponseBody,
  fetchWithHeadersTimeout,
  type UpstreamFetch,
} from '../lib/upstreamFetch.ts';
import { getVideoMetadata, searchVideos } from '../lib/youtube.ts';
import { getCaptionSource, getVideoInfo, parseVideoId, type PlayableFormat } from '../lib/ytdlp.ts';

const router = express.Router();

const MINUTE_MS = 60_000;
const generalLimiter = createRateLimit({ windowMs: 5 * MINUTE_MS, max: 300 });
const searchLimiter = createRateLimit({
  windowMs: 5 * MINUTE_MS,
  max: 60,
  message: 'Too many searches; try again later',
});
const mediaLimiter = createRateLimit({
  windowMs: 5 * MINUTE_MS,
  max: 150,
  message: 'Too many video requests; try again later',
});

const ALLOWED_THUMBNAIL_HOSTS = new Set([
  'i.ytimg.com',
  'img.youtube.com',
  'i9.ytimg.com',
  'yt3.ggpht.com',
]);

const MEDIA_RETRY_DELAYS_MS = [1200, 800, 1500];
const MEDIA_HEADERS_TIMEOUT_MS = 15_000;
const THUMBNAIL_HEADERS_TIMEOUT_MS = 10_000;
const THUMBNAIL_BODY_TIMEOUT_MS = 15_000;
const CAPTION_HEADERS_TIMEOUT_MS = 15_000;
const CAPTION_BODY_TIMEOUT_MS = 20_000;

router.use((req, res, next) => {
  const startedAt = Date.now();
  res.on('finish', () => {
    const path = `${req.baseUrl}${req.path}`;
    console.log(new Date().toISOString(), req.method, path, res.statusCode, `${Date.now() - startedAt}ms`);
  });
  next();
});
router.use(generalLimiter);

const setCacheHeaders = (
  res: express.Response,
  maxAgeSeconds: number,
  visibility: 'public' | 'private' = 'public',
) => {
  res.set('Cache-Control', `${visibility}, max-age=${maxAgeSeconds}`);
};

const createClientAbortController = (res: express.Response): AbortController => {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller;
};

const isExpectedStreamClose = (error: unknown, res: express.Response, signal: AbortSignal): boolean =>
  res.writableEnded
  || res.destroyed
  || signal.aborted
  || (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE';

const logStreamingError = (label: string, error: unknown, res: express.Response, signal: AbortSignal): void => {
  if (!isExpectedStreamClose(error, res, signal)) {
    console.error(label, error instanceof Error ? error.message : error);
  }
};

router.get('/search', searchLimiter, async (req, res) => {
  const q = req.query.q;
  if (typeof q !== 'string' || q.trim().length === 0) {
    throw new ApiError(400, 'query parameter q is required');
  }
  const pageToken = typeof req.query.pageToken === 'string' && req.query.pageToken.trim().length > 0
    ? req.query.pageToken.trim()
    : undefined;
  const result = await searchVideos(q, pageToken);
  setCacheHeaders(res, 3600, 'private');
  res.json(result);
});

router.get('/info', mediaLimiter, async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  let info;
  try {
    ({ info } = await getVideoInfo(videoId));
  } catch (error) {
    if (!(error instanceof YtDlpError) || error.kind !== 'failed') throw error;
    ({ info } = await getVideoMetadata(videoId));
  }
  setCacheHeaders(res, 3600);
  res.json(info);
});

const formatPayload = (format: PlayableFormat) => ({
  formatId: format.formatId,
  ext: format.ext,
  mimeType: format.mimeType,
  width: format.width,
  height: format.height,
});

router.get('/resolve', mediaLimiter, async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  let resolved: Awaited<ReturnType<typeof getVideoInfo>> | undefined;
  try {
    resolved = await getVideoInfo(videoId);
  } catch (error) {
    if (!(error instanceof YtDlpError) || error.kind !== 'failed') throw error;
  }

  if (resolved?.format) {
    setCacheHeaders(res, 3600);
    res.json({
      info: resolved.info,
      format: formatPayload(resolved.format),
      captions: resolved.captions,
      playback: 'native',
    });
    return;
  }

  // When YouTube blocks server-side extraction (common on datacenter IPs), fall back
  // to metadata from the YouTube Data API and play via the privacy-enhanced embed.
  try {
    const { info, embeddable } = await getVideoMetadata(videoId);
    if (embeddable) {
      setCacheHeaders(res, 3600);
      res.json({
        info: resolved?.info ?? info,
        format: null,
        captions: resolved?.captions ?? [],
        playback: 'embed',
      });
      return;
    }
  } catch (error) {
    if (!resolved) throw error;
    console.error('Video metadata fallback failed:', error instanceof Error ? error.message : error);
  }

  if (resolved) {
    setCacheHeaders(res, 3600);
    res.json({
      info: resolved.info,
      format: null,
      captions: resolved.captions,
    });
    return;
  }
  throw new ApiError(422, 'Video found, but not available to watch');
});

router.get('/format', mediaLimiter, async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  const { format } = await getVideoInfo(videoId);
  if (!format) {
    throw new ApiError(422, 'Video found, but not available to watch');
  }
  setCacheHeaders(res, 3600);
  res.json(formatPayload(format));
});

const fetchMedia = async (
  format: PlayableFormat,
  range: string | undefined,
  signal: AbortSignal,
): Promise<UpstreamFetch | undefined> => {
  try {
    return await fetchWithHeadersTimeout(
      format.url,
      {
        headers: {
          ...format.httpHeaders,
          ...(range ? { Range: range } : {}),
        },
      },
      signal,
      MEDIA_HEADERS_TIMEOUT_MS,
    );
  } catch (error) {
    if (signal.aborted) return undefined;
    console.error('Video upstream request failed:', error instanceof Error ? error.message : error);
    throw new ApiError(502, 'Video stream is temporarily unavailable');
  }
};

const waitForRetry = async (ms: number, signal: AbortSignal): Promise<boolean> => {
  try {
    await delay(ms, undefined, { signal });
    return true;
  } catch {
    if (signal.aborted) return false;
    throw new ApiError(502, 'Video stream is temporarily unavailable');
  }
};

router.get('/watch', mediaLimiter, async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const client = createClientAbortController(res);

  let resolved = await getVideoInfo(videoId);
  if (!resolved.format) {
    throw new ApiError(422, 'Video found, but not available to watch');
  }
  let format = resolved.format;
  let active = await fetchMedia(format, range, client.signal);
  if (!active) return;

  // Media URLs occasionally 403 briefly right after extraction, or after they expire.
  // Retry the same URL first, then re-extract and retry.
  for (
    let attempt = 0;
    attempt < MEDIA_RETRY_DELAYS_MS.length
      && (active.response.status === 403 || active.response.status === 410);
    attempt += 1
  ) {
    await cancelResponseBody(active.response);
    active.cleanup();

    if (!await waitForRetry(MEDIA_RETRY_DELAYS_MS[attempt] ?? 1000, client.signal)) return;

    if (attempt >= 1) {
      resolved = await getVideoInfo(videoId, { bypassCache: true });
      if (!resolved.format) {
        if (client.signal.aborted) return;
        throw new ApiError(422, 'Video found, but not available to watch');
      }
      format = resolved.format;
    }

    const next = await fetchMedia(format, range, client.signal);
    if (!next) return;
    active = next;
  }

  if (client.signal.aborted) {
    await cancelResponseBody(active.response);
    active.cleanup();
    return;
  }

  const upstream = active.response;
  if (upstream.status === 416) {
    await cancelResponseBody(upstream);
    active.cleanup();
    res.status(416);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.set('content-range', contentRange);
    res.end();
    return;
  }
  if (!upstream.ok) {
    await cancelResponseBody(upstream);
    active.cleanup();
    throw new ApiError(502, 'Video stream is temporarily unavailable');
  }
  if (!upstream.body) {
    active.cleanup();
    throw new ApiError(502, 'Video stream is temporarily unavailable');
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
    logStreamingError('Streaming error:', error, res, client.signal);
  } finally {
    active.cleanup();
  }
});

router.get('/captions', mediaLimiter, async (req, res) => {
  const videoId = parseVideoId(req.query.v);
  const trackId = typeof req.query.track === 'string' ? req.query.track.trim() : '';
  if (!trackId || trackId.length > 120) {
    throw new ApiError(400, 'query parameter track is required');
  }

  const client = createClientAbortController(res);
  const fetchCaption = async (url: string): Promise<UpstreamFetch | undefined> => {
    try {
      return await fetchWithHeadersTimeout(
        url,
        { redirect: 'follow' },
        client.signal,
        CAPTION_HEADERS_TIMEOUT_MS,
        CAPTION_BODY_TIMEOUT_MS,
      );
    } catch (error) {
      if (client.signal.aborted) return undefined;
      console.error('Caption upstream request failed:', error instanceof Error ? error.message : error);
      throw new ApiError(502, 'Captions are temporarily unavailable');
    }
  };

  let sourceUrl = await getCaptionSource(videoId, trackId);
  let active = await fetchCaption(sourceUrl);
  if (!active) return;

  if (active.response.status === 403 || active.response.status === 410) {
    await cancelResponseBody(active.response);
    active.cleanup();
    sourceUrl = await getCaptionSource(videoId, trackId, { bypassCache: true });
    active = await fetchCaption(sourceUrl);
    if (!active) return;
  }

  if (client.signal.aborted) {
    await cancelResponseBody(active.response);
    active.cleanup();
    return;
  }

  const upstream = active.response;
  if (!upstream.ok || !upstream.body) {
    await cancelResponseBody(upstream);
    active.cleanup();
    throw new ApiError(404, 'Captions are not available for this video');
  }

  res.status(200);
  res.set('content-type', 'text/vtt; charset=utf-8');
  setCacheHeaders(res, 3600);

  const body = Readable.fromWeb(upstream.body as unknown as WebReadableStream<Uint8Array>);
  res.on('close', () => {
    body.destroy();
  });
  try {
    await pipeline(body, res);
  } catch (error) {
    logStreamingError('Caption streaming error:', error, res, client.signal);
  } finally {
    active.cleanup();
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

  const client = createClientAbortController(res);
  let active: UpstreamFetch | undefined;
  try {
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      if (target.protocol !== 'https:' || !ALLOWED_THUMBNAIL_HOSTS.has(target.hostname)) {
        throw new ApiError(400, 'url host is not allowed');
      }
      const attempt = await fetchWithHeadersTimeout(
        target,
        { redirect: 'manual' },
        client.signal,
        THUMBNAIL_HEADERS_TIMEOUT_MS,
        THUMBNAIL_BODY_TIMEOUT_MS,
      );
      const response = attempt.response;
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await cancelResponseBody(response);
        attempt.cleanup();
        target = new URL(location, target);
        continue;
      }
      active = attempt;
      break;
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (client.signal.aborted) return;
    throw new ApiError(404, 'Thumbnail unavailable');
  }
  if (!active) {
    throw new ApiError(404, 'Thumbnail unavailable');
  }
  if (client.signal.aborted) {
    await cancelResponseBody(active.response);
    active.cleanup();
    return;
  }

  const upstream = active.response;
  if (!upstream.ok || !upstream.body) {
    await cancelResponseBody(upstream);
    active.cleanup();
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
    logStreamingError('Thumbnail streaming error:', error, res, client.signal);
  } finally {
    active.cleanup();
  }
});

export default router;
