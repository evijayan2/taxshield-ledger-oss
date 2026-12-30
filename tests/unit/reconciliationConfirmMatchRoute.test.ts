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
let inactiveToken = '';
let bankTransactionId = '';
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

describe('H14q reconciliation confirm-match route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `Recon LLC ${suffix}`, ein: '77-8899001', stateTaxId: '77889900',
        address: '9 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@recon.tax`, payFrequency: 'BI_WEEKLY',
      },
    });
    companyId = company.id;

    const owner = await prisma.user.create({
      data: {
        email: `owner_${suffix}@recon.tax`, displayName: 'Owner', isActive: true,
        memberships: { create: { companyId, role: 'OWNER', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    ownerUserId = owner.id;
    ownerMembershipId = owner.memberships[0].id;
    userIds.push(owner.id);

    const employee = await prisma.user.create({
      data: {
        email: `employee_${suffix}@recon.tax`, displayName: 'Employee', isActive: true,
        memberships: { create: { companyId, role: 'EMPLOYEE', status: 'ACTIVE', acceptedAt: new Date() } },
      },
      include: { memberships: true },
    });
    employeeUserId = employee.id;
    employeeMembershipId = employee.memberships[0].id;
    userIds.push(employee.id);

    const inactive = await prisma.user.create({
      data: {
        email: `inactive_${suffix}@recon.tax`, displayName: 'Inactive Owner', isActive: true,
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

    const batch = await prisma.bankImportBatch.create({
      data: {
        companyId, fileName: 'import.csv', totalRows: 1, netAmount: 10,
      },
    });
    const tx = await prisma.bankTransaction.create({
      data: {
        companyId, batchId: batch.id, fingerprint: `fp_${suffix}`, postedDate: '2026-01-01',
        rawDescription: 'Test transaction', cleanPayee: 'Test', amount: 10,
        transactionType: 'DEBIT',
      },
    });
    bankTransactionId = tx.id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) {
      await prisma.auditLogEntry.deleteMany({ where: { companyId } });
      await prisma.bankTransaction.deleteMany({ where: { companyId } });
      await prisma.bankImportBatch.deleteMany({ where: { companyId } });
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
    resetPool();
  });

  it('rejects a request without a token with 401', async () => {
    const res = await post('/api/reconciliation/confirm-match', {
      bankTxId: bankTransactionId, entityId: 'inv_1', entityType: 'INVOICE',
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHENTICATED');
  });

  it('forbids an employee caller with 403', async () => {
    const session = await createSession(employeeUserId, employeeMembershipId);
    const res = await post('/api/reconciliation/confirm-match', {
      bankTxId: bankTransactionId, entityId: 'inv_1', entityType: 'INVOICE',
    }, session.opaqueToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it('rejects an inactive membership with 403', async () => {
    const res = await post('/api/reconciliation/confirm-match', {
      bankTxId: bankTransactionId, entityId: 'inv_1', entityType: 'INVOICE',
    }, inactiveToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('rejects missing bankTransactionId or entityId with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    for (const body of [
      { entityId: 'inv_1', entityType: 'INVOICE' },
      { bankTxId: bankTransactionId, entityType: 'INVOICE' },
    ]) {
      const res = await post('/api/reconciliation/confirm-match', body, session.opaqueToken);
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
  });

  it('rejects an invalid entityType with 400', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/reconciliation/confirm-match', {
      bankTxId: bankTransactionId, entityId: 'inv_1', entityType: 'INVALID',
    }, session.opaqueToken);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 404 for an unknown bank transaction', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/reconciliation/confirm-match', {
      bankTxId: '00000000-0000-0000-0000-000000000000', entityId: 'inv_1', entityType: 'INVOICE',
    }, session.opaqueToken);
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('confirms a match for an existing bank transaction', async () => {
    const session = await createSession(ownerUserId, ownerMembershipId);
    const res = await post('/api/reconciliation/confirm-match', {
      bankTxId: bankTransactionId, entityId: 'inv_1', entityType: 'INVOICE', notes: '  matched  ',
    }, session.opaqueToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.bankTxId).toBe(bankTransactionId);

    const tx = await prisma.bankTransaction.findUnique({ where: { id: bankTransactionId } });
    expect(tx?.reconciliationStatus).toBe('MATCHED');
    expect(tx?.matchedEntityType).toBe('INVOICE');
    expect(tx?.matchedEntityId).toBe('inv_1');
    expect(tx?.matchNotes).toBe('matched');
  });
});