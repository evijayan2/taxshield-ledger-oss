import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createServerApp } from '../../server.js';

describe('H18 security hardening regression', () => {
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    process.env.NODE_ENV = 'production';
    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    delete process.env.NODE_ENV;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends security headers on every response', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=()');
  });

  it('sends Content-Security-Policy header', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    const csp = res.headers.get('Content-Security-Policy');
    expect(csp).toBeTruthy();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('rejects cross-origin requests with CSRF origin mismatch', async () => {
    const res = await fetch(`${baseUrl}/api/data`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': 'taxshield_session=fake',
        'Origin': 'https://evil.example.com',
        'Host': 'localhost',
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    const body = await res.json().catch(() => ({}));
    expect((body as any).error).toContain('Cross-site request rejected');
  });

  it('allows requests without Origin header for same-origin', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
  });
});