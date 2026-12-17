export class AuthSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthSessionError';
  }
}

const SESSION_TOKEN_STORAGE_KEY = 'mc_session_token';

function readStoredSessionToken(): string | null {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(SESSION_TOKEN_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

// Keep session bearer token in JS memory + tab-scoped sessionStorage (zero URL or localStorage exposure)
let inMemoryAccessToken: string | null = readStoredSessionToken();
const tokenReadyListeners = new Set<() => void>();
let authRefresherFn: (() => Promise<boolean>) | null = null;
let inFlightAuthRefresh: Promise<boolean> | null = null;

export function registerTokenReadyListener(listener: () => void): () => void {
  tokenReadyListeners.add(listener);
  return () => {
    tokenReadyListeners.delete(listener);
  };
}

export function registerAuthRefresher(fn: (() => Promise<boolean>) | null): void {
  authRefresherFn = fn;
}

export async function attemptAuthSessionRecovery(): Promise<boolean> {
  if (!authRefresherFn) return false;
  if (!inFlightAuthRefresh) {
    inFlightAuthRefresh = authRefresherFn()
      .catch(() => false)
      .finally(() => {
        inFlightAuthRefresh = null;
      });
  }
  return inFlightAuthRefresh;
}

export function setMemoryAccessToken(token: string | null): void {
  const clean = token && token.trim() ? token.trim() : null;
  const changed = clean !== inMemoryAccessToken;
  inMemoryAccessToken = clean;
  if (typeof sessionStorage !== 'undefined') {
    try {
      if (clean) {
        sessionStorage.setItem(SESSION_TOKEN_STORAGE_KEY, clean);
      } else {
        sessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
      }
    } catch {}
  }
  if (clean && changed) {
    tokenReadyListeners.forEach((cb) => {
      try {
        cb();
      } catch {}
    });
  }
}

export function getMemoryAccessToken(): string | null {
  if (!inMemoryAccessToken) {
    inMemoryAccessToken = readStoredSessionToken();
  }
  return inMemoryAccessToken;
}

export function hasMemoryAccessToken(): boolean {
  return Boolean(getMemoryAccessToken());
}

export function getApiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : '/' + path;

  // 1. Explicit API URL from environment variable (e.g. VITE_API_URL on Cloudflare Pages)
  const envApiUrl = (import.meta as any).env?.VITE_API_URL;
  if (envApiUrl && typeof envApiUrl === 'string' && envApiUrl.trim()) {
    const trimmed = envApiUrl.trim().replace(/\/+$/, '');
    return `${trimmed}${cleanPath}`;
  }

  // 2. Client on same origin (relative path)
  if (typeof window !== 'undefined') {
    const origin = window.location.origin;
    const isNativeWrapper = origin.startsWith('capacitor://') || origin.startsWith('file://');
    if (!isNativeWrapper) {
      return cleanPath;
    }
  }
  const defaultBackendUrl = "https://ais-pre-v2gbiwkdv54wbq2oajsyt3-715707733413.asia-southeast1.run.app";
  return `${defaultBackendUrl}${cleanPath}`;
}

async function apiFetchInternal(
  path: string,
  options: RequestInit = {},
  retries = 3,
  authRecoveredOnce = false
): Promise<any> {
  const url = getApiUrl(path);
  const callerHeaders: Record<string, string> = {
    ...((options.headers as Record<string, string>) || {}),
  };

  const activeToken = getMemoryAccessToken();
  if (
    activeToken &&
    !callerHeaders['Authorization'] &&
    !callerHeaders['authorization']
  ) {
    callerHeaders['Authorization'] = `Bearer ${activeToken}`;
  }

  const finalOptions: RequestInit = {
    cache: 'no-store',
    ...options,
    credentials: 'include' as RequestCredentials,
    headers: {
      ...callerHeaders,
      'Accept': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    },
  };

  try {
    const res = await fetch(url, finalOptions);

    if (!res.ok) {
      // Automatically attempt silent session/Firebase ID token refresh once on 401
      const canRecover401 =
        res.status === 401 &&
        !authRecoveredOnce &&
        (!path.startsWith('/api/auth/') || path === '/api/auth/sse-ticket');
      if (canRecover401) {
        const recovered = await attemptAuthSessionRecovery();
        if (recovered) {
          return apiFetchInternal(path, options, retries, true);
        }
      }

      if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && retries > 0) {
        await new Promise((r) => setTimeout(r, 500 * (4 - retries)));
        return apiFetchInternal(path, options, retries - 1, authRecoveredOnce);
      }
      let errorText = '';
      try {
        errorText = await res.text();
      } catch {
        errorText = 'Could not read error response';
      }

      if (errorText.includes('__cookie_check.html') || errorText.includes('<!doctype html>')) {
        if (retries > 0) {
          await new Promise((r) => setTimeout(r, 800));
          return apiFetchInternal(path, options, retries - 1, authRecoveredOnce);
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('ais-auth-session-required'));
        }
        const isInIframe = typeof window !== 'undefined' && window.self !== window.top;
        const msg = isInIframe
          ? 'Authentication session issue. Please open the app in a new tab using the icon at the top right to authorize your access.'
          : 'Authentication session expired. Please refresh the page or log in again.';
        throw new AuthSessionError(msg);
      }

      if (res.status === 401 && (!path.startsWith('/api/auth/') || path === '/api/auth/sse-ticket')) {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mc-unauthorized'));
        }
      }

      let cleanMessage = errorText;
      try {
        const parsedErr = JSON.parse(errorText);
        const rawErr = parsedErr?.error ?? parsedErr?.message;
        if (typeof rawErr === 'string' && rawErr.trim()) {
          cleanMessage = rawErr;
        } else if (rawErr && typeof rawErr === 'object') {
          cleanMessage =
            (typeof rawErr.message === 'string' && rawErr.message) ||
            (typeof rawErr.error === 'string' && rawErr.error) ||
            (typeof rawErr.code === 'string' ? `Error ${rawErr.code}` : '') ||
            JSON.stringify(rawErr);
        }
      } catch {}

      throw new Error(`Request failed with status ${res.status}: ${cleanMessage}`);
    }

    const contentType = res.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      return await res.json();
    } else {
      const text = await res.text();
      if (text.includes('__cookie_check.html') || text.includes('<!doctype html>')) {
        if (retries > 0) {
          await new Promise((r) => setTimeout(r, 800));
          return apiFetchInternal(path, options, retries - 1, authRecoveredOnce);
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('ais-auth-session-required'));
        }
        const isInIframe = typeof window !== 'undefined' && window.self !== window.top;
        const msg = isInIframe
          ? 'Authentication session issue. Please open the app in a new tab using the icon at the top right to authorize your access.'
          : 'Authentication session expired. Please refresh the page or log in again.';
        throw new AuthSessionError(msg);
      }
      throw new Error('Received non-JSON response from server.');
    }
  } catch (err: any) {
    if (err.name === 'AuthSessionError') {
      throw err;
    }
    const isTransient =
      err?.name === 'TypeError' ||
      err?.message?.includes('Failed to fetch') ||
      err?.message?.includes('NetworkError') ||
      err?.message?.includes('Load failed') ||
      err?.message?.includes('429');

    if (isTransient && retries > 0) {
      await new Promise((r) => setTimeout(r, 450 * (4 - retries)));
      return apiFetchInternal(path, options, retries - 1, authRecoveredOnce);
    }
    throw err;
  }
}

export async function apiFetch(path: string, options: RequestInit = {}, retries = 3): Promise<any> {
  return apiFetchInternal(path, options, retries, false);
}
