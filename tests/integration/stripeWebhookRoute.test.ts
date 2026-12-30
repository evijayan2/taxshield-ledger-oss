import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';

const WEBHOOK_SECRET = 'whsec_test_payment_intent_secret';

function signPayload(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

async function seedInvoice(): Promise<{ companyId: string; invoiceId: string; taxYearId: string }> {
  const company = await prisma.company.create({
    data: {
      name: `Stripe PI LLC ${Date.now()}`,
      ein: '12-3456789',
      stateTaxId: '99887766',
      address: '1 Main St',
      city: 'Philadelphia',
      state: 'PA',
      zip: '19103',
      ownerName: 'Owner',
      ownerEmail: 'owner@stripe.test',
    },
  });
  const taxYear = await prisma.taxYear.create({
    data: { companyId: company.id, year: 2026, status: 'ACTIVE' },
  });
  const customer = await prisma.customer.create({
    data: { companyId: company.id, name: 'Customer Co', email: 'billing@customer.test' },
  });
  const invoice = await prisma.invoice.create({
    data: ({
      companyId: company.id,
      customerId: customer.id,
      taxYearId: taxYear.id,
      invoiceNumber: `INV-2026-${Date.now()}`,
      issueDate: '2026-11-01',
      dueDate: '2026-11-30',
      status: 'SENT',
      subtotal: 125.5,
      totalAmount: 125.5,
      amountPaid: 0,
    }) as any,
  });
  return { companyId: company.id, invoiceId: invoice.id, taxYearId: taxYear.id };
}

describe('Stripe webhook payment_intent.succeeded route', () => {
  let server: Server;
  let baseUrl: string;
  let companyId = '';
  const originalSecret = process.env.STRIPE_WEBHOOK_SECRET;

  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    const app = createServerApp();
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    if (originalSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = originalSecret;
  });

  beforeEach(() => {
    companyId = '';
  });

  afterEach(async () => {
    if (companyId) {
      await prisma.invoice.deleteMany({ where: { companyId } });
      await prisma.company.deleteMany({ where: { id: companyId } });
    }
  });

  it('settles an invoice when Stripe sends payment_intent.succeeded', async () => {
    const seeded = await seedInvoice();
    companyId = seeded.companyId;

    const event = {
      id: `evt_pi_${Date.now()}`,
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_test_123',
          object: 'payment_intent',
          status: 'succeeded',
          amount: 20000,
          amount_received: 12550,
          currency: 'usd',
          metadata: {
            companyId: seeded.companyId,
            invoiceId: seeded.invoiceId,
            taxYearId: seeded.taxYearId,
            paymentMethodType: 'card',
          },
        },
      },
    };
    const payload = JSON.stringify(event);

    const res = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': signPayload(payload, WEBHOOK_SECRET),
      },
      body: payload,
    });
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.received).toBe(true);
    expect(body.result.isDuplicate).toBe(false);
    expect(body.result.grossAmount).toBe(125.5);
    expect(body.result.merchantFee).toBe(3.94);

    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: seeded.invoiceId } });
    expect(invoice.status).toBe('PAID');
    expect(invoice.amountPaid).toBe(125.5);
    expect(invoice.stripePaymentId).toBe('pi_test_123');

    const fee = await prisma.generalExpense.findFirst({
      where: { companyId: seeded.companyId, category: 'COMMISSIONS_AND_FEES' },
    });
    expect(fee?.amount).toBe(394 / 100);
  });
});
