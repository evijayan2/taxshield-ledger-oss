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
let employeeId = '';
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

function makeReport(employeeIdValue: string) {
  return {
    id: 'audit_test',
    companyId,
    provider: 'GUSTO',
    analyzedAt: new Date().toISOString(),
    totalGross: 3000,
    totalNet: 2298.4,
    totalProviderTaxes: 701.6,
    totalTaxShieldTaxes: 701.6,
    totalVariance: 0,
    cleanCount: 1,
    warningCount: 0,
    criticalCount: 0,
    comparisons: [
      {
        employeeName: 'Alice Baker',
        employeeId: employeeIdValue,
        periodStart: '2026-08-01',
        periodEnd: '2026-08-15',
        checkDate: '2026-08-15',
        status: 'CLEAN',
        providerRow: {
          employeeName: 'Alice Baker',
          periodStart: '2026-08-01',
          periodEnd: '2026-08-15',
          checkDate: '2026-08-15',
          grossWages: 3000,
          fitWithheld: 350,
          ficaSsWithheld: 186,
          ficaMedWithheld: 43.5,
          stateWithheld: 92.1,
          localWithheld: 30,
          netPay: 2298.4,
        },
        variances: [],
        explanation: 'clean',
      },
    ],
    summaryExplanation: '1 row',
  };
}

describe('H14ae provider audit convert-to-runs route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Provider Convert LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@pvconv.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@pvconv.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@pvconv.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@pvconv.tax`, displayName: 'Inactive Owner', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    const inactiveSession = await createSession(inactiveOwner.id, inactiveOwner.memberships[0].id);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({
      where: { id: inactiveOwner.memberships[0].id },
      data: { status: 'DEACTIVATED' },
    });
    userIds.push(inactiveOwner.id);

    const emp = await prisma.employee.create({
      data: {
        companyId,
        firstName: 'Alice',
        lastName: 'Baker',
        email: `alice_${suffix}@pvconv.tax`,
        phone: '2155550100',
        ssnLastFour: '1234',
        employmentType: 'W2_EMPLOYEE',
        payRate: 3000,
        payFrequency: 'BI_WEEKLY',
        w4FilingStatus: 'SINGLE',
      },
    });
    employeeId = emp.id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.payrollRun.deleteMany({ where: { companyId } });
      await prisma.auditLogEntry.deleteMany({ where: { companyId } });
      await prisma.employee.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post(`/api/companies/${companyId}/provider-audit/convert-to-runs`, { report: makeReport(employeeId) });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/convert-to-runs`, { report: makeReport(employeeId) }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await post(`/api/companies/${companyId}/provider-audit/convert-to-runs`, { report: makeReport(employeeId) }, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('forbids cross-company access with 403', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/companies/other-company/provider-audit/convert-to-runs', { report: makeReport(employeeId) }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('rejects a missing report with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/convert-to-runs`, {}, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects invalid run dates with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/convert-to-runs`, {
      report: makeReport(employeeId),
      periodStart: '2026-08-15',
      periodEnd: '2026-08-01',
    }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects a report employee that does not belong to the company with 403', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/convert-to-runs`, {
      report: makeReport('00000000-0000-0000-0000-000000000000'),
    }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('converts a valid report into a draft payroll run', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post(`/api/companies/${companyId}/provider-audit/convert-to-runs`, {
      report: makeReport(employeeId),
    }, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.status).toBe('DRAFT');
    expect(res.body.stubsCreated).toBe(1);
    expect(typeof res.body.payrollRunId).toBe('string');
  });
});