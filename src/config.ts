export interface Config {
  port: number;
  nodeEnv: string;
  youTubeApiKey: string | undefined;
  corsOrigins: string[];
  ytDlpPath: string | undefined;
  ytDlpPlayerClients: string;
  infoCacheTtlMs: number;
  infoCacheMaxEntries: number;
  trustProxy: number | false;
}

const DEFAULT_CORS_ORIGINS = ['https://video.xwu.us', 'https://utube.xwu.us'];

const parseCorsOrigins = (nodeEnv: string): string[] => {
  const extra = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const devOrigins = nodeEnv === 'development'
    ? ['http://localhost:5173', 'http://localhost:3000']
    : [];

  return [...new Set([...DEFAULT_CORS_ORIGINS, ...devOrigins, ...extra])];
};

const parsePositiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseTrustProxy = (value: string | undefined): number | false => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : false;
};

const nodeEnv = process.env.NODE_ENV ?? 'production';
const DEFAULT_YT_DLP_PLAYER_CLIENTS = 'default,web_embedded,tv_downgraded,android_vr,mweb';

export const config: Config = {
  port: parsePositiveInt(process.env.PORT, 4000),
  nodeEnv,
  youTubeApiKey: process.env.YOUTUBE_API_KEY,
  corsOrigins: parseCorsOrigins(nodeEnv),
  ytDlpPath: process.env.YT_DLP_PATH?.trim() || undefined,
  ytDlpPlayerClients: process.env.YT_DLP_PLAYER_CLIENTS?.trim() || DEFAULT_YT_DLP_PLAYER_CLIENTS,
  infoCacheTtlMs: parsePositiveInt(process.env.INFO_CACHE_TTL_MS, 15 * 60 * 1000),
  infoCacheMaxEntries: parsePositiveInt(process.env.INFO_CACHE_MAX_ENTRIES, 500),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
};
