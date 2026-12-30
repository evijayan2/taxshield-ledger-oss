import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';
import { createSession } from '../../server/auth/session.js';
import { resetPool } from '../../server/db.js';
import { encryptString } from 'taxshield-ledger-core';

interface TestResult { status: number; body: string; headers: Headers; }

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
let batchId = '';
const userIds: string[] = [];
const fileContent = 'NACHA TEST FILE CONTENT';

async function getText(path: string, token?: string): Promise<TestResult> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers });
  return { status: res.status, body: await res.text(), headers: res.headers };
}

describe('H14ab ACH batch download route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `ACH Download LLC ${suffix}`, ein: '12-3456789', stateTaxId: '12345678',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@achdl.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@achdl.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@achdl.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactiveOwner = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@achdl.tax`, displayName: 'Inactive Owner', isActive: true,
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

    const batch = await prisma.achBatch.create({
      data: {
        companyId,
        batchType: 'PPD',
        effectiveEntryDate: new Date('2026-11-20'),
        entryCount: 1,
        totalAmount: 100,
        fileContentEncrypted: encryptString(fileContent),
        fileHashSha256: `hash_${suffix}`,
        status: 'GENERATED',
      },
    });
    batchId = batch.id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) await prisma.achBatch.deleteMany({ where: { companyId } });
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await getText(`/api/companies/${companyId}/ach-batches/${batchId}/download`);
    expect(res.status).toBe(401);
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await getText(`/api/companies/${companyId}/ach-batches/${batchId}/download`, session.opaqueToken);
    expect(res.status).toBe(403);
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await getText(`/api/companies/${companyId}/ach-batches/${batchId}/download`, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body).toContain('MEMBERSHIP_INACTIVE');
  });

  it('forbids cross-company access with 403', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await getText(`/api/companies/other-company/ach-batches/${batchId}/download`, session.opaqueToken);
    expect(res.status).toBe(403);
  });

  it('returns 404 for a missing batch', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await getText(`/api/companies/${companyId}/ach-batches/missing-batch/download`, session.opaqueToken);
    expect(res.status).toBe(404);
  });

  it('returns the decrypted file content for an existing batch', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await getText(`/api/companies/${companyId}/ach-batches/${batchId}/download`, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.body).toBe(fileContent);
  });
});