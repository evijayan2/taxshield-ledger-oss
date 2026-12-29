import { prisma as sharedPrisma } from 'taxshield-ledger-core';
import { withTenantScoping } from './tenantScope.js';

/**
 * Single shared Prisma client with centralized tenant scoping.
 * Both repositories use the same schema and migrations, so this server
 * must not create a second connection pool or a second generated client.
 */
export const prisma = withTenantScoping(sharedPrisma) as typeof sharedPrisma;
