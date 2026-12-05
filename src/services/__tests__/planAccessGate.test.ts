/**
 * THE PAID-ACCESS GATE (owner, Dec 5: no payment, no Studio).
 *
 * The defect this suite exists to prevent: the app let ANY account into Studio,
 * paid or not — an unpaid test client had the whole product — because nothing on
 * the server ever asked Stripe about the person signing in.
 *
 * Every case runs the REAL middleware (`requireActivePlan`) against the REAL
 * plan resolver. Stripe is injected through `setStripeApi()` (no network, no
 * charge) and the database is stubbed on the `db` object the services already
 * hold, so nothing here reads or writes a real row.
 *
 * Covered:
 *   (a) owner account            → allowed, recorded 'exempt'
 *   (b) a test client            → allowed, recorded 'exempt'
 *   (c) paying client (sub)      → allowed, recorded 'active' with the sub id
 *   (d) paying client (invoice)  → allowed when a paid invoice covers today
 *   (e) cancelled subscription   → 402, ONE line + the payment link
 *   (f) no subscription at all   → 402, ONE line + the payment link
 *   (g) Stripe unreachable       → allowed, recorded 'unverified' WITH its cause
 *   (h) STRIPE_SECRET_KEY absent → allowed, recorded 'unverified'
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.VERCEL = '1';
process.env.STRIPE_SECRET_KEY = 'sk_test_only_not_a_real_key';

const { db, schema } = await import('../../db/index.js');
const planModule = await import('../planAccess.js');
const { setStripeApi, clearBillingCache } = await import('../stripeSubscriptions.js');
type StripeBillingApi = import('../stripeSubscriptions.js').StripeBillingApi;
const { requireActivePlan } = await import('../../middleware/requireActivePlan.js');

const { resolvePlanAccess, recordPlanAccess, planInactiveBody, planAllowsAccess, paymentLinkUrl } = planModule;

const CLIENT_ID = '55555555-5555-4555-8555-555555555555';
const CLIENT_EMAIL = 'client@example.com';
const FUTURE = Math.floor(Date.now() / 1000) + 20 * 24 * 3600;
const PAST = Math.floor(Date.now() / 1000) - 24 * 3600;

// ───────────────────────────── database stub ────────────────────────────────

const store: {
  session: any;
  user: any;
  updates: Array<{ table: any; values: any }>;
} = { session: null, user: null, updates: [] };

(db as any).select = () => ({
  from: (table: any) => ({
    where: () => ({
      limit: async () => {
        if (table === schema.authSessions) return store.session ? [store.session] : [];
        if (table === schema.users) return store.user ? [store.user] : [];
        return [];
      },
    }),
  }),
});

(db as any).update = (table: any) => ({
  set: (values: any) => ({
    where: async () => {
      store.updates.push({ table, values });
    },
  }),
});

function signInAs(user: any) {
  store.session = {
    id: '99999999-9999-4999-8999-999999999999',
    userId: user.id,
    tokenHash: 'hash',
    expiresAt: new Date(Date.now() + 3600_000),
  };
  store.user = user;
  store.updates = [];
}

function clientRow(overrides: Record<string, any> = {}) {
  return {
    id: CLIENT_ID,
    email: CLIENT_EMAIL,
    tier: 'STANDARD_USER',
    role: 'client',
    planStatus: 'unverified',
    planCheckedAt: null,
    ...overrides,
  };
}

// ─────────────────────────────── Stripe fake ────────────────────────────────

function makeSub(o: { id?: string; status?: string; email?: string | null; ref?: string | null; periodEnd?: number } = {}) {
  const customer: any = { id: 'cus_test' };
  if (o.email !== null) customer.email = o.email ?? CLIENT_EMAIL;
  return {
    id: o.id ?? 'sub_test',
    status: o.status ?? 'active',
    customer,
    metadata: o.ref ? { client_reference_id: o.ref } : {},
    created: 1_767_225_600,
    currency: 'usd',
    items: { data: [{ current_period_start: 1_767_225_600, current_period_end: o.periodEnd ?? FUTURE }] },
  };
}

function makeInvoice(o: { id?: string; periodEnd: number; paid?: boolean }) {
  return {
    id: o.id ?? 'in_test',
    status: o.paid === false ? 'open' : 'paid',
    paid: o.paid !== false,
    customer: 'cus_test',
    period_end: o.periodEnd,
    amount_paid: 5000,
  };
}

function fakeStripe(options: {
  subs?: any[];
  fail?: boolean;
  customers?: any[];
  invoices?: any[];
} = {}) {
  const api: StripeBillingApi = {
    subscriptions: {
      list: async () => {
        if (options.fail) throw new Error('Stripe: network error');
        return { data: options.subs ?? [], has_more: false };
      },
      retrieve: async () => { throw new Error('not used'); },
      update: async () => { throw new Error('not used'); },
    },
    checkout: { sessions: { list: async () => ({ data: [], has_more: false }) } },
    customers: {
      retrieve: async (id: string) => ({ id }),
      list: async () => ({ data: options.customers ?? [], has_more: false }),
    },
    invoices: { list: async () => ({ data: options.invoices ?? [], has_more: false }) },
  };
  setStripeApi(api);
  clearBillingCache();
}

// ───────────────────────────── request doubles ──────────────────────────────

function fakeRes() {
  const out: { code: number; body: any } = { code: 200, body: null };
  const res: any = {
    status(code: number) { out.code = code; return res; },
    json(body: any) { out.body = body; return res; },
  };
  return { res, out };
}

function request() {
  return { headers: { authorization: 'Bearer test-token' }, query: {} } as any;
}

async function runGate(user: any) {
  signInAs(user);
  const { res, out } = fakeRes();
  let passed = false;
  await requireActivePlan(request(), res, () => { passed = true; });
  const userUpdate = store.updates.filter((entry) => entry.table === schema.users).pop();
  return { out, passed, userUpdate };
}

// ──────────────────────────────── the cases ─────────────────────────────────

test('(a) the owner is never locked out — recorded exempt', async () => {
  const owner = clientRow({
    id: '00000000-0000-0000-0000-000000000000',
    email: 'empirelaunchai@gmail.com',
    tier: 'OWNER_MASTER',
  });
  const { out, passed, userUpdate } = await runGate(owner);
  assert.equal(passed, true, 'owner must reach Studio');
  assert.equal(out.code, 200);
  assert.equal(userUpdate?.values.planStatus, 'exempt');
  assert.match(String(userUpdate?.values.planDetail), /owner/i);
});

test('(b) a test client is never locked out — recorded exempt', async () => {
  for (const email of ['proof2@empirelaunch.ai', 'editproof@empirelaunch.ai']) {
    const { passed, userUpdate } = await runGate(clientRow({ email }));
    assert.equal(passed, true, `${email} must reach Studio`);
    assert.equal(userUpdate?.values.planStatus, 'exempt');
    assert.match(String(userUpdate?.values.planDetail), /test client/i);
  }
});

test('(c) a client with a live subscription gets straight in', async () => {
  fakeStripe({ subs: [makeSub({ id: 'sub_live', status: 'active' })] });
  const { out, passed, userUpdate } = await runGate(clientRow());
  assert.equal(passed, true);
  assert.equal(out.code, 200);
  assert.equal(userUpdate?.values.planStatus, 'active');
  assert.match(String(userUpdate?.values.planDetail), /sub_live/);
  assert.ok(userUpdate?.values.planCheckedAt instanceof Date, 'the check time is recorded');
});

test('(d) a client whose paid invoice covers today gets in', async () => {
  fakeStripe({ subs: [], customers: [{ id: 'cus_test', email: CLIENT_EMAIL }], invoices: [makeInvoice({ periodEnd: FUTURE })] });
  const { passed, userUpdate } = await runGate(clientRow());
  assert.equal(passed, true, 'a paid period is proof of payment');
  assert.equal(userUpdate?.values.planStatus, 'active');
  assert.match(String(userUpdate?.values.planDetail), /invoice/i);
});

test('(d2) an expired invoice is not proof — refused', async () => {
  fakeStripe({ subs: [], customers: [{ id: 'cus_test', email: CLIENT_EMAIL }], invoices: [makeInvoice({ periodEnd: PAST })] });
  const { out, passed } = await runGate(clientRow());
  assert.equal(passed, false);
  assert.equal(out.code, 402);
});

test('(e) a cancelled subscription is refused with ONE line and the payment link', async () => {
  fakeStripe({ subs: [makeSub({ id: 'sub_dead', status: 'canceled' })] });
  const { out, passed, userUpdate } = await runGate(clientRow());
  assert.equal(passed, false, 'no active plan, no Studio');
  assert.equal(out.code, 402);
  assert.equal(out.body.error, "Your plan isn't active yet.");
  assert.equal(out.body.code, 'PLAN_INACTIVE');
  assert.match(String(out.body.paymentLink), /^https:\/\//);
  assert.equal(userUpdate?.values.planStatus, 'inactive');
  assert.match(String(userUpdate?.values.planDetail), /sub_dead/);
  // The one line must not grow money wording.
  assert.doesNotMatch(JSON.stringify(out.body), /\$|price|cost|charge|billing|subscription fee/i);
});

test('(f) an account Stripe has never seen is refused', async () => {
  fakeStripe({ subs: [], customers: [], invoices: [] });
  const { out, passed, userUpdate } = await runGate(clientRow());
  assert.equal(passed, false);
  assert.equal(out.code, 402);
  assert.equal(out.body.error, "Your plan isn't active yet.");
  assert.equal(userUpdate?.values.planStatus, 'inactive');
  assert.match(String(userUpdate?.values.planDetail), /no subscription/i);
});

test('(g) Stripe unreachable NEVER locks anyone out — recorded unverified with its cause', async () => {
  fakeStripe({ fail: true });
  const { passed, userUpdate } = await runGate(clientRow());
  assert.equal(passed, true, 'an outage is our problem, not the client’s');
  assert.equal(userUpdate?.values.planStatus, 'unverified');
  assert.match(String(userUpdate?.values.planDetail), /stripe unreachable/i);
  assert.match(String(userUpdate?.values.planDetail), /network error/i, 'the cause is named');
});

test('(h) a missing STRIPE_SECRET_KEY NEVER locks anyone out — recorded unverified', async () => {
  const saved = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  try {
    const { passed, userUpdate } = await runGate(clientRow());
    assert.equal(passed, true);
    assert.equal(userUpdate?.values.planStatus, 'unverified');
    assert.match(String(userUpdate?.values.planDetail), /STRIPE_SECRET_KEY/);
  } finally {
    process.env.STRIPE_SECRET_KEY = saved;
  }
});

test('an unverified record still allows Studio, an inactive one does not', () => {
  assert.equal(planAllowsAccess({ status: 'unverified', reason: 'stripe_unreachable', checkedAt: '', proof: null, activeUntil: null, detail: '' }), true);
  assert.equal(planAllowsAccess({ status: 'active', reason: 'subscription_active', checkedAt: '', proof: null, activeUntil: null, detail: '' }), true);
  assert.equal(planAllowsAccess({ status: 'inactive', reason: 'no_subscription', checkedAt: '', proof: null, activeUntil: null, detail: '' }), false);
});

test('the record has somewhere to land on the user row', () => {
  assert.ok(schema.users.planStatus, 'users.plan_status exists');
  assert.ok(schema.users.planCheckedAt, 'users.plan_checked_at exists');
  assert.ok(schema.users.planDetail, 'users.plan_detail exists');
  // The default must never be a guess: a row nobody checked is not 'active'.
  assert.equal(String(schema.users.planStatus.default), 'unverified');
});

test('the payment link is the owner’s own base-plan link, overridable by env', () => {
  const saved = process.env.STRIPE_PAYMENT_LINK_URL;
  try {
    delete process.env.STRIPE_PAYMENT_LINK_URL;
    assert.match(paymentLinkUrl(), /^https:\/\/buy\.stripe\.com\//);
    process.env.STRIPE_PAYMENT_LINK_URL = 'https://buy.stripe.com/test_override';
    assert.equal(paymentLinkUrl(), 'https://buy.stripe.com/test_override');
  } finally {
    if (saved === undefined) delete process.env.STRIPE_PAYMENT_LINK_URL;
    else process.env.STRIPE_PAYMENT_LINK_URL = saved;
  }
});

test('the refusal body is one plain line plus the link, nothing else', async () => {
  fakeStripe({ subs: [] });
  const record = await resolvePlanAccess(clientRow(), { fresh: true });
  const body = planInactiveBody(record);
  assert.equal(body.error, "Your plan isn't active yet.");
  assert.deepEqual(Object.keys(body).sort(), ['checkedAt', 'code', 'error', 'paymentLink', 'status']);
});

test('sign-in records the answer immediately, with no throttle', async () => {
  fakeStripe({ subs: [makeSub({ id: 'sub_signin' })] });
  const record = await resolvePlanAccess(clientRow(), { fresh: true });
  store.user = clientRow({ planStatus: 'active', planCheckedAt: new Date() });
  store.updates = [];
  await recordPlanAccess(CLIENT_ID, record, { force: true });
  const written = store.updates.filter((entry) => entry.table === schema.users).pop();
  assert.equal(written?.values.planStatus, 'active');
  assert.ok(written?.values.planCheckedAt instanceof Date);
  assert.match(String(written?.values.planDetail), /sub_signin/);
});
