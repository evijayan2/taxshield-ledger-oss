import { AllAppData } from './storage';
import { getCsrfToken } from './csrf';

export interface PostgresStatus {
  configured: boolean;
  connected: boolean;
  message: string;
  provider?: string;
  host?: string;
  database?: string;
  tableCounts?: Record<string, number>;
  help?: string;
  error?: string;
  isLocal?: boolean;
  /** The status endpoint rejected the session (HTTP 401). This is not a database outage. */
  sessionExpired?: boolean;
}

export const SESSION_EXPIRED_MESSAGE =
  'Your session has expired. Sign in again to check the database status.';

/** A database is offline only when the status endpoint answered and reported no connection. */
export function isDatabaseOffline(status: PostgresStatus | null): boolean {
  return Boolean(status && !status.connected && !status.sessionExpired);
}

export async function getPostgresStatus(): Promise<PostgresStatus> {
  try {
    const res = await fetch('/api/postgres/status');
    if (res.status === 401) {
      return {
        configured: false,
        connected: false,
        sessionExpired: true,
        message: SESSION_EXPIRED_MESSAGE,
      };
    }
    if (!res.ok) {
      return {
        configured: false,
        connected: false,
        message: `HTTP Error: ${res.statusText}`,
      };
    }
    return await res.json();
  } catch (err: any) {
    return {
      configured: false,
      connected: false,
      message: `Failed to reach server backend: ${err.message}`,
    };
  }
}

export async function fetchServerAppData(): Promise<{ source: 'postgres' | 'error'; error?: string; data: AllAppData | null }> {
  try {
    const res = await fetch('/api/data');
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({ error: res.statusText }));
      return { source: 'error', error: errJson.error || res.statusText, data: null };
    }
    return await res.json();
  } catch (err: any) {
    return { source: 'error', error: `Network error connecting to backend: ${err.message}`, data: null };
  }
}

export async function saveServerAppData(data: AllAppData): Promise<{ success: boolean; error?: string }> {
  try {
    const csrfToken = await getCsrfToken();
    const res = await fetch('/api/data', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      },
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      return { success: false, error: res.statusText };
    }
    return await res.json();
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function initPostgresDatabase(): Promise<{ success: boolean; message: string; tableCounts?: Record<string, number> }> {
  try {
    const csrfToken = await getCsrfToken();
    const res = await fetch('/api/postgres/init', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      },
    });
    return await res.json();
  } catch (err: any) {
    return { success: false, message: err.message };
  }
}
