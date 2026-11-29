import { describe, it, expect, vi, beforeEach } from 'vitest';

const { createMock, logErrorMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  logErrorMock: vi.fn(),
}));

vi.mock('../../src/lib/prisma', () => ({
  prisma: {
    auditLogEntry: {
      create: createMock,
    },
  },
}));

vi.mock('../../src/lib/logger', () => ({
  logInfo: vi.fn(),
  logError: logErrorMock,
}));

import { recordAuditLog } from '../../src/lib/audit';

describe('OSS recordAuditLog PII and credential sanitization', () => {
  beforeEach(() => {
    createMock.mockReset();
    createMock.mockResolvedValue({ id: 'audit-1' });
  });

  it('recursively masks sensitive PII and credential keys in previousState and newState', async () => {
    await recordAuditLog({
      companyId: 'comp-1',
      entityType: 'EMPLOYEE',
      entityId: 'emp-1',
      action: 'UPDATE',
      actorId: 'user-1',
      previousState: {
        firstName: 'Jane',
        ssn: '123-45-6789',
        tin: '12-3456789',
        bank: {
          accountNumber: '000123456',
          routingNumber: '021000021',
        },
      },
      newState: {
        password: 'secret-pw',
        passwordHash: 'hash-val',
        secret: 's3cr3t',
        token: 'tok-1',
        accessToken: 'acc-1',
        refreshToken: 'ref-1',
        items: [{ SSN: '999-99-9999', label: 'keep-me' }],
      },
      reason: 'Sanitization test',
    });

    expect(createMock).toHaveBeenCalledTimes(1);
    const callData = createMock.mock.calls[0][0].data;

    expect(callData.previousState).toEqual({
      firstName: 'Jane',
      ssn: '••••',
      tin: '••••',
      bank: {
        accountNumber: '••••',
        routingNumber: '••••',
      },
    });

    expect(callData.newState).toEqual({
      password: '••••',
      passwordHash: '••••',
      secret: '••••',
      token: '••••',
      accessToken: '••••',
      refreshToken: '••••',
      items: [{ SSN: '••••', label: 'keep-me' }],
    });
  });

  it('rethrows when audit persistence fails without logging raw secrets', async () => {
    createMock.mockRejectedValueOnce(new Error('DB connection lost'));
    logErrorMock.mockReset();

    await expect(
      recordAuditLog({
        companyId: 'comp-1',
        entityType: 'EMPLOYEE',
        entityId: 'emp-1',
        action: 'UPDATE',
        actorId: 'user-1',
        newState: { ssn: '123-45-6789', password: 'raw-password' },
      })
    ).rejects.toThrow('Audit log entry failed for EMPLOYEE:emp-1: DB connection lost');

    expect(logErrorMock).toHaveBeenCalledTimes(1);
    const loggedContext = JSON.stringify(logErrorMock.mock.calls[0][2]);
    expect(loggedContext).not.toContain('123-45-6789');
    expect(loggedContext).not.toContain('raw-password');
  });
});
