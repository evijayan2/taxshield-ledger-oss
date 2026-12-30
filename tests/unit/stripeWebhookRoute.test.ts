import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { createServerApp } from '../../server.js';

interface TestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';
const secret = 'whsec_test_secret';

async function postWebhook(body: unknown, signature?: string): Promise<TestResult> {
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature) headers['Stripe-Signature'] = signature;
  const res = await fetch(`${baseUrl}/api/webhooks/stripe`, {
    method: 'POST',
    headers,
    body: payload,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function sign(payload: string, signingSecret: string = secret): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const hmac = crypto.createHmac('sha256', signingSecret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${hmac}`;
}

describe('H14k Stripe webhook route', () => {
  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = secret;
    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.STRIPE_WEBHOOK_SECRET;
  });

  it('returns 503 when the webhook secret is not configured', async () => {
    const previous = process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    try {
      const res = await postWebhook({ type: 'ignored.event' });
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('Stripe webhook secret is not configured');
    } finally {
      process.env.STRIPE_WEBHOOK_SECRET = previous;
    }
  });

  it('returns 400 when the Stripe-Signature header is missing', async () => {
    const res = await postWebhook({ type: 'ignored.event' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Missing Stripe-Signature header');
  });

  it('returns 400 when the signature is invalid', async () => {
    const payload = JSON.stringify({ type: 'ignored.event' });
    const signature = `t=${Math.floor(Date.now() / 1000)},v1=deadbeef`;
    const res = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature },
      body: payload,
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid Stripe signature');
  });

  it('returns 200 and ignores an unsupported event type', async () => {
    const body = { type: 'some.unsupported.event', data: { object: {} } };
    const payload = JSON.stringify(body);
    const res = await postWebhook(body, sign(payload));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, message: 'Event type ignored.' });
  });

  it('returns 200 and defers settlement when checkout payment is not paid', async () => {
    const body = {
      type: 'checkout.session.completed',
      data: { object: { payment_status: 'unpaid' } },
    };
    const payload = JSON.stringify(body);
    const res = await postWebhook(body, sign(payload));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, message: 'Deferred settlement: payment not yet paid.' });
  });
});