import { google } from 'googleapis';
import { config } from '../config.ts';
import { ApiError } from '../errors.ts';

export interface SearchResultItem {
  videoId: string;
  title: string;
  thumbnail: string;
}

const youtube = google.youtube({
  version: 'v3',
  auth: config.youTubeApiKey,
});

export async function searchVideos(q: string): Promise<SearchResultItem[]> {
  if (!config.youTubeApiKey) {
    throw new ApiError(500, 'YOUTUBE_API_KEY is not configured');
  }

  const { data } = await youtube.search.list({
    part: ['snippet'],
    maxResults: 9,
    q,
    type: ['video'],
  });

  return (data.items ?? []).flatMap((item) => {
    const videoId = item.id?.videoId;
    const title = item.snippet?.title;
    const thumbnail = item.snippet?.thumbnails?.medium?.url;
    if (!videoId || !title || !thumbnail) return [];
    return [{ videoId, title, thumbnail }];
  });
}
