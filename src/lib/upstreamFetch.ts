const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;

export interface UpstreamFetch {
  response: Response;
  cleanup: () => void;
}

export const fetchWithHeadersTimeout = async (
  url: string | URL,
  init: RequestInit,
  clientSignal: AbortSignal,
  timeoutMs = DEFAULT_HEADERS_TIMEOUT_MS,
  bodyTimeoutMs?: number,
): Promise<UpstreamFetch> => {
  const controller = new AbortController();
  const abortFromClient = () => controller.abort(clientSignal.reason);

  if (clientSignal.aborted) {
    abortFromClient();
  } else {
    clientSignal.addEventListener('abort', abortFromClient, { once: true });
  }

  const timer = setTimeout(() => {
    controller.abort(new Error('Upstream response headers timed out'));
  }, timeoutMs);
  timer.unref();
  let bodyTimer: NodeJS.Timeout | undefined;

  const cleanup = () => {
    clearTimeout(timer);
    if (bodyTimer) clearTimeout(bodyTimer);
    clientSignal.removeEventListener('abort', abortFromClient);
  };

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    clearTimeout(timer);
    if (bodyTimeoutMs !== undefined) {
      bodyTimer = setTimeout(() => {
        controller.abort(new Error('Upstream response body timed out'));
      }, bodyTimeoutMs);
      bodyTimer.unref();
    }
    return { response, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
};

export const cancelResponseBody = async (response: Response | undefined): Promise<void> => {
  try {
    await response?.body?.cancel();
  } catch {
    /* body may already be closed */
  }
};
