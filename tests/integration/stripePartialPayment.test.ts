import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../../server.js';
import { prisma } from '../../server/prisma.js';

const WEBHOOK_SECRET = 'whsec_test_partial_payment_secret';

function signPayload(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

async function seedInvoice(companyId: string): Promise<{ invoiceId: string; taxYearId: string }> {
  const taxYear = await prisma.taxYear.create({ data: { companyId, year: 2026, status: 'ACTIVE' } });
  const customer = await prisma.customer.create({ data: { companyId, name: 'Customer Co', email: 'billing@customer.test' } });
  const invoice = await prisma.invoice.create({
    data: ({
      companyId,
      customerId: customer.id,
      taxYearId: taxYear.id,
      invoiceNumber: `INV-2026-${Date.now()}`,
      issueDate: '2026-11-01',
      dueDate: '2026-11-30',
      status: 'SENT',
      subtotal: 100,
      totalAmount: 100,
      amountPaid: 0,
    }) as any,
  });
  return { invoiceId: invoice.id, taxYearId: taxYear.id };
}

describe('Stripe partial-payment settlement (H17)', () => {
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

  beforeEach(async () => {
    companyId = '';
  });

  afterEach(async () => {
    if (companyId) {
      await prisma.invoice.deleteMany({ where: { companyId } });
      await prisma.taxYear.deleteMany({ where: { companyId } });
      await prisma.customer.deleteMany({ where: { companyId } });
      await prisma.company.deleteMany({ where: { id: companyId } });
    }
  });

  it('sets invoice to PARTIALLY_PAID and records partial payment', async () => {
    const company = await prisma.company.create({
      data: { name: `Partial Stripe LLC ${Date.now()}`, ein: '12-3456789', stateTaxId: '99887766', address: '1 Main St', city: 'Philadelphia', state: 'PA', zip: '19103', ownerName: 'Owner', ownerEmail: 'owner@partial.test' },
    });
    companyId = company.id;
    const seeded = await seedInvoice(companyId);

    const event = {
      id: `evt_partial_${Date.now()}`,
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_partial_123',
          object: 'payment_intent',
          status: 'succeeded',
          amount: 20000,
          amount_received: 4000,
          currency: 'usd',
          metadata: { companyId: company.id, invoiceId: seeded.invoiceId, taxYearId: seeded.taxYearId, paymentMethodType: 'card' },
        },
      },
    };
    const payload = JSON.stringify(event);
    const res = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signPayload(payload, WEBHOOK_SECRET) },
      body: payload,
    });
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.received).toBe(true);
    expect(body.result.isDuplicate).toBe(false);
    expect(body.result.grossAmount).toBe(40);

    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: seeded.invoiceId } });
    expect(invoice.status).toBe('PARTIALLY_PAID');
    expect(invoice.amountPaid).toBe(40);
    expect(invoice.stripePaymentId).toBe('pi_partial_123');

    const fee = await prisma.generalExpense.findFirst({
      where: { companyId: company.id, category: 'COMMISSIONS_AND_FEES' },
    });
    expect(fee?.amount).toBe(1.46);
  });

  it('settles remaining balance and moves invoice to PAID', async () => {
    const company = await prisma.company.create({
      data: { name: `Full Stripe LLC ${Date.now()}`, ein: '12-3456789', stateTaxId: '99887766', address: '1 Main St', city: 'Philadelphia', state: 'PA', zip: '19103', ownerName: 'Owner', ownerEmail: 'owner@full.test' },
    });
    companyId = company.id;
    const seeded = await seedInvoice(companyId);

    // First partial payment of $40
    const partialEvent = {
      id: `evt_partial2_${Date.now()}`,
      type: 'payment_intent.succeeded',
      data: {
        object: { id: 'pi_partial_1', object: 'payment_intent', status: 'succeeded', amount: 20000, amount_received: 4000, currency: 'usd', metadata: { companyId: company.id, invoiceId: seeded.invoiceId, taxYearId: seeded.taxYearId, paymentMethodType: 'card' } },
      },
    };
    const partialPayload = JSON.stringify(partialEvent);
    await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signPayload(partialPayload, WEBHOOK_SECRET) },
      body: partialPayload,
    });

    // Now full remaining balance of $60
    const fullEvent = {
      id: `evt_full_${Date.now()}`,
      type: 'payment_intent.succeeded',
      data: {
        object: { id: 'pi_full_1', object: 'payment_intent', status: 'succeeded', amount: 20000, amount_received: 6000, currency: 'usd', metadata: { companyId: company.id, invoiceId: seeded.invoiceId, taxYearId: seeded.taxYearId, paymentMethodType: 'card' } },
      },
    };
    const fullPayload = JSON.stringify(fullEvent);
    const res = await fetch(`${baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signPayload(fullPayload, WEBHOOK_SECRET) },
      body: fullPayload,
    });
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.received).toBe(true);
    expect(body.result.isDuplicate).toBe(false);

    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: seeded.invoiceId } });
    expect(invoice.status).toBe('PAID');
    expect(invoice.amountPaid).toBe(100);
  });
});