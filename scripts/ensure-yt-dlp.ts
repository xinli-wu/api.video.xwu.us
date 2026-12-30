import { ensureYtDlpBinary } from '../src/lib/ytDlpBinary.ts';

const skipDownload = process.env.YT_DLP_SKIP_DOWNLOAD === '1'
  || process.env.YT_DLP_SKIP_DOWNLOAD === 'true';

try {
  const { path, version } = await ensureYtDlpBinary();
  console.log(`yt-dlp ready: ${path} (${version})`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (skipDownload) {
    console.log(`Skipping yt-dlp setup: ${message}`);
  } else {
    console.error(`yt-dlp setup failed: ${message}`);
    process.exitCode = 1;
  }
}
