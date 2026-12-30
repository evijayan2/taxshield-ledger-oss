import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';
import { createSession } from '../../server/auth/session.js';
import { resetPool } from '../../server/db.js';
import { decryptTIN } from 'taxshield-ledger-core';

interface TestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyId = '';
let ownerUserId = '';
let ownerMembershipId = '';
let employeeUserId = '';
let employeeMembershipId = '';
let inactiveToken = '';
const userIds: string[] = [];

async function post(path: string, body: unknown, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe('H14j SSN encryption route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Encrypt SSN LLC ${suffix}`, ein: '55-6677889', stateTaxId: '55667788',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@encrypt.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@encrypt.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@encrypt.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactive = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@encrypt.tax`, displayName: 'Inactive Owner', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    const inactiveSession = await createSession(inactive.id, inactive.memberships[0].id);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({
      where: { id: inactive.memberships[0].id },
      data: { status: 'DEACTIVATED' },
    });
    userIds.push(inactive.id);

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post('/api/employees/encrypt-ssn', { ssn: '123-45-6789' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post('/api/employees/encrypt-ssn', { ssn: '123-45-6789' }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('rejects a deactivated membership with 403', async () => {
    const res = await post('/api/employees/encrypt-ssn', { ssn: '123-45-6789' }, inactiveToken);
    console.log('INACTIVE_RES', res.status, JSON.stringify(res.body));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('rejects missing or blank SSN values with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    for (const body of [{}, { ssn: '' }, { ssn: '   ' }]) {
      const res = await post('/api/employees/encrypt-ssn', body, session.opaqueToken);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
  });

  it('rejects invalid SSN values with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    for (const ssn of ['000-00-0000', '666-00-0000', '123-45-678', 'not-an-ssn']) {
      const res = await post('/api/employees/encrypt-ssn', { ssn }, session.opaqueToken);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
  });

  it('encrypts a valid SSN and does not return the plaintext', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/employees/encrypt-ssn', { ssn: '123-45-6789' }, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.ssnEncrypted).toBe('string');
    expect(res.body.ssnEncrypted).not.toBe('123-45-6789');
    expect(res.body.ssnLastFour).toBe('6789');
    expect(decryptTIN(res.body.ssnEncrypted)).toBe('123456789');

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('123-45-6789');
    expect(serialized).not.toContain('123456789');
  });
});