import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  getPostgresStatus,
  isDatabaseOffline,
  SESSION_EXPIRED_MESSAGE,
  type PostgresStatus,
} from '../../src/utils/api';

describe('PostgreSQL status client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('marks an HTTP 401 as an expired session, not a database outage', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
    } as any);

    const status = await getPostgresStatus();

    expect(status.sessionExpired).toBe(true);
    expect(status.connected).toBe(false);
    expect(status.message).toBe(SESSION_EXPIRED_MESSAGE);
    expect(isDatabaseOffline(status)).toBe(false);
  });

  it('reports a reachable but disconnected database as offline', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        configured: true,
        connected: false,
        message: 'Database connection unavailable.',
      }),
    } as any);

    const status = await getPostgresStatus();

    expect(status.sessionExpired).toBeUndefined();
    expect(isDatabaseOffline(status)).toBe(true);
  });

  it('treats a connected database and a missing status as not offline', () => {
    const connected: PostgresStatus = {
      configured: true,
      connected: true,
      message: 'PostgreSQL connected.',
    };

    expect(isDatabaseOffline(connected)).toBe(false);
    expect(isDatabaseOffline(null)).toBe(false);
  });
});
