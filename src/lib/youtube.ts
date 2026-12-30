import { google, type youtube_v3 } from 'googleapis';
import { config } from '../config.ts';
import { ApiError } from '../errors.ts';
import type { VideoInfo } from './ytdlp.ts';

export interface SearchResultItem {
  videoId: string;
  title: string;
  thumbnail: string;
  channelTitle: string;
  publishedAt: string;
  viewCount: number | null;
  duration: number | null;
  liveBroadcastContent: 'live' | 'upcoming' | 'none';
}

export interface SearchResponse {
  items: SearchResultItem[];
  nextPageToken?: string;
}

export interface VideoMetadata {
  info: VideoInfo;
  embeddable: boolean;
}

const youtube = google.youtube({
  version: 'v3',
  auth: config.youTubeApiKey,
});

const normalizeLiveBroadcastContent = (
  value: string | null | undefined,
): SearchResultItem['liveBroadcastContent'] =>
  value === 'live' || value === 'upcoming' ? value : 'none';

export function parseIsoDuration(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match) return null;

  const [, weeks, days, hours, minutes, seconds] = match;
  const totalSeconds =
    Number(weeks ?? 0) * 7 * 24 * 3600
    + Number(days ?? 0) * 24 * 3600
    + Number(hours ?? 0) * 3600
    + Number(minutes ?? 0) * 60
    + Number(seconds ?? 0);

  return Number.isFinite(totalSeconds) ? Math.round(totalSeconds) : null;
}

const parseViewCount = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

export async function searchVideos(q: string, pageToken?: string): Promise<SearchResponse> {
  if (!config.youTubeApiKey) {
    console.error('YOUTUBE_API_KEY is not configured');
    throw new ApiError(503, 'Search is temporarily unavailable');
  }

  let data: youtube_v3.Schema$SearchListResponse;
  try {
    ({ data } = await youtube.search.list({
      part: ['snippet'],
      maxResults: 9,
      q,
      type: ['video'],
      ...(pageToken ? { pageToken } : {}),
    }));
  } catch (error) {
    console.error('YouTube search.list failed:', error instanceof Error ? error.message : error);
    throw new ApiError(502, 'Search service is temporarily unavailable');
  }

  const baseItems = (data.items ?? []).flatMap((item) => {
    const videoId = item.id?.videoId;
    const title = item.snippet?.title;
    const thumbnail = item.snippet?.thumbnails?.high?.url
      ?? item.snippet?.thumbnails?.medium?.url
      ?? item.snippet?.thumbnails?.default?.url;
    if (!videoId || !title || !thumbnail) return [];
    return [{
      videoId,
      title,
      thumbnail,
      channelTitle: item.snippet?.channelTitle ?? '',
      publishedAt: item.snippet?.publishedAt ?? '',
      liveBroadcastContent: normalizeLiveBroadcastContent(item.snippet?.liveBroadcastContent),
    }];
  });

  const detailsById = new Map<string, {
    title?: string | null;
    thumbnail?: string | null;
    channelTitle?: string | null;
    publishedAt?: string | null;
    liveBroadcastContent?: string | null;
    duration?: string | null;
    viewCount?: string | null;
  }>();

  if (baseItems.length > 0) {
    try {
      const { data: videoData } = await youtube.videos.list({
        part: ['snippet', 'contentDetails', 'statistics'],
        id: baseItems.map((item) => item.videoId),
      });
      for (const video of videoData.items ?? []) {
        if (!video.id) continue;
        detailsById.set(video.id, {
          title: video.snippet?.title,
          thumbnail: video.snippet?.thumbnails?.high?.url
            ?? video.snippet?.thumbnails?.medium?.url
            ?? video.snippet?.thumbnails?.default?.url,
          channelTitle: video.snippet?.channelTitle,
          publishedAt: video.snippet?.publishedAt,
          liveBroadcastContent: video.snippet?.liveBroadcastContent,
          duration: video.contentDetails?.duration,
          viewCount: video.statistics?.viewCount,
        });
      }
    } catch (error) {
      // Keep the search results even if enriching them with per-video metadata fails.
      console.error('YouTube videos.list failed:', error instanceof Error ? error.message : error);
    }
  }

  const items: SearchResultItem[] = baseItems.map((item) => {
    const details = detailsById.get(item.videoId);
    return {
      videoId: item.videoId,
      title: details?.title ?? item.title,
      thumbnail: details?.thumbnail ?? item.thumbnail,
      channelTitle: details?.channelTitle ?? item.channelTitle,
      publishedAt: details?.publishedAt ?? item.publishedAt,
      viewCount: parseViewCount(details?.viewCount),
      duration: parseIsoDuration(details?.duration),
      liveBroadcastContent: normalizeLiveBroadcastContent(
        details?.liveBroadcastContent ?? item.liveBroadcastContent,
      ),
    };
  });

  return {
    items,
    ...(data.nextPageToken ? { nextPageToken: data.nextPageToken } : {}),
  };
}

export async function getVideoMetadata(videoId: string): Promise<VideoMetadata> {
  if (!config.youTubeApiKey) {
    console.error('YOUTUBE_API_KEY is not configured');
    throw new ApiError(503, 'Video metadata is temporarily unavailable');
  }

  let data: youtube_v3.Schema$VideoListResponse;
  try {
    ({ data } = await youtube.videos.list({
      part: ['snippet', 'contentDetails', 'status'],
      id: [videoId],
    }));
  } catch (error) {
    console.error('YouTube videos.list failed:', error instanceof Error ? error.message : error);
    throw new ApiError(502, 'Video metadata is temporarily unavailable');
  }

  const video = data.items?.[0];
  if (!video || video.status?.privacyStatus === 'private') {
    throw new ApiError(404, 'Video not found');
  }

  const thumbnail = video.snippet?.thumbnails?.maxres?.url
    ?? video.snippet?.thumbnails?.high?.url
    ?? video.snippet?.thumbnails?.medium?.url
    ?? video.snippet?.thumbnails?.default?.url
    ?? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  const channel = video.snippet?.channelTitle ?? '';

  return {
    info: {
      id: video.id ?? videoId,
      title: video.snippet?.title ?? '',
      thumbnail,
      duration: parseIsoDuration(video.contentDetails?.duration) ?? 0,
      author: channel,
      channel,
      isLive: video.snippet?.liveBroadcastContent === 'live',
    },
    embeddable: video.status?.embeddable !== false,
  };
}
