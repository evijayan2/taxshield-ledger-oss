import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { prisma } from '../../server/prisma.js';
import { saveAllDataToPostgres } from '../../server/dataService.js';
import { resetPool } from '../../server/db.js';

const companyId = `comp_c1_${Date.now()}`;
const employeeId = `${companyId}_emp`;
const runId = `${companyId}_run`;
const stubId = `${companyId}_stub`;
const w9Id = `${companyId}_w9`;
const taxLineId = `${companyId}_taxline`;

const baseStub = {
  id: stubId,
  payrollRunId: runId,
  employeeId,
  periodStart: '2026-08-01',
  periodEnd: '2026-08-15',
  payDate: '2026-08-20',
  hoursWorked: 80,
  overtimeHours: 0,
  hourlyRate: 25,
  grossEarnings: 2000,
  federalIncomeTax: 100,
  socialSecurityTax: 124,
  medicareTax: 29,
  stateCode: 'PA',
  localityCode: null,
  localityName: null,
  stateIncomeTax: 61,
  localIncomeTax: 20,
  localFlatTax: 0,
  totalEmployeeTaxes: 334,
  mileageReimbursement: 0,
  travelExpensesReimbursement: 0,
  totalReimbursements: 0,
  netPay: 1666,
  employerSocialSecurity: 124,
  employerMedicare: 29,
  employeePaUc: 0,
  employerStateUnemployment: 70,
  taxBreakdown: { note: 'bulk-save-test' },
  totalEmployerTaxes: 223,
  totalCompanyCost: 2223,
  disbursementMethod: 'ACH',
  disbursementStatus: 'PENDING',
};

function buildPayload(overrides: {
  firstName?: string;
  payRate?: number;
  totalGross?: number;
  netPay?: number;
  omitCollections?: boolean;
}) {
  const company = {
    name: 'C1 Regression LLC',
    entityType: 'LLC_SINGLE_MEMBER',
    ein: '12-3456789',
    stateTaxId: '99887766',
    address: '1 Main St',
    city: 'Philadelphia',
    state: 'PA',
    zip: '19103',
    ownerName: 'Test Owner',
    ownerEmail: 'c1-owner@example.com',
    payFrequency: 'BI_WEEKLY',
    stateFilingFrequency: 'MONTHLY',
  };
  const employee = {
    id: employeeId,
    firstName: overrides.firstName ?? 'Original',
    lastName: 'Worker',
    email: 'worker@example.com',
    phone: '2155550100',
    ssnLastFour: '1234',
    employmentType: 'W2_EMPLOYEE',
    payRate: overrides.payRate ?? 25,
    payFrequency: 'BI_WEEKLY',
    w4FilingStatus: 'SINGLE',
  };
  const payrollRun = {
    id: runId,
    periodStart: '2026-08-01',
    periodEnd: '2026-08-15',
    payDate: '2026-08-20',
    status: 'DRAFT',
    totalGross: overrides.totalGross ?? 2000,
    totalEmployeeTaxes: 334,
    totalReimbursements: 0,
    totalNetPay: 1666,
    totalEmployerTaxes: 223,
    totalCompanyCost: 2223,
    stubsCount: 1,
  };
  const payStub = { ...baseStub, netPay: overrides.netPay ?? baseStub.netPay };
  if (overrides.omitCollections) {
    return { company, payStubs: [payStub] };
  }
  return { company, employees: [employee], payrollRuns: [payrollRun], payStubs: [payStub] };
}

async function cleanup(): Promise<void> {
  await prisma.appStateSnapshot.deleteMany({ where: { id: `current_state:${companyId}` } });
  await prisma.company.deleteMany({ where: { id: companyId } });
}

async function seedChildRecords(): Promise<void> {
  await prisma.formW9Record.create({
    data: {
      id: w9Id,
      companyId,
      employeeId,
      taxClassification: 'INDIVIDUAL_SOLE_PROPRIETOR',
      tinType: 'SSN',
      tinMasked: '***-**-1234',
      tinEncrypted: 'enc:v1:test-placeholder',
      address: '1 Main St',
      city: 'Philadelphia',
      state: 'PA',
      zipCode: '19103',
      certifiedSignature: 'Test Worker',
      certifiedAt: new Date('2026-01-15T12:00:00Z'),
    },
  });
  await prisma.payStubTaxLine.create({
    data: {
      id: taxLineId,
      payStubId: stubId,
      jurisdictionType: 'FEDERAL',
      jurisdictionCode: 'US-FED',
      jurisdictionName: 'Federal',
      taxableWages: 2000,
      taxRate: 0.062,
      taxWithheld: 124,
    },
  });
}

describe('Bulk save C1 regression', () => {
  beforeEach(async () => {
    await cleanup();
  });

  afterEach(async () => {
    await cleanup();
  });

  afterAll(() => {
    resetPool();
  });

  it('upserts employees and payroll runs in place and keeps cascaded child records', async () => {
    const first = await saveAllDataToPostgres(buildPayload({}), companyId);
    expect(first.success).toBe(true);
    await seedChildRecords();

    const beforeEmp = await prisma.employee.findUnique({ where: { id: employeeId } });
    expect(beforeEmp).not.toBeNull();

    const second = await saveAllDataToPostgres(
      buildPayload({ firstName: 'Updated', payRate: 30, totalGross: 2400, netPay: 1900 }),
      companyId
    );
    expect(second.success).toBe(true);

    const emp = await prisma.employee.findUnique({ where: { id: employeeId } });
    expect(emp?.firstName).toBe('Updated');
    expect(emp?.payRate).toBe(30);
    expect(emp?.createdAt.toISOString()).toBe(beforeEmp?.createdAt.toISOString());

    const run = await prisma.payrollRun.findUnique({ where: { id: runId } });
    expect(run?.totalGross).toBe(2400);
    const stub = await prisma.payStub.findUnique({ where: { id: stubId } });
    expect(stub?.netPay).toBe(1900);

    expect(await prisma.employee.count({ where: { companyId } })).toBe(1);
    expect(await prisma.payrollRun.count({ where: { companyId } })).toBe(1);

    const w9 = await prisma.formW9Record.findUnique({ where: { id: w9Id } });
    expect(w9?.employeeId).toBe(employeeId);
    const taxLine = await prisma.payStubTaxLine.findUnique({ where: { id: taxLineId } });
    expect(taxLine?.payStubId).toBe(stubId);
  });

  it('keeps rows omitted from the payload because bulk save never deletes', async () => {
    const first = await saveAllDataToPostgres(buildPayload({}), companyId);
    expect(first.success).toBe(true);
    await seedChildRecords();

    const second = await saveAllDataToPostgres(buildPayload({ omitCollections: true }), companyId);
    expect(second.success).toBe(true);

    expect(await prisma.employee.findUnique({ where: { id: employeeId } })).not.toBeNull();
    expect(await prisma.payrollRun.findUnique({ where: { id: runId } })).not.toBeNull();
    expect(await prisma.formW9Record.findUnique({ where: { id: w9Id } })).not.toBeNull();
    expect(await prisma.payStubTaxLine.findUnique({ where: { id: taxLineId } })).not.toBeNull();
  });
});
