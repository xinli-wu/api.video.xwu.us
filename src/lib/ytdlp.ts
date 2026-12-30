import { spawn, spawnSync } from 'node:child_process';
import { config } from '../config.ts';
import { ApiError, YtDlpError } from '../errors.ts';
import { ensureYtDlpBinary } from './ytDlpBinary.ts';

export interface VideoInfo {
  id: string;
  title: string;
  thumbnail: string;
  duration: number;
  author: string;
  channel: string;
  isLive: boolean;
}

export interface PlayableFormat {
  formatId: string;
  ext: string;
  mimeType: string;
  url: string;
  httpHeaders: Record<string, string>;
  width?: number;
  height?: number;
  filesize?: number;
}

export interface CaptionTrack {
  id: string;
  language: string;
  label: string;
  kind: 'manual' | 'auto';
}

export interface ResolvedVideo {
  info: VideoInfo;
  format: PlayableFormat | null;
  captions: CaptionTrack[];
  captionSources: Record<string, string>;
}

interface RawFormat {
  format_id?: string;
  url?: string;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  protocol?: string;
  width?: number;
  height?: number;
  tbr?: number;
  filesize?: number;
  filesize_approx?: number;
  http_headers?: Record<string, string>;
}

interface RawCaptionTrack {
  ext?: string;
  url?: string;
  name?: string;
}

