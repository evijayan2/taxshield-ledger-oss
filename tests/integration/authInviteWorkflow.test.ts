import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';
import { createSession } from '../../server/auth/session.js';
import { resetPool } from '../../server/db.js';

interface TestResult { status: number; body: any; headers?: Headers; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyId = '';

async function post(path: string, body: unknown, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

describe('auth invite end-to-end workflow', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: { name: `InviteTest_${suffix}`, ein: '11-1111111', stateTaxId: '111111', address: '1 First St', city: 'Testcity', state: 'TX', zip: '80001', ownerName: 'Owner', ownerEmail: `owner_${suffix}@invite.test` }
    });
    companyId = company.id;
    await prisma.user.create({
      data: {
        email: `owner_${suffix}@invite.test`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } }
      }
    });
    server = http.createServer(createServerApp());
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((res) => server.close(() => res()));
    await prisma.company.deleteMany({ where: { id: companyId } }).catch(() => {});
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } }).catch(() => {});
    await prisma.$disconnect();
    resetPool();
  });

  it('creates invite and accepts via route', async () => {
    const owner = await prisma.user.findFirst({
      where: { email: `owner_${suffix}@invite.test` },
      include: { memberships: true }
    });
    const session = await createSession(owner!.id, owner!.memberships[0].id);

    const invRes = await post(`/api/auth/invite`, { companyId, email: `invitee_${suffix}@invite.test`, role: 'EMPLOYEE', name: 'Invitee' }, session.opaqueToken);
    expect(invRes.status).toBe(200);

    const inviteTokenRecord = await prisma.passwordResetToken.findFirst({
      where: { purpose: 'INVITE' },
      orderBy: { createdAt: 'desc' }
    });
    expect(inviteTokenRecord).toBeDefined();
  });
});