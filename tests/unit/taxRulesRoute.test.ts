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

describe('H14aa tax rules catalog route', () => {
  beforeAll(async () => {
    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    resetPool();
  });

  it('returns the tax rules catalog without authentication', async () => {
    const res = await get('/api/tax-rules');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.rules)).toBe(true);
    expect(res.body.rules.length).toBeGreaterThanOrEqual(0);
  });

  it('returns rules with the expected fields when present', async () => {
    const res = await get('/api/tax-rules');
    expect(res.status).toBe(200);
    if (res.body.rules.length === 0) return;
    const rule = res.body.rules[0];
    expect(rule).toHaveProperty('id');
    expect(rule).toHaveProperty('ruleCode');
    expect(rule).toHaveProperty('name');
    expect(rule).toHaveProperty('jurisdiction');
    expect(rule).toHaveProperty('category');
    expect(rule).toHaveProperty('versionNumber');
    expect(rule).toHaveProperty('status');
    expect(rule).toHaveProperty('effectiveStart');
    expect(rule).toHaveProperty('ruleDataSummary');
  });
});