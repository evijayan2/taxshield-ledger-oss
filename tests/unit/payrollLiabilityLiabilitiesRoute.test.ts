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
let runId = '';
const userIds: string[] = [];

async function get(path: string, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe('H14x payroll liability liabilities route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Payroll Liability LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@plliab.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@plliab.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@plliab.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@plliab.tax`, displayName: 'Inactive Owner', isActive: true,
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

    const run = await prisma.payrollRun.create({
      data: {
        companyId,
        periodStart: '2026-11-01',
        periodEnd: '2026-11-15',
        payDate: '2026-11-20',
        status: 'LOCKED',
        totalGross: 1000,
        totalEmployeeTaxes: 200,
        totalReimbursements: 0,
        totalNetPay: 800,
        totalEmployerTaxes: 100,
        totalCompanyCost: 1100,
        stubsCount: 0,
      },
    });
    runId = run.id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) await prisma.payrollRun.deleteMany({ where: { companyId } });
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await get(`/api/companies/${companyId}/payroll-runs/${runId}/liabilities`);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await get(`/api/companies/${companyId}/payroll-runs/${runId}/liabilities`, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await get(`/api/companies/${companyId}/payroll-runs/${runId}/liabilities`, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('forbids cross-company access with 403', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await get(`/api/companies/other-company/payroll-runs/${runId}/liabilities`, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('returns 404 for a missing payroll run', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await get(`/api/companies/${companyId}/payroll-runs/missing-run/liabilities`, session.opaqueToken);
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('returns liabilities for an existing payroll run', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await get(`/api/companies/${companyId}/payroll-runs/${runId}/liabilities`, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.liabilities)).toBe(true);
    expect(res.body.liabilities).toHaveLength(0);
    expect(res.body.federalBundle).toBeDefined();
    expect(res.body.stateRemittances).toBeDefined();
  });
});