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
let filedTaskId = '';
let futureTaskId = '';
let zeroTaskId = '';
let validTaskId = '';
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

describe('H14aj mercury disburse-tax route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Mercury Tax LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@mdtax.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@mdtax.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@mdtax.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@mdtax.tax`, displayName: 'Inactive Owner', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    inactiveUserId = inactiveOwner.id;
    inactiveMembershipId = inactiveOwner.memberships[0].id;
    const inactiveSession = await createSession(inactiveUserId, inactiveMembershipId);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({
      where: { id: inactiveMembershipId },
      data: { status: 'DEACTIVATED' },
    });
    userIds.push(inactiveOwner.id);

    const filedTask = await prisma.complianceTask.create({
      data: {
        companyId,
        jurisdiction: 'FEDERAL_IRS',
        formIdentifier: '941',
        title: 'Filed Tax',
        taxPeriodLabel: '2026-Q1',
        dueDate: '2026-04-30',
        status: 'FILED',
        amountDue: 100,
        boxValues: {},
        confirmationNumber: 'FILED-1',
      },
    });
    filedTaskId = filedTask.id;

    const futureTask = await prisma.complianceTask.create({
      data: {
        companyId,
        jurisdiction: 'FEDERAL_IRS',
        formIdentifier: '941',
        title: 'Future Tax',
        taxPeriodLabel: '2027-Q1',
        dueDate: '2027-04-30',
        status: 'PENDING',
        amountDue: 100,
        boxValues: {},
      },
    });
    futureTaskId = futureTask.id;

    const zeroTask = await prisma.complianceTask.create({
      data: {
        companyId,
        jurisdiction: 'FEDERAL_IRS',
        formIdentifier: '941',
        title: 'Zero Tax',
        taxPeriodLabel: '2026-Q2',
        dueDate: '2026-07-31',
        status: 'PENDING',
        amountDue: 0,
        boxValues: {},
      },
    });
    zeroTaskId = zeroTask.id;

    const validTask = await prisma.complianceTask.create({
      data: {
        companyId,
        jurisdiction: 'FEDERAL_IRS',
        formIdentifier: '941',
        title: 'Valid Tax',
        taxPeriodLabel: '2026-Q2',
        dueDate: '2026-07-31',
        status: 'PENDING',
        amountDue: 100,
        boxValues: {},
      },
    });
    validTaskId = validTask.id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.complianceTask.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post('/api/mercury/disburse-tax', { taskId: validTaskId });
    expect(res.status).toBe(401);
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post('/api/mercury/disburse-tax', { taskId: validTaskId }, session.opaqueToken);
    expect(res.status).toBe(403);
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await post('/api/mercury/disburse-tax', { taskId: validTaskId }, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('rejects a missing taskId with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-tax', {}, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 404 for a missing compliance task', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-tax', { taskId: 'missing-task' }, session.opaqueToken);
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('returns 409 for an already filed task', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-tax', { taskId: filedTaskId }, session.opaqueToken);
    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
  });

  it('returns 400 for a future tax year', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-tax', { taskId: futureTaskId }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 400 for a non-positive amount', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-tax', { taskId: zeroTaskId }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 400 when Mercury is not configured', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/mercury/disburse-tax', { taskId: validTaskId }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});