interface RawInfo {
  id?: string;
  title?: string;
  thumbnail?: string;
  thumbnails?: Array<{ url?: string }>;
  duration?: number;
  channel?: string;
  uploader?: string;
  is_live?: boolean;
  live_status?: string;
  formats?: RawFormat[];
  subtitles?: Record<string, RawCaptionTrack[]>;
  automatic_captions?: Record<string, RawCaptionTrack[]>;
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const EXTRACTION_TIMEOUT_MS = 60_000;
const MAX_STDOUT_BYTES = 5 * 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;
const MAX_CONCURRENT_EXTRACTIONS = 4;
const MAX_QUEUED_EXTRACTIONS = 32;
const MAX_EXTRACTION_QUEUE_WAIT_MS = 20_000;
const MAX_MANUAL_CAPTION_TRACKS = 20;
const MAX_AUTO_CAPTION_TRACKS = 12;
const NEGATIVE_CACHE_TTL_MS = Math.min(config.infoCacheTtlMs, 60_000);

export function isValidVideoId(value: unknown): value is string {
  return typeof value === 'string' && VIDEO_ID_RE.test(value);
}

export function parseVideoId(value: unknown): string {
  if (!isValidVideoId(value)) {
    throw new ApiError(400, 'video does not exist');
  }
  return value;
}

interface YtDlpInvocation {
  executable: string;
  extraArgs: string[];
}

const supportsJsRuntimes = (executable: string): boolean => {
  try {
    const result = spawnSync(executable, ['--help'], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) return false;
    return (result.stdout ?? '').includes('--js-runtimes');
  } catch {
    return false;
  }
};

const buildExtraArgs = (supportsJsRuntime: boolean): string[] => [
  ...(supportsJsRuntime ? ['--js-runtimes', `node:${process.execPath}`] : []),
  '-4',
  '--extractor-args',
  `youtube:player_client=${config.ytDlpPlayerClients}`,
];

let invocationPromise: Promise<YtDlpInvocation> | undefined;

const getYtDlpInvocation = (): Promise<YtDlpInvocation> => {
  if (!invocationPromise) {
    invocationPromise = ensureYtDlpBinary()
      .then(({ path }) => ({
        executable: path,
        extraArgs: buildExtraArgs(supportsJsRuntimes(path)),
      }))
      .catch((error) => {
        invocationPromise = undefined;
        throw error;
      });
  }
  return invocationPromise;
};

const runYtDlpJson = async (videoId: string): Promise<RawInfo> => {
  let invocation: YtDlpInvocation;
  try {
    invocation = await getYtDlpInvocation();
  } catch (error) {
    throw new YtDlpError(
      'failed',
      `Failed to prepare yt-dlp: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const { executable, extraArgs } = invocation;

  return new Promise((resolve, reject) => {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const args = [...extraArgs, '-J', '--no-playlist', '--no-warnings', url];
    const child = spawn(executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: EXTRACTION_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });

    let stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let stdoutExceeded = false;
    let settled = false;

    const fail = (error: YtDlpError) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const succeed = (value: RawInfo) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutExceeded) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        stdoutExceeded = true;
        stdoutChunks = [];
        child.kill('SIGKILL');
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length >= MAX_STDERR_CHARS) return;
      stderr += chunk.toString('utf8').slice(0, MAX_STDERR_CHARS - stderr.length);
    });

    child.on('error', (error) => {
      fail(new YtDlpError('failed', `Failed to run yt-dlp (${executable}): ${error.message}`));
    });

    child.on('close', (code) => {
      if (stdoutExceeded) {
        fail(new YtDlpError('failed', 'yt-dlp output exceeded the size limit'));
        return;
      }
      if (code !== 0) {
        fail(classifyError(stderr, code));
        return;
      }
      try {
        succeed(JSON.parse(Buffer.concat(stdoutChunks).toString('utf8')) as RawInfo);
      } catch {
        fail(new YtDlpError('failed', 'Failed to parse yt-dlp output'));
      }
    });
  });
};

const classifyError = (stderr: string, code: number | null): YtDlpError => {
  const firstError = stderr
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('ERROR:')) ?? '';

  if (/video unavailable|private video|this video is unavailable|video not found|incomplete youtube id|removed by the uploader|terminated/i.test(firstError)) {
    return new YtDlpError('not_found', 'video does not exist');
  }
  if (/requested format is not available|only images are available|age-restricted|members-only|not available in your country|live event/i.test(firstError)) {
    return new YtDlpError('unavailable', 'Video found, but not available to watch');
  }
  const detail = firstError.replace(/^ERROR:\s*/, '') || `yt-dlp exited with code ${code}`;
  return new YtDlpError('failed', detail);
};

const mimeTypeForExt = (ext: string): string => {
  switch (ext) {
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case '3gp':
      return 'video/3gpp';
    case 'mov':
      return 'video/quicktime';
    default:
      return `video/${ext}`;
  }
};

const pickPlayableFormat = (formats: RawFormat[]): PlayableFormat | null => {
  const candidates = formats.flatMap((f): PlayableFormat[] => {
    if (!f.format_id || !f.url || !f.ext) return [];
    if (f.protocol !== 'https' && f.protocol !== 'http') return [];
    if (!f.vcodec || f.vcodec === 'none' || !f.acodec || f.acodec === 'none') return [];
    return [{
      formatId: f.format_id,
      ext: f.ext,
      mimeType: mimeTypeForExt(f.ext),
      url: f.url,
      httpHeaders: f.http_headers ?? {},
      width: f.width,
      height: f.height,
      filesize: f.filesize ?? f.filesize_approx,
    }];
  });

  candidates.sort((a, b) =>
    (b.height ?? 0) - (a.height ?? 0)
    || Number(b.ext === 'mp4') - Number(a.ext === 'mp4')
    || (b.filesize ?? 0) - (a.filesize ?? 0));

  return candidates[0] ?? null;
};

export const normalizeCaptionTracks = (
  raw: RawInfo,
): { captions: CaptionTrack[]; captionSources: Record<string, string> } => {
  const captions: CaptionTrack[] = [];
  const captionSources: Record<string, string> = {};
  const seen = new Set<string>();

  const addTracks = (
    entries: Record<string, RawCaptionTrack[]> | undefined,
    kind: CaptionTrack['kind'],
    translatedAutoOnlyFilter: boolean,
  ): number => {
    if (!entries) return 0;
    let added = 0;
    const limit = kind === 'auto' ? MAX_AUTO_CAPTION_TRACKS : MAX_MANUAL_CAPTION_TRACKS;
    for (const [language, candidates] of Object.entries(entries)) {
      if (added >= limit) break;
      const id = `${kind}:${language}`;
      if (seen.has(id)) continue;
      const vtt = candidates.find(
        (track) => track.ext === 'vtt' && typeof track.url === 'string' && track.url.length > 0,
      );
      if (!vtt?.url) continue;
      if (translatedAutoOnlyFilter && /auto-generated from/i.test(vtt.name ?? '')) continue;

      const sourceName = vtt.name?.trim();
      let label = sourceName || language;
      if (kind === 'auto' && !/auto-generated/i.test(label)) {
        label = `${label} (auto-generated)`;
      }

      seen.add(id);
      captions.push({ id, language, label, kind });
      captionSources[id] = vtt.url;
      added += 1;
    }
    return added;
  };

  addTracks(raw.subtitles, 'manual', false);
  const autoAdded = addTracks(raw.automatic_captions, 'auto', true);
  if (autoAdded === 0) {
    addTracks(raw.automatic_captions, 'auto', false);
  }

  return { captions, captionSources };
};

const toResolvedVideo = (videoId: string, raw: RawInfo): ResolvedVideo => {
  const format = pickPlayableFormat(raw.formats ?? []);
  const thumbnail = raw.thumbnail
    ?? raw.thumbnails?.at(-1)?.url
    ?? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  const channel = raw.channel ?? raw.uploader ?? '';
  const { captions, captionSources } = normalizeCaptionTracks(raw);

  return {
    info: {
      id: raw.id ?? videoId,
      title: raw.title ?? '',
      thumbnail,
      duration: raw.duration ?? 0,
      author: channel,
      channel,
      isLive: raw.is_live === true || raw.live_status === 'is_live',
    },
    format,
    captions,
    captionSources,
  };
};

interface CacheEntry {
  value?: ResolvedVideo;
  error?: YtDlpError;
  expiresAt: number;
}

interface SlotWaiter {
  resolve: (release: () => void) => void;
  timer: NodeJS.Timeout;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ResolvedVideo>>();
const extractionWaiters: SlotWaiter[] = [];
let activeExtractions = 0;

const setCache = (videoId: string, entry: CacheEntry): void => {
  cache.delete(videoId);
  cache.set(videoId, entry);
  while (cache.size > config.infoCacheMaxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

const createRelease = (): (() => void) => {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeExtractions -= 1;
    const next = extractionWaiters.shift();
    if (next) {
      clearTimeout(next.timer);
      activeExtractions += 1;
      next.resolve(createRelease());
    }
  };
};

const acquireExtractionSlot = (): Promise<() => void> => {
  if (activeExtractions < MAX_CONCURRENT_EXTRACTIONS) {
    activeExtractions += 1;
    return Promise.resolve(createRelease());
  }
  if (extractionWaiters.length >= MAX_QUEUED_EXTRACTIONS) {
    return Promise.reject(new ApiError(503, 'Video service is busy; try again shortly'));
  }
  return new Promise((resolve, reject) => {
    const waiter: SlotWaiter = {
      resolve,
      timer: setTimeout(() => {
        const index = extractionWaiters.indexOf(waiter);
        if (index >= 0) extractionWaiters.splice(index, 1);
        reject(new ApiError(503, 'Video service is busy; try again shortly'));
      }, MAX_EXTRACTION_QUEUE_WAIT_MS),
    };
    waiter.timer.unref();
    extractionWaiters.push(waiter);
  });
};

export async function getVideoInfo(
  videoId: string,
  options: { bypassCache?: boolean } = {},
): Promise<ResolvedVideo> {
  if (!options.bypassCache) {
    const cached = cache.get(videoId);
    if (cached && cached.expiresAt > Date.now()) {
      cache.delete(videoId);
      cache.set(videoId, cached);
      if (cached.error) throw cached.error;
      if (cached.value) return cached.value;
    } else if (cached) {
      cache.delete(videoId);
    }

    const pending = inflight.get(videoId);
    if (pending) return pending;
  }

  const request = acquireExtractionSlot()
    .then(async (release) => {
      try {
        let raw: RawInfo;
        try {
          raw = await runYtDlpJson(videoId);
        } catch (error) {
          if (error instanceof YtDlpError && error.kind !== 'failed') {
            setCache(videoId, { error, expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS });
          }
          throw error;
        }

        const resolved = toResolvedVideo(videoId, raw);
        setCache(videoId, {
          value: resolved,
          expiresAt: Date.now() + (resolved.format ? config.infoCacheTtlMs : NEGATIVE_CACHE_TTL_MS),
        });
        return resolved;
      } finally {
        release();
      }
    })
    .finally(() => {
      if (inflight.get(videoId) === request) inflight.delete(videoId);
    });

  inflight.set(videoId, request);
  return request;
}

export async function getCaptionSource(
  videoId: string,
  trackId: string,
  options: { bypassCache?: boolean } = {},
): Promise<string> {
  const resolved = await getVideoInfo(videoId, options);
  const source = resolved.captionSources[trackId];
  if (!source) {
    throw new ApiError(404, 'Captions are not available for this video');
  }
  return source;
}
