import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';
import { createSession } from '../../server/auth/session.js';
import { resetPool } from '../../server/db.js';

interface TestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyId = '';
let ownerUserId = '';
let ownerMembershipId = '';
let employeeUserId = '';
let employeeMembershipId = '';
let inactiveUserId = '';
let inactiveMembershipId = '';
let inactiveToken = '';
const userIds: string[] = [];

async function get(path: string, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe('H14al tax-packages remote route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `TaxPack Remote LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@tpremote.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@tpremote.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@tpremote.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactive = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@tpremote.tax`, displayName: 'Inactive Member', isActive: true,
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
    inactiveUserId = inactive.id;
    inactiveMembershipId = inactive.memberships[0].id;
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
    const res = await get('/api/tax-packages/remote?serverUrl=http://example.com');
    expect(res.status).toBe(401);
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await get('/api/tax-packages/remote?serverUrl=http://example.com', session.opaqueToken);
    expect(res.status).toBe(403);
  });

  it('forbids an inactive membership with 403', async () => {
    const res = await get('/api/tax-packages/remote?serverUrl=http://example.com', inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('returns 400 for a disallowed server URL', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await get('/api/tax-packages/remote?serverUrl=http://example.com', session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});