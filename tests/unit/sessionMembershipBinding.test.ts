import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import { prisma } from '../../server/prisma.js';
import { authRouter } from '../../server/auth/routes.js';
import { createSession, validateSession } from '../../server/auth/session.js';
import { hashPassword } from '../../server/auth/password.js';
import { SESSION_COOKIE_NAME } from '../../server/auth/middleware.js';

let companyA = '';
let companyB = '';
let suffix = '';
const emails: string[] = [];

async function makeCompany(label: string): Promise<string> {
  const company = await prisma.company.create({
    data: {
      name: `Binding ${label} LLC ${suffix}`,
      ein: '12-3456789',
      stateTaxId: '55443322',
      address: '1 Main St',
      city: 'Philadelphia',
      state: 'PA',
      zip: '19103',
      ownerName: 'Owner',
      ownerEmail: `owner_${label}_${suffix}@binding.tax`,
    },
  });
  emails.push(`owner_${label}_${suffix}@binding.tax`);
  return company.id;
}

async function makeUser(email: string): Promise<string> {
  emails.push(email);
  const user = await prisma.user.create({
    data: {
      email,
      isActive: true,
      credential: { create: { passwordHash: await hashPassword('TestPass2026!') } },
    },
  });
  return user.id;
}

async function listen(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('H13 session membership binding', () => {
  beforeEach(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    companyA = await makeCompany('A');
    companyB = await makeCompany('B');
  });

  afterEach(async () => {
    const ids = [companyA, companyB].filter(Boolean);
    if (ids.length) await prisma.company.deleteMany({ where: { id: { in: ids } } });
    if (emails.length) await prisma.user.deleteMany({ where: { email: { in: emails.splice(0) } } });
    companyA = '';
    companyB = '';
  });

  it('validates a session against its bound membership company', async () => {
    const userId = await makeUser(`multi_${suffix}@binding.tax`);
    await prisma.companyMembership.create({
      data: { userId, companyId: companyA, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date(Date.now() - 10000) },
    });
    const membershipB = await prisma.companyMembership.create({
      data: { userId, companyId: companyB, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() },
    });

    const { opaqueToken } = await createSession(userId, membershipB.id);
    const authSession = await validateSession(opaqueToken);
    expect(authSession?.membership?.id).toBe(membershipB.id);
    expect(authSession?.membership?.companyId).toBe(companyB);
    expect(authSession?.membership?.role).toBe('EMPLOYEE');
  });

  it('rejects creating a session for another user, inactive membership, or missing membership', async () => {
    const ownerId = await makeUser(`owner1_${suffix}@binding.tax`);
    const otherId = await makeUser(`owner2_${suffix}@binding.tax`);
    const membership = await prisma.companyMembership.create({
      data: { userId: ownerId, companyId: companyA, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() },
    });

    await expect(createSession(otherId, membership.id)).rejects.toThrow('INVALID_MEMBERSHIP');
    await expect(createSession(ownerId, '')).rejects.toThrow('INVALID_MEMBERSHIP');

    await prisma.companyMembership.update({ where: { id: membership.id }, data: { status: 'DEACTIVATED' } });
    await expect(createSession(ownerId, membership.id)).rejects.toThrow('INVALID_MEMBERSHIP');
  });

  it('revokes a session when its bound membership is deactivated', async () => {
    const userId = await makeUser(`deact_${suffix}@binding.tax`);
    const membership = await prisma.companyMembership.create({
      data: { userId, companyId: companyA, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() },
    });
    const { opaqueToken } = await createSession(userId, membership.id);

    await prisma.companyMembership.update({ where: { id: membership.id }, data: { status: 'DEACTIVATED' } });
    expect(await validateSession(opaqueToken)).toBeNull();

    const revoked = await prisma.session.findFirst({
      where: { tokenHash: { not: '' }, userId, revokedAt: { not: null } },
    });
    expect(revoked).not.toBeNull();
  });

  it('login binds the session to the chosen ACTIVE membership and its company', async () => {
    const email = `login_${suffix}@binding.tax`;
    const userId = await makeUser(email);
    await prisma.companyMembership.create({
      data: { userId, companyId: companyA, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date(Date.now() - 60000) },
    });
    const membershipB = await prisma.companyMembership.create({
      data: { userId, companyId: companyB, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'TestPass2026!' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.membership.id).toBe(membershipB.id);
      expect(body.membership.companyId).toBe(companyB);

      const cookie = res.headers.get('set-cookie') || '';
      const match = cookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
      expect(match).not.toBeNull();
      const session = await validateSession(decodeURIComponent(match![1]));
      expect(session?.membership?.id).toBe(membershipB.id);
      expect(session?.membership?.companyId).toBe(companyB);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
