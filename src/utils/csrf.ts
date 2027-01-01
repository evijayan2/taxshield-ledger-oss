const CSRF_COOKIE_NAME = 'csrf_token';

/**
 * Reads the CSRF token cookie set by the server.
 */
function readCsrfCookie(): string | null {
  if (typeof document === 'undefined' || !document.cookie) {
    return null;
  }
  const cookies = document.cookie.split(';');
  for (const part of cookies) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${CSRF_COOKIE_NAME}=`)) {
      return decodeURIComponent(trimmed.slice(CSRF_COOKIE_NAME.length + 1));
    }
  }
  return null;
}

/**
 * Returns the active double-submit CSRF token, fetching a fresh one from
 * `/api/csrf-token` if the cookie is not yet present.
 */
export async function getCsrfToken(): Promise<string> {
  const existing = readCsrfCookie();
  if (existing && existing.length >= 10) {
    return existing;
  }
  const res = await fetch('/api/csrf-token', {
    method: 'GET',
    credentials: 'same-origin',
  });
  if (!res.ok) {
    return '';
  }
  const json = (await res.json().catch(() => null)) as { csrfToken?: string } | null;
  return typeof json?.csrfToken === 'string' ? json.csrfToken : '';
}
