import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import { prisma } from '../../server/prisma.js';
import { requireAuth } from '../../server/auth/middleware.js';
import { authRouter } from '../../server/auth/routes.js';
import { createSession, validateSession } from '../../server/auth/session.js';
import { hashPassword } from '../../server/auth/password.js';

let companyId = '';
let emailSuffix = '';
const emails: string[] = [];

async function createCompanyAndUser(status: 'ACTIVE' | 'DEACTIVATED'): Promise<{ userId: string; token: string; email: string }> {
  const email = `active_${status.toLowerCase()}_${emailSuffix}@test.tax`;
  emails.push(email);
  const user = await prisma.user.create({
    data: {
      email,
      isActive: true,
      credential: { create: { passwordHash: await hashPassword('TestPass2026!') } },
      memberships: {
        create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() },
      },
    },
    include: { memberships: true },
  });
  const membershipId = user.memberships[0].id;
  if (status === 'ACTIVE') {
    await prisma.employee.create({
      data: {
        companyId,
        firstName: 'Active',
        lastName: 'Member',
        email,
        phone: '1',
        ssnLastFour: '1234',
        employmentType: 'W2_EMPLOYEE',
        payRate: 10,
        payFrequency: 'BI_WEEKLY',
        w4FilingStatus: 'SINGLE',
      },
    });
  }
  const { opaqueToken } = await createSession(user.id, membershipId);
  if (status === 'DEACTIVATED') {
    await prisma.companyMembership.update({
      where: { id: membershipId },
      data: { status: 'DEACTIVATED' },
    });
  }
  return { userId: user.id, token: opaqueToken, email };
}

async function listen(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

describe('H12 active membership enforcement', () => {
  beforeEach(async () => {
    emailSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Active Membership LLC ${emailSuffix}`,
        ein: '12-3456789',
        stateTaxId: '99887766',
        address: '1 Main St',
        city: 'Philadelphia',
        state: 'PA',
        zip: '19103',
        ownerName: 'Owner',
        ownerEmail: `owner_${emailSuffix}@test.tax`,
      },
    });
    companyId = company.id;
  });

  afterEach(async () => {
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    if (emails.length) await prisma.user.deleteMany({ where: { email: { in: emails.splice(0) } } });
    companyId = '';
  });

  it('allows an ACTIVE member through requireAuth and sets tenant context', async () => {
    const { token } = await createCompanyAndUser('ACTIVE');
    const app = express();
    app.get('/protected', requireAuth, (req: any, res) => {
      res.json({ ok: true, companyId: req.membership?.companyId, userId: req.user?.id });
    });
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/protected`, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.companyId).toBe(companyId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects a DEACTIVATED member and revokes the session', async () => {
    const { token } = await createCompanyAndUser('DEACTIVATED');
    const app = express();
    app.get('/protected', requireAuth, (_req, res) => res.json({ ok: true }));
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/protected`, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(403);
      const body = (await res.json()) as any;
      expect(body.code).toBe('MEMBERSHIP_INACTIVE');
      expect(await validateSession(token)).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects login for a user with only a DEACTIVATED membership', async () => {
    const { email } = await createCompanyAndUser('DEACTIVATED');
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
      expect(res.status).toBe(403);
      const body = (await res.json()) as any;
      expect(body.code).toBe('MEMBERSHIP_INACTIVE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
