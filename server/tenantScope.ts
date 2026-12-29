import { AsyncLocalStorage } from 'node:async_hooks';

interface TenantStore {
  companyId: string;
}

const tenantStorage = new AsyncLocalStorage<TenantStore>();

/**
 * Models that carry a companyId column and must always be filtered by tenant.
 * CompanyMembership and PasswordResetToken stay outside because auth flows
 * resolve memberships and reset tokens before a tenant context exists.
 */
export const TENANT_SCOPED_MODELS = new Set([
  'CompanyAddressHistory',
  'TaxYear',
  'AuditLogEntry',
  'Employee',
  'MileageLog',
  'TravelExpense',
  'GeneralExpense',
  'PayrollRun',
  'ComplianceTask',
  'PayScheduleConfig',
  'PayrollCalendarPeriod',
  'CapitalAsset',
  'HomeOfficeExpense',
  'Customer',
  'Invoice',
  'FormW9Record',
  'ContractorPayment',
  'BankImportBatch',
  'BankTransaction',
  'BenefitPlan',
  'EmployeeDeduction',
  'PayrollTaxLiability',
  'TaxPaymentAllocation',
  'AchBatch',
  'CompanyTaxSetting',
  'ExperienceRateHistory',
  'TaxFilingUploadTemplate',
  'W9InviteToken',
]);

const READ_OPERATIONS = new Set([
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);

const WHERE_WRITE_OPERATIONS = new Set(['update', 'updateMany', 'delete', 'deleteMany']);

/**
 * Runs a callback with the authenticated companyId bound to async context.
 */
export function runWithTenant<T>(companyId: string | undefined, fn: () => T): T {
  if (!companyId) return fn();
  return tenantStorage.run({ companyId }, fn);
}

/**
 * Returns the companyId bound to the current async context, if any.
 */
export function getTenantCompanyId(): string | undefined {
  return tenantStorage.getStore()?.companyId;
}

function assertNoForeignCompany(
  value: unknown,
  companyId: string,
  model: string,
  operation: string
): void {
  if (value === undefined || value === null) return;
  if (typeof value === 'object') {
    const nested = (value as Record<string, unknown>).set ?? (value as Record<string, unknown>).create;
    if (nested !== undefined) {
      assertNoForeignCompany(nested, companyId, model, operation);
      return;
    }
  }
  if (value !== companyId) {
    throw new Error(`Cross-tenant write violation in ${model}.${operation}.`);
  }
}

/**
 * Applies tenant scoping to Prisma operation arguments for one model call.
 */
export function applyTenantScope(
  model: string | undefined,
  operation: string,
  args: any,
  companyId: string
): any {
  if (!model || !TENANT_SCOPED_MODELS.has(model)) return args;
  const scoped = args && typeof args === 'object' ? { ...args } : {};

  if (READ_OPERATIONS.has(operation) || WHERE_WRITE_OPERATIONS.has(operation)) {
    if (scoped.data) {
      assertNoForeignCompany(scoped.data.companyId, companyId, model, operation);
    }
    return { ...scoped, where: { ...(scoped.where || {}), companyId } };
  }

  if (operation === 'create') {
    assertNoForeignCompany(scoped.data?.companyId, companyId, model, operation);
    return { ...scoped, data: { ...(scoped.data || {}), companyId } };
  }

  if (operation === 'createMany') {
    const rows = Array.isArray(scoped.data) ? scoped.data : [scoped.data];
    for (const row of rows) {
      assertNoForeignCompany(row?.companyId, companyId, model, operation);
    }
    return { ...scoped, data: rows.map((row: any) => ({ ...(row || {}), companyId })) };
  }

  if (operation === 'upsert') {
    assertNoForeignCompany(scoped.create?.companyId, companyId, model, operation);
    assertNoForeignCompany(scoped.update?.companyId, companyId, model, operation);
    return {
      ...scoped,
      where: { ...(scoped.where || {}), companyId },
      create: { ...(scoped.create || {}), companyId },
      update: scoped.update || {},
    };
  }

  return scoped;
}

const TENANT_MODEL_DELEGATES = new Map<string, string>(
  Array.from(TENANT_SCOPED_MODELS).map((name) => [name[0].toLowerCase() + name.slice(1), name])
);

/**
 * Wraps one Prisma model delegate so every call scopes its arguments to the
 * companyId from the current async context. No per-company client is cached.
 */
function wrapTenantDelegate(delegate: any, model: string): any {
  return new Proxy(delegate, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: any[]) => {
        const companyId = getTenantCompanyId();
        if (!companyId || args.length === 0) {
          return value.apply(target, args);
        }
        const [operationArgs, ...rest] = args;
        const scopedArgs = applyTenantScope(model, String(prop), operationArgs, companyId);
        return value.apply(target, [scopedArgs, ...rest]);
      };
    },
  });
}

/**
 * Wraps a Prisma client so tenant-scoped operations inside runWithTenant()
 * always filter reads and writes by the active companyId.
 * Tenant scoping happens in the model delegate at call time, so the same
 * client handles every company without creating or caching extra clients.
 */
export function withTenantScoping<T extends object>(client: T): T {
  const wrapClient = (target: any): any => {
    const delegateCache = new Map<string, any>();
    return new Proxy(target, {
      get(obj, prop) {
        if (prop === 'then') return undefined;
        if (prop === '$transaction') {
          return (...args: any[]) => {
            if (typeof args[0] === 'function') {
              const callback = args[0];
              const rest = args.slice(1);
              return obj.$transaction((tx: any) => callback(wrapClient(tx)), ...rest);
            }
            return obj.$transaction(...args);
          };
        }
        if (typeof prop === 'string' && TENANT_MODEL_DELEGATES.has(prop)) {
          const modelName = TENANT_MODEL_DELEGATES.get(prop)!;
          const delegate = Reflect.get(obj, prop, obj);
          if (delegate && typeof delegate === 'object') {
            let wrapped = delegateCache.get(prop);
            if (!wrapped) {
              wrapped = wrapTenantDelegate(delegate, modelName);
              delegateCache.set(prop, wrapped);
            }
            return wrapped;
          }
        }
        const value = Reflect.get(obj, prop, obj);
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
  };
  return wrapClient(client) as T;
}
