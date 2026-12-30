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

async function put(path: string, body: unknown, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const validBody = {
  portalLabel: 'PA Local EIT — Keystone Collections Group',
  jurisdiction: 'PA-LOCAL',
  fileFormat: 'CSV',
  isEnabled: true,
  templateFileName: 'keystone-eit.csv',
  templateContent: 'TaxYear,Quarter,GrossWages,EITWithheld\n',
  businessLocationPsd: '150302',
};

describe('H14ac upload template upsert route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Upload Template LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@upltpl.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@upltpl.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@upltpl.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactive = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@upltpl.tax`, displayName: 'Inactive Member', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    inactiveUserId = inactive.id;
    inactiveMembershipId = inactive.memberships[0].id;
    userIds.push(inactive.id);
    const inactiveSession = await createSession(inactiveUserId, inactiveMembershipId);
    inactiveToken = inactiveSession.opaqueToken;
    await prisma.companyMembership.update({
      where: { id: inactiveMembershipId },
      data: { status: 'DEACTIVATED' },
    });

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.auditLogEntry.deleteMany({ where: { companyId } });
      await prisma.taxFilingUploadTemplate.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await put(`/api/companies/${companyId}/upload-templates/PA_KEYSTONE_EIT`, validBody);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await put(`/api/companies/${companyId}/upload-templates/PA_KEYSTONE_EIT`, validBody, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('forbids an inactive membership with 403', async () => {
    const res = await put(`/api/companies/${companyId}/upload-templates/PA_KEYSTONE_EIT`, validBody, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('forbids cross-company access with 403', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await put('/api/companies/other-company/upload-templates/PA_KEYSTONE_EIT', validBody, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('rejects an invalid portalKey with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await put(`/api/companies/${companyId}/upload-templates/!!!`, validBody, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects missing required fields with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await put(`/api/companies/${companyId}/upload-templates/PA_KEYSTONE_EIT`, {
      jurisdiction: 'PA-LOCAL',
      isEnabled: true,
      templateFileName: 'keystone-eit.csv',
      templateContent: 'TaxYear,Quarter,GrossWages,EITWithheld\n',
    }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('rejects an enabled template without a file with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await put(`/api/companies/${companyId}/upload-templates/PA_KEYSTONE_EIT`, {
      portalLabel: 'PA Local EIT — Keystone Collections Group',
      jurisdiction: 'PA-LOCAL',
      isEnabled: true,
      templateFileName: '',
      templateContent: '',
    }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('saves a valid upload template', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await put(`/api/companies/${companyId}/upload-templates/PA_KEYSTONE_EIT`, validBody, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.template.portalKey).toBe('PA_KEYSTONE_EIT');
    expect(Array.isArray(res.body.warnings)).toBe(true);
  });
});