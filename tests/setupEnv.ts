/**
 * Test environment setup.
 * Falls back to a local test database when `DATABASE_URL` is not set.
 * An explicit `DATABASE_URL` (for example in CI) always wins.
 * Prepare the fallback database once with:
 *   createdb taxshield_ledger_test
 *   DATABASE_URL=postgresql://$USER@localhost:5432/taxshield_ledger_test pnpm prisma migrate deploy
 */
const LOCAL_TEST_DATABASE_URL = `postgresql://${process.env.USER || process.env.LOGNAME || 'postgres'}@localhost:5432/taxshield_ledger_test`;

if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = LOCAL_TEST_DATABASE_URL;
  console.warn(`[tests] DATABASE_URL not set; using local test database ${LOCAL_TEST_DATABASE_URL}`);
}
