/**
 * Re-exports the single shared Prisma client from taxshield-ledger-core.
 * Both repositories use the same schema and migrations, so this server
 * must not create a second connection pool or a second generated client.
 */
export { prisma } from 'taxshield-ledger-core';
