import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import express from 'express';
import { prisma } from '../../server/prisma.js';
import { authRouter } from '../../server/auth/routes.js';

interface TestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let fixtureEmail = '';

async function post(path: string, body: unknown): Promise<TestResult> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function get(path: string): Promise<TestResult> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: await res.json().catch(() => null) };
}

function validCompanyBody(name: string) {
  return {
    name,
    ein: '12-3456789',
    stateTaxId: '12345678',
    address: '6 Main St',
    city: 'Philadelphia',
    state: 'PA',
    zip: '19103',
    ownerName: 'Setup Owner',
    ownerEmail: `setup_owner_${suffix}@bootstrap.tax`,
    ownerTaxBracket: 24,
    stateFilingFrequency: 'MONTHLY',
    payFrequency: 'BI_WEEKLY',
  };
}

describe('H14f setup and bootstrap validation routes', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    fixtureEmail = `bootstrap_fixture_${suffix}@bootstrap.tax`;
    await prisma.user.create({
      data: { email: fixtureEmail, displayName: 'Bootstrap Fixture', isActive: true },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.company.deleteMany({
      where: { name: { contains: suffix } },
    });
    await prisma.user.deleteMany({
      where: { email: { contains: suffix } },
    });
    await prisma.$disconnect();
  });

  it('GET /supported-states returns the supported state list', async () => {
    const res = await get('/api/auth/supported-states');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.states)).toBe(true);
    expect(res.body.states.some((s: { code?: string }) => s.code === 'PA')).toBe(true);
  });

  it('GET /bootstrap-status reports initialized state when a user exists', async () => {
    const res = await get('/api/auth/bootstrap-status');
    expect(res.status).toBe(200);
    expect(res.body.bootstrapRequired).toBe(false);
    expect(res.body.hasCompany).toBe(true);
    expect(typeof res.body.activeTaxRules).toBe('number');
  });

  it('POST /bootstrap returns 409 when the system already has a user', async () => {
    const uniqueName = `Locked LLC ${suffix}`;
    const res = await post('/api/auth/bootstrap', { companyName: uniqueName });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('already initialized');
    expect(await prisma.company.findFirst({ where: { name: uniqueName } })).toBeNull();
  });

  it('POST /bootstrap/company rejects missing name or invalid EIN with 400', async () => {
    const base = validCompanyBody(`Valid Name ${suffix}`);
    for (const body of [
      { ...base, name: '' },
      { ...base, name: undefined },
      { ...base, ein: '' },
      { ...base, ein: '12345' },
    ]) {
      const res = await post('/api/auth/bootstrap/company', body);
      expect(res.status).toBe(400);
    }
  });

  it('POST /bootstrap/company rejects invalid optional fields with 400', async () => {
    const base = validCompanyBody(`Valid Name ${suffix}`);
    for (const body of [
      { ...base, ownerEmail: 'not-an-email' },
      { ...base, state: 'PENN' },
      { ...base, zip: 'abc' },
      { ...base, stateFilingFrequency: 'DAILY' },
      { ...base, payFrequency: 'DAILY' },
      { ...base, ownerTaxBracket: -1 },
      { ...base, ownerTaxBracket: 101 },
      { ...base, ownerTaxBracket: 'high' },
    ]) {
      const res = await post('/api/auth/bootstrap/company', body);
      expect(res.status).toBe(400);
    }
  });

  it('POST /bootstrap/company returns 409 for a valid body when a user exists', async () => {
    const uniqueName = `Locked Company ${suffix}`;
    const res = await post('/api/auth/bootstrap/company', validCompanyBody(uniqueName));
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('already initialized');
    expect(await prisma.company.findFirst({ where: { name: uniqueName } })).toBeNull();
  });

  it('POST /bootstrap/owner rejects missing email or password with 400', async () => {
    for (const body of [
      {},
      { email: `owner_${suffix}@bootstrap.tax` },
      { password: 'ValidPass2026!' },
    ]) {
      const res = await post('/api/auth/bootstrap/owner', body);
      expect(res.status).toBe(400);
    }
  });

  it('POST /bootstrap/owner rejects invalid email, short password, and mismatched confirmation', async () => {
    const email = `owner_${suffix}@bootstrap.tax`;
    for (const body of [
      { email: 'not-an-email', password: 'ValidPass2026!' },
      { email, password: 'short' },
      { email, password: 'ValidPass2026!', confirmPassword: 'DifferentPass2026!' },
    ]) {
      const res = await post('/api/auth/bootstrap/owner', body);
      expect(res.status).toBe(400);
    }
  });
});
