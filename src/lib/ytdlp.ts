import { spawn } from 'node:child_process';
import { config } from '../config.ts';
import { ApiError, YtDlpError } from '../errors.ts';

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

export interface ResolvedVideo {
  info: VideoInfo;
  format: PlayableFormat | null;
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
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const EXTRACTION_TIMEOUT_MS = 30_000;

export function isValidVideoId(value: unknown): value is string {
  return typeof value === 'string' && VIDEO_ID_RE.test(value);
}

export function parseVideoId(value: unknown): string {
  if (!isValidVideoId(value)) {
    throw new ApiError(400, 'video does not exist');
  }
  return value;
}

const runYtDlpJson = (videoId: string): Promise<RawInfo> =>
  new Promise((resolve, reject) => {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const args = ['-J', '--no-playlist', '--no-warnings', url];
    const child = spawn(config.ytDlpPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: EXTRACTION_TIMEOUT_MS,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });

    child.on('error', (error) => {
      reject(new YtDlpError('failed', `Failed to run yt-dlp (${config.ytDlpPath}): ${error.message}`));
    });

    child.on('close', (code) => {
      if (code !== 0) {
        reject(classifyError(stderr, code));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as RawInfo);
      } catch {
        reject(new YtDlpError('failed', 'Failed to parse yt-dlp output'));
      }
    });
  });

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

const toResolvedVideo = (videoId: string, raw: RawInfo): ResolvedVideo => {
  const format = pickPlayableFormat(raw.formats ?? []);
  const thumbnail = raw.thumbnail
    ?? raw.thumbnails?.at(-1)?.url
    ?? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  const channel = raw.channel ?? raw.uploader ?? '';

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
  };
};

interface CacheEntry {
  value: ResolvedVideo;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ResolvedVideo>>();

export async function getVideoInfo(videoId: string, options: { bypassCache?: boolean } = {}): Promise<ResolvedVideo> {
  const cached = cache.get(videoId);
  if (!options.bypassCache && cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const pending = inflight.get(videoId);
  if (!options.bypassCache && pending) {
    return pending;
  }

  const request = runYtDlpJson(videoId)
    .then((raw) => {
      const resolved = toResolvedVideo(videoId, raw);
      if (resolved.format) {
        cache.set(videoId, { value: resolved, expiresAt: Date.now() + config.infoCacheTtlMs });
      }
      return resolved;
    })
    .finally(() => {
      if (inflight.get(videoId) === request) inflight.delete(videoId);
    });

  inflight.set(videoId, request);
  return request;
}
