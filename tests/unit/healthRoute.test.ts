import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createServerApp } from '../../server.js';
import { resetPool } from '../../server/db.js';

interface TestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';

async function get(path: string): Promise<TestResult> {
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET' });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe('H14af health route', () => {
  beforeAll(async () => {
    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    resetPool();
  });

  it('returns ok without authentication', async () => {
    const res = await get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('returns a time string', async () => {
    const res = await get('/api/health');
    expect(typeof res.body.time).toBe('string');
    expect(res.body.time.length).toBeGreaterThan(0);
  });
});