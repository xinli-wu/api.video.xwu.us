import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';

const DOWNLOAD_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const RELEASE_BASE_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download';
const PROJECT_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export interface YtDlpBinary {
  path: string;
  version: string;
}

const localBinaryPath = (): string =>
  join(PROJECT_ROOT, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

const isMuslLinux = (): boolean => {
  if (process.platform !== 'linux') return false;
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    if (report?.header) return !report.header.glibcVersionRuntime;
  } catch {
    /* fall back to checking for Alpine */
  }
  return existsSync('/etc/alpine-release');
};

const releaseAssetFor = (): string | undefined => {
  const { platform, arch } = process;
  if (platform === 'darwin') return 'yt-dlp_macos';
  if (platform === 'win32') {
    if (arch === 'x64') return 'yt-dlp.exe';
    if (arch === 'ia32') return 'yt-dlp_x86.exe';
    if (arch === 'arm64') return 'yt-dlp_arm64.exe';
    return undefined;
  }
  if (platform === 'linux') {
    const musl = isMuslLinux();
    if (arch === 'x64') return musl ? 'yt-dlp_musllinux' : 'yt-dlp_linux';
    if (arch === 'arm64') return musl ? 'yt-dlp_musllinux_aarch64' : 'yt-dlp_linux_aarch64';
    return undefined;
  }
  return undefined;
};

const probeVersion = (executable: string): string | undefined => {
  const result = spawnSync(executable, ['--version'], {
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error || result.status !== 0) return undefined;
  const version = result.stdout?.trim().split(/\r?\n/)[0]?.trim();
  return version || undefined;
};

const downloadBinary = async (destination: string): Promise<YtDlpBinary> => {
  const asset = releaseAssetFor();
  if (!asset) {
    throw new Error(
      `automatic yt-dlp download is not supported on ${process.platform}/${process.arch}; set YT_DLP_PATH`,
    );
  }

  const url = `${RELEASE_BASE_URL}/${asset}`;
  console.log(`Downloading yt-dlp from ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`failed to download yt-dlp (${response.status} ${response.statusText}) from ${url}`);
  }
  const binary = Buffer.from(await response.arrayBuffer());
  if (binary.length === 0) {
    throw new Error(`downloaded yt-dlp binary from ${url} is empty`);
  }

  mkdirSync(dirname(destination), { recursive: true });
  const temporaryPath = `${destination}.${process.pid}.download`;
  try {
    writeFileSync(temporaryPath, binary, { mode: 0o755 });
    chmodSync(temporaryPath, 0o755);
    renameSync(temporaryPath, destination);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }

  const version = probeVersion(destination);
  if (!version) {
    rmSync(destination, { force: true });
    throw new Error('downloaded yt-dlp binary failed to start');
  }
  return { path: destination, version };
};

const resolveBinary = async (): Promise<YtDlpBinary> => {
  const configured = config.ytDlpPath;
  if (configured) {
    const version = probeVersion(configured);
    if (version) return { path: configured, version };
    console.warn(`Configured YT_DLP_PATH is not usable (${configured}); falling back to auto-detection`);
  }

  const local = localBinaryPath();
  if (existsSync(local)) {
    const version = probeVersion(local);
    if (version) return { path: local, version };
    rmSync(local, { force: true });
  }

  const systemVersion = probeVersion('yt-dlp');
  if (systemVersion) return { path: 'yt-dlp', version: systemVersion };

  const skipDownload = process.env.YT_DLP_SKIP_DOWNLOAD === '1'
    || process.env.YT_DLP_SKIP_DOWNLOAD === 'true';
  if (skipDownload) {
    throw new Error('yt-dlp is not installed and YT_DLP_SKIP_DOWNLOAD is set');
  }
  return downloadBinary(local);
};

let cached: YtDlpBinary | undefined;
let pending: Promise<YtDlpBinary> | undefined;

export const ensureYtDlpBinary = (): Promise<YtDlpBinary> => {
  if (cached) return Promise.resolve(cached);
  if (!pending) {
    pending = resolveBinary()
      .then((binary) => {
        cached = binary;
        return binary;
      })
      .finally(() => {
        pending = undefined;
      });
  }
  return pending;
};
