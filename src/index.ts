import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import { config } from './config.ts';
import { toApiError, YtDlpError } from './errors.ts';
import { ensureYtDlpBinary } from './lib/ytDlpBinary.ts';
import ytRouter from './routes/yt.ts';

const app = express();
app.disable('x-powered-by');
if (config.trustProxy !== false) {
  app.set('trust proxy', config.trustProxy);
}

app.use(cors({ origin: config.corsOrigins }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.use('/yt', ytRouter);

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const apiError = toApiError(error);
  if (apiError) {
    if (error instanceof YtDlpError && error.kind === 'failed') {
      console.error('yt-dlp failed:', error.message);
    }
    res.status(apiError.status).json({ error: apiError.message });
    return;
  }
  console.error('Unhandled error:', error);
  res.status(500).json({ error: 'Internal server error' });
};
app.use(errorHandler);

const server = app.listen(config.port, () => {
  console.log(`API listening on port ${config.port} (${config.nodeEnv})`);
});

ensureYtDlpBinary()
  .then(({ path, version }) => {
    console.log(`yt-dlp ready: ${path} (${version})`);
  })
  .catch((error: unknown) => {
    console.error('yt-dlp is not available:', error instanceof Error ? error.message : error);
  });

const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default app;
