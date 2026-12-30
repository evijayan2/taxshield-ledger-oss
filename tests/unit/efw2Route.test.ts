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
let inactiveOwnerUserId = '';
let inactiveOwnerMembershipId = '';
let inactiveOwnerToken = '';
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

const org = {
  id: 'org_test',
  name: 'EFW2 Test LLC',
  entityType: 'LLC_SINGLE_MEMBER',
  ein: '12-3456789',
  stateTaxId: '12345678',
  address: '9 Main St',
  city: 'Philadelphia',
  state: 'PA',
  zip: '19103',
  ownerName: 'Owner',
  ownerEmail: 'owner@efw2.test',
};

describe('H14m EFW2 route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `EFW2 LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@efw2.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@efw2.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@efw2.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_employee_${suffix}@efw2.tax`, displayName: 'Inactive Owner', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    inactiveOwnerUserId = inactiveOwner.id;
    inactiveOwnerMembershipId = inactiveOwner.memberships[0].id;
    userIds.push(inactiveOwner.id);
    const inactiveSession = await createSession(inactiveOwnerUserId, inactiveOwnerMembershipId);
    inactiveOwnerToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({ where: { id: inactiveOwnerMembershipId }, data: { status: 'DEACTIVATED' } });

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
    const res = await post('/api/compliance/efw2', { org, employees: [], payStubs: [] });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post('/api/compliance/efw2', { org, employees: [], payStubs: [] }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('rejects an inactive owner with 403', async () => {
    const res = await post('/api/compliance/efw2', { org, employees: [], payStubs: [] }, inactiveOwnerToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('rejects invalid taxYear values with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    for (const taxYear of ['abc', 1999, 2101, 2026.5]) {
      const res = await post('/api/compliance/efw2', { org, employees: [], payStubs: [], taxYear }, session.opaqueToken);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
  });

  it('generates an empty EFW2 batch for a valid request', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/compliance/efw2', { org, employees: [], payStubs: [], taxYear: 2026 }, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.employeeCount).toBe(0);
    expect(typeof res.body.content).toBe('string');
  });
});