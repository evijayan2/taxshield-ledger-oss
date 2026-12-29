import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { applyTenantScope, runWithTenant, getTenantCompanyId } from '../../server/tenantScope.js';
import { prisma } from '../../server/prisma.js';

describe('applyTenantScope', () => {
  it('injects companyId into read filters', () => {
    const scoped = applyTenantScope('Employee', 'findMany', { where: { isActive: true } }, 'comp-a');
    expect(scoped).toEqual({ where: { isActive: true, companyId: 'comp-a' } });
    const byId = applyTenantScope('Invoice', 'findUnique', { where: { id: 'inv-1' } }, 'comp-a');
    expect(byId.where).toEqual({ id: 'inv-1', companyId: 'comp-a' });
  });

  it('does not change models without a tenant column', () => {
    const args = { where: { email: 'a@b.test' } };
    expect(applyTenantScope('User', 'findFirst', args, 'comp-a')).toBe(args);
  });

  it('injects companyId on create and createMany rows', () => {
    expect(applyTenantScope('Employee', 'create', { data: { firstName: 'A' } }, 'comp-a').data).toEqual({
      firstName: 'A',
      companyId: 'comp-a',
    });
    const many = applyTenantScope('GeneralExpense', 'createMany', { data: [{ amount: 5 }, { amount: 6 }] }, 'comp-a');
    expect(many.data).toEqual([
      { amount: 5, companyId: 'comp-a' },
      { amount: 6, companyId: 'comp-a' },
    ]);
  });

  it('rejects writes that target another company', () => {
    expect(() =>
      applyTenantScope('Employee', 'create', { data: { companyId: 'comp-b' } }, 'comp-a')
    ).toThrow(/Cross-tenant write violation/);
    expect(() =>
      applyTenantScope('Invoice', 'update', { where: { id: 'inv-1' }, data: { companyId: 'comp-b' } }, 'comp-a')
    ).toThrow(/Cross-tenant write violation/);
    const safe = applyTenantScope('Invoice', 'update', { where: { id: 'inv-1' }, data: { status: 'PAID' } }, 'comp-a');
    expect(safe.where).toEqual({ id: 'inv-1', companyId: 'comp-a' });
  });

  it('scopes upsert on both where and create', () => {
    const scoped = applyTenantScope(
      'TaxFilingUploadTemplate',
      'upsert',
      { where: { id: 'tpl-1' }, create: { id: 'tpl-1' }, update: { isEnabled: true } },
      'comp-a'
    );
    expect(scoped.where).toEqual({ id: 'tpl-1', companyId: 'comp-a' });
    expect(scoped.create).toEqual({ id: 'tpl-1', companyId: 'comp-a' });
  });

  it('propagates companyId through async context', async () => {
    expect(getTenantCompanyId()).toBeUndefined();
    const seen = await runWithTenant('comp-a', async () => getTenantCompanyId());
    expect(seen).toBe('comp-a');
  });
});

describe('tenant-scoped Prisma client integration', () => {
  let companyA = '';
  let companyB = '';

  beforeEach(async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const companyData = (name: string, ein: string) => ({
      name,
      ein,
      stateTaxId: '99887766',
      address: '1 Main St',
      city: 'Philadelphia',
      state: 'PA',
      zip: '19103',
      ownerName: 'Owner',
      ownerEmail: 'owner@t.test',
    });
    const a = await prisma.company.create({ data: companyData(`Tenant A ${suffix}`, '11-1111111') });
    const b = await prisma.company.create({ data: companyData(`Tenant B ${suffix}`, '22-2222222') });
    companyA = a.id;
    companyB = b.id;
    await prisma.employee.create({
      data: { companyId: companyA, firstName: 'Alice', lastName: 'A', email: 'a@t.test', phone: '1', ssnLastFour: '1234', employmentType: 'W2_EMPLOYEE', payRate: 10, payFrequency: 'BI_WEEKLY', w4FilingStatus: 'SINGLE' },
    });
    await prisma.employee.create({
      data: { companyId: companyB, firstName: 'Bob', lastName: 'B', email: 'b@t.test', phone: '2', ssnLastFour: '5678', employmentType: 'W2_EMPLOYEE', payRate: 10, payFrequency: 'BI_WEEKLY', w4FilingStatus: 'SINGLE' },
    });
  });

  afterEach(async () => {
    if (companyA) await prisma.company.deleteMany({ where: { id: companyA } });
    if (companyB) await prisma.company.deleteMany({ where: { id: companyB } });
    companyA = '';
    companyB = '';
  });

  it('filters reads by the active company inside runWithTenant', async () => {
    const rows = await runWithTenant(companyA, () =>
      prisma.employee.findMany({ select: { firstName: true } })
    );
    expect(rows).toEqual([{ firstName: 'Alice' }]);
  });

  it('filters reads by the active company inside transactions', async () => {
    const rows = await runWithTenant(companyA, () =>
      prisma.$transaction((tx) => tx.employee.findMany({ select: { firstName: true } }))
    );
    expect(rows).toEqual([{ firstName: 'Alice' }]);
  });

  it('injects companyId on creates and blocks cross-tenant updates', async () => {
    const created = await runWithTenant(companyA, () =>
      prisma.employee.create({
        data: { firstName: 'New', lastName: 'Hire', email: 'new@t.test', phone: '3', ssnLastFour: '0000', employmentType: 'W2_EMPLOYEE', payRate: 10, payFrequency: 'BI_WEEKLY', w4FilingStatus: 'SINGLE' },
      })
    );
    expect(created.companyId).toBe(companyA);

    const foreign = await runWithTenant(companyB, () =>
      prisma.employee.findFirst({ where: { id: created.id } })
    );
    expect(foreign).toBeNull();

    const updateCount = await runWithTenant(companyB, () =>
      prisma.employee.updateMany({ where: { id: created.id }, data: { firstName: 'Hacked' } })
    );
    expect(updateCount.count).toBe(0);
  });
});
