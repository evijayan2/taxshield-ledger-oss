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
let companyAId = '';
let companyBId = '';
let ownerAId = '';
let ownerAMembershipId = '';
let employeeAId = '';
let employeeAMembershipId = '';
let otherEmployeeAId = '';
let employeeBId = '';
let inactiveUserId = '';
let inactiveMembershipId = '';
let inactiveToken = '';
const userIds: string[] = [];

async function request(
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<TestResult> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function employeeRecord(id: string, email: string, firstName: string) {
  return {
    id, firstName, lastName: 'Worker', email, phone: '555-0103', ssnLastFour: '1234',
    ssnEncrypted: 'encrypted-secret', routingNumber: '111000025', accountNumber: '999999',
    employmentType: 'W2_HOURLY', payRate: 25, payFrequency: 'BI_WEEKLY', w4FilingStatus: 'SINGLE',
    isActive: true,
  };
}

function companySnapshot(id: string, name: string, employees: unknown[]) {
  return {
    company: {
      id, name, entityType: 'LLC_SINGLE_MEMBER', ein: '12-3456789', stateTaxId: '12345678',
      address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
      ownerName: 'Owner', ownerEmail: `owner_${id}@data.tax`, payFrequency: 'BI_WEEKLY',
    },
    org: { id, name, ein: '12-3456789', address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103', payFrequency: 'BI_WEEKLY' },
    employees,
    payStubs: employees.map((e: any) => ({ id: `stub_${e.id}`, employeeId: e.id, netPay: 100 })),
    timesheets: employees.map((e: any) => ({ id: `ts_${e.id}`, employeeId: e.id, regularHours: 8 })),
    mileageLogs: employees.map((e: any) => ({ id: `mil_${e.id}`, employeeId: e.id, calculatedMiles: 10 })),
    travelExpenses: employees.map((e: any) => ({ id: `trv_${e.id}`, employeeId: e.id, amount: 20 })),
    generalExpenses: [{ id: `expense_${id}`, amount: 50 }],
    payrollRuns: [{ id: `run_${id}`, totalGross: 200 }],
    complianceTasks: [{ id: `task_${id}` }],
    auditLogs: [{ id: `audit_${id}`, action: 'UPDATE' }],
    customers: [{ id: `customer_${id}` }],
    invoices: [{ id: `invoice_${id}` }],
    w9Records: [{ id: `w9_${id}` }],
    contractorPayments: [{ id: `cp_${id}` }],
    bankBatches: [{ id: `batch_${id}` }],
    bankTransactions: [{ id: `tx_${id}` }],
    taxYears: [{ id: `ty_${id}`, year: 2026 }],
    activeTaxYear: 2026,
    payScheduleConfigs: [{ id: `psc_${id}` }],
    calendarPeriods: [{ id: `cpd_${id}` }],
  };
}

async function seedCompanySnapshot(companyId: string, data: unknown) {
  await prisma.appStateSnapshot.create({
    data: { id: `current_state:${companyId}`, data: data as any },
  });
}

describe('H14i /api/data access and scoping', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const makeCompany = async (label: string) => {
      const company = await prisma.company.create({
        data: {
          name: `Data ${label} LLC ${suffix}`, ein: '88-9900112', stateTaxId: '88990011',
          address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
          ownerName: 'Owner', ownerEmail: `owner_${label}_${suffix}@data.tax`, payFrequency: 'BI_WEEKLY',
        },
      });
      return company.id;
    };
    companyAId = await makeCompany('A');
    companyBId = await makeCompany('B');

    const ownerA = await prisma.user.create({
      data: {
        email: `owner_a_${suffix}@data.tax`, displayName: 'Owner A', isActive: true,
        memberships: { create: { companyId: companyAId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerAId = ownerA.id;
    ownerAMembershipId = ownerA.memberships[0].id;
    userIds.push(ownerA.id);

    const employeeUser = await prisma.user.create({
      data: {
        email: `employee_a_${suffix}@data.tax`, displayName: 'Employee A', isActive: true,
        memberships: { create: { companyId: companyAId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeAId = employeeUser.id;
    employeeAMembershipId = employeeUser.memberships[0].id;
    userIds.push(employeeUser.id);

    const inactiveUser = await prisma.user.create({
      data: {
        email: `inactive_a_${suffix}@data.tax`, displayName: 'Inactive A', isActive: true,
      },
    });
    const inactiveMembership = await prisma.companyMembership.create({
      data: { userId: inactiveUser.id, companyId: companyAId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() },
    });
    inactiveUserId = inactiveUser.id;
    inactiveMembershipId = inactiveMembership.id;
    userIds.push(inactiveUser.id);
    const inactiveSession = await createSession(inactiveUserId, inactiveMembershipId);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({
      where: { id: inactiveMembershipId },
      data: { status: 'DEACTIVATED' },
    });

    otherEmployeeAId = `other_emp_a_${suffix}`;
    employeeBId = `emp_b_${suffix}`;
    await seedCompanySnapshot(companyAId, companySnapshot(companyAId, `Data A LLC ${suffix}`, [
      employeeRecord(`own_emp_a_${suffix}`, employeeUser.email, 'Own'),
      employeeRecord(otherEmployeeAId, `other_a_${suffix}@data.tax`, 'Other'),
    ]));
    await seedCompanySnapshot(companyBId, companySnapshot(companyBId, `Data B LLC ${suffix}`, [
      employeeRecord(employeeBId, `emp_b_${suffix}@data.tax`, 'Company B'),
    ]));

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyAId || companyBId) {
      await prisma.appStateSnapshot.deleteMany({
        where: { id: { in: [`current_state:${companyAId}`, `current_state:${companyBId}`] } },
      });
    }
    if (companyAId) await prisma.company.deleteMany({ where: { id: companyAId } });
    if (companyBId) await prisma.company.deleteMany({ where: { id: companyBId } });
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
    resetPool();
  });

  it('GET /api/data rejects a request without a token with 401', async () => {
    const res = await request('GET', '/api/data');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('POST /api/data rejects a request without a token with 401', async () => {
    const res = await request('POST', '/api/data', { body: {} });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('POST /api/data forbids an employee caller with 403', async () => {
    const session = await createSession(employeeAId, employeeAMembershipId);
    const res = await request('POST', '/api/data', { token: session.opaqueToken, body: {} });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('GET /api/data rejects an inactive membership with 403', async () => {
    const res = await request('GET', '/api/data', { token: inactiveToken });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('GET /api/data returns only the owner company data with source postgres', async () => {
    const session = await createSession(ownerAId, ownerAMembershipId);
    const res = await request('GET', '/api/data', { token: session.opaqueToken });
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('postgres');
    expect(res.body.data.org.id).toBe(companyAId);
    const employeeIds = res.body.data.employees.map((e: any) => e.id);
    expect(employeeIds).toContain(`own_emp_a_${suffix}`);
    expect(employeeIds).toContain(otherEmployeeAId);
    expect(employeeIds).not.toContain(employeeBId);
    expect(JSON.stringify(res.body)).not.toContain(companyBId);
  });

  it('GET /api/data limits an employee to their own rows and safe company fields', async () => {
    const session = await createSession(employeeAId, employeeAMembershipId);
    const res = await request('GET', '/api/data', { token: session.opaqueToken });
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('postgres');
    const data = res.body.data;
    expect(Object.keys(data.company).sort()).toEqual([
      'address', 'city', 'id', 'name', 'payFrequency', 'state', 'zip',
    ]);
    expect(data.company.id).toBe(companyAId);
    expect(data.employees).toHaveLength(1);
    expect(data.employees[0].id).toBe(`own_emp_a_${suffix}`);
    expect(data.employees[0].ssnEncrypted).toBeUndefined();
    expect(data.employees[0].routingNumber).toBeUndefined();
    expect(data.employees[0].accountNumber).toBeUndefined();
    expect(data.payStubs.every((s: any) => s.employeeId === `own_emp_a_${suffix}`)).toBe(true);
    expect(data.payStubs).toHaveLength(1);
    expect(data.timesheets.every((t: any) => t.employeeId === `own_emp_a_${suffix}`)).toBe(true);
    expect(data.mileageLogs.every((m: any) => m.employeeId === `own_emp_a_${suffix}`)).toBe(true);
    expect(data.travelExpenses.every((t: any) => t.employeeId === `own_emp_a_${suffix}`)).toBe(true);
    for (const key of [
      'generalExpenses', 'payrollRuns', 'complianceTasks', 'auditLogs', 'customers',
      'invoices', 'w9Records', 'contractorPayments', 'bankBatches', 'bankTransactions',
    ]) {
      expect(data[key]).toEqual([]);
    }
  });

  it('POST /api/data rejects an invalid payload with 400 and leaves snapshot data unchanged', async () => {
    const session = await createSession(ownerAId, ownerAMembershipId);
    const before = await prisma.appStateSnapshot.findUnique({
      where: { id: `current_state:${companyAId}` },
    });
    const res = await request('POST', '/api/data', {
      token: session.opaqueToken,
      body: { employees: [{ payRate: 10 }] },
    });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);

    const after = await prisma.appStateSnapshot.findUnique({
      where: { id: `current_state:${companyAId}` },
    });
    expect(JSON.stringify(after?.data)).toBe(JSON.stringify(before?.data));
  });
});
