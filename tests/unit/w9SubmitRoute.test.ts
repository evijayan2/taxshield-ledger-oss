import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';

interface TestResult { status: number; body: any; }

let server: http.Server;
let baseUrl = '';
let suffix = '';
let companyId = '';
let employeeCounter = 0;

async function postSubmit(body: unknown): Promise<TestResult> {
  const res = await fetch(`${baseUrl}/api/onboard/w9/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function validBody(token: string) {
  return {
    token,
    businessName: 'Contractor Business LLC',
    taxClassification: 'INDIVIDUAL_SOLE_PROPRIETOR',
    tinType: 'SSN',
    tin: '123-45-6789',
    address: '10 Main St',
    city: 'Philadelphia',
    state: 'PA',
    zipCode: '19103',
    certifiedSignature: 'Alex Contractor',
  };
}

async function makeEmployee() {
  employeeCounter += 1;
  return prisma.employee.create({
    data: {
      companyId, firstName: 'Form', lastName: `Worker${employeeCounter}`,
      email: `worker_${employeeCounter}_${suffix}@w9submit.tax`, phone: '555-0102',
      ssnLastFour: '6789', payRate: 30, payFrequency: 'BI_WEEKLY', employmentType: 'W2_HOURLY',
      w4FilingStatus: 'SINGLE',
    },
  });
}

async function makeW9Token(
  employeeId: string,
  options: { usedAt?: Date; expiresAt?: Date; rawToken?: string } = {}
) {
  const rawToken = options.rawToken ?? crypto.randomBytes(32).toString('hex');
  await prisma.w9InviteToken.create({
    data: {
      tokenHash: sha256(rawToken),
      companyId,
      employeeId,
      contractorName: 'Alex Contractor',
      companyName: `W9 Submit LLC ${suffix}`,
      expiresAt: options.expiresAt ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      usedAt: options.usedAt,
    },
  });
  return rawToken;
}

describe('H14h W-9 submission route', () => {
  beforeAll(async () => {
    suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const company = await prisma.company.create({
      data: {
        name: `W9 Submit LLC ${suffix}`, ein: '77-8899001', stateTaxId: '77889900',
        address: '8 Main St', city: 'Philadelphia', state: 'PA', zip: '19103',
        ownerName: 'Owner', ownerEmail: `owner_${suffix}@w9submit.tax`,
      },
    });
    companyId = company.id;

    server = http.createServer(createServerApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (companyId) await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.$disconnect();
  });

  it('rejects missing required certification fields with 400', async () => {
    const base = validBody('dummy-token');
    const required = [
      'token', 'tin', 'certifiedSignature', 'address', 'city', 'state', 'zipCode',
    ];
    for (const field of required) {
      const body: Record<string, unknown> = { ...base };
      delete body[field];
      const res = await postSubmit(body);
      expect(res.status).toBe(400);
    }
  });

  it('rejects invalid tinType, taxClassification, state, and ZIP with 400', async () => {
    const base = validBody('dummy-token');
    for (const body of [
      { ...base, tinType: 'PASSPORT' },
      { ...base, taxClassification: 'UNKNOWN_CLASS' },
      { ...base, state: 'ZZ' },
      { ...base, zipCode: 'abc' },
    ]) {
      const res = await postSubmit(body);
      expect(res.status).toBe(400);
    }
  });

  it('rejects invalid SSN and EIN values with 400', async () => {
    const base = validBody('dummy-token');
    for (const body of [
      { ...base, tinType: 'SSN', tin: '000-00-0000' },
      { ...base, tinType: 'EIN', tin: '12-345' },
    ]) {
      const res = await postSubmit(body);
      expect(res.status).toBe(400);
    }
  });

  it('rejects an unknown token with 404', async () => {
    const res = await postSubmit(validBody('unknown-token-value'));
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('rejects used and expired tokens with 410', async () => {
    const usedEmployee = await makeEmployee();
    const expiredEmployee = await makeEmployee();
    const used = await makeW9Token(usedEmployee.id, { usedAt: new Date() });
    const expired = await makeW9Token(expiredEmployee.id, { expiresAt: new Date(Date.now() - 1000) });
    for (const token of [used, expired]) {
      const res = await postSubmit(validBody(token));
      expect(res.status).toBe(410);
      expect(res.body.success).toBe(false);
    }
    expect(await prisma.formW9Record.count({
      where: { employeeId: { in: [usedEmployee.id, expiredEmployee.id] } },
    })).toBe(0);
  });

  it('certifies a valid submission, records the W-9, and marks the token used', async () => {
    const employee = await makeEmployee();
    const token = await makeW9Token(employee.id);
    const res = await postSubmit(validBody(token));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.w9Record.id).toBeTruthy();
    expect(res.body.w9Record.tinType).toBe('SSN');
    expect(res.body.w9Record.tinMasked).toBe('***-**-6789');
    expect(res.body.w9Record.is1099Eligible).toBe(true);
    expect(res.body.w9Record.certifiedAt).toBeTruthy();

    const record = await prisma.formW9Record.findUnique({ where: { employeeId: employee.id } });
    expect(record?.companyId).toBe(companyId);
    expect(record?.taxClassification).toBe('INDIVIDUAL_SOLE_PROPRIETOR');
    expect(record?.tinEncrypted).toBeTruthy();
    expect(record?.tinEncrypted).not.toContain('123456789');
    const tokenRecord = await prisma.w9InviteToken.findUnique({ where: { tokenHash: sha256(token) } });
    expect(tokenRecord?.usedAt).not.toBeNull();
  });

  it('returns only the minimal DTO without full TIN, encrypted TIN, or IP address', async () => {
    const employee = await makeEmployee();
    const token = await makeW9Token(employee.id);
    const res = await postSubmit(validBody(token));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.w9Record).sort()).toEqual([
      'certifiedAt', 'id', 'is1099Eligible', 'tinMasked', 'tinType',
    ]);
    const record = await prisma.formW9Record.findUnique({ where: { employeeId: employee.id } });
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('123-45-6789');
    expect(serialized).not.toContain('123456789');
    expect(serialized).not.toContain(record!.tinEncrypted);
    expect(serialized).not.toContain('ipAddress');
    expect(serialized).not.toContain('tinEncrypted');
  });

  it('rejects a replayed token with 410 and creates no second W-9 record', async () => {
    const employee = await makeEmployee();
    const token = await makeW9Token(employee.id);
    const first = await postSubmit(validBody(token));
    expect(first.status).toBe(200);

    const second = await postSubmit({ ...validBody(token), certifiedSignature: 'Second Signature' });
    expect(second.status).toBe(410);
    expect(second.body.success).toBe(false);
    const records = await prisma.formW9Record.findMany({ where: { employeeId: employee.id } });
    expect(records).toHaveLength(1);
    expect(records[0].certifiedSignature).toBe('Alex Contractor');
  });
});
