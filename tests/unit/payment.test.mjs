import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

process.env.NODE_ENV = "test";
createRequire(new URL("../../services/payment-service/package.json", import.meta.url))("tsx/esm/api").register();
const service = await import("../../services/payment-service/src/index.ts");
const { app } = service;
const { pool } = await import("../../services/payment-service/src/db.ts");
const Stripe = createRequire(new URL("../../services/payment-service/package.json", import.meta.url))("stripe");

async function withServer(run) {
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    try { await run(`http://127.0.0.1:${address.port}`); }
    finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

const payment = (overrides = {}) => ({
    id: 1, booking_id: 7, customer_email: "a@test.com", amount: 120,
    deposit: 24, refund_amount: 0, status: "PENDING", method: null,
    stripe_checkout_session_id: null, stripe_checkout_attempt: 0, stripe_payment_intent_id: null, ...overrides,
});
const request = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("health endpoint", async () => withServer(async (url) => {
    const response = await fetch(`${url}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok", service: "payment-service" });
}));

test("lists payments with optional booking filter", async () => {
    const original = pool.query;
    const calls = [];
    pool.query = async (sql, params) => { calls.push({ sql, params }); return { rows: [payment()], rowCount: 1 }; };
    try {
        await withServer(async (url) => {
            assert.equal((await fetch(`${url}/payments`)).status, 200);
            assert.deepEqual(calls[0].params, []);
            const filtered = await fetch(`${url}/payments?bookingId=7`);
            assert.equal(filtered.status, 200);
            assert.deepEqual(calls[1].params, [7]);
            assert.equal((await filtered.json())[0].bookingId, 7);
            assert.equal((await fetch(`${url}/payments?bookingId=not-a-number`)).status, 400);
        });
    } finally { pool.query = original; }
});

test("gets payment by id and handles invalid or absent payment", async () => {
    const original = pool.query;
    pool.query = async (_sql, params) => params[0] === 1 ? { rows: [payment()] } : { rows: [] };
    try {
        await withServer(async (url) => {
            const found = await fetch(`${url}/payments/1`);
            assert.equal(found.status, 200);
            assert.deepEqual(await found.json(), { id: 1, bookingId: 7, customerEmail: "a@test.com", amount: 120, deposit: 24, refundAmount: 0, status: "PENDING", method: null });
            assert.equal((await fetch(`${url}/payments/not-an-id`)).status, 400);
            assert.equal((await fetch(`${url}/payments/9`)).status, 404);
        });
    } finally { pool.query = original; }
});

test("card details are not accepted by the cash payment endpoint", async () => withServer(async (url) => {
    assert.equal((await fetch(`${url}/payments/1/pay`, request({ method: "CARD" }))).status, 400);
    assert.equal((await fetch(`${url}/payments/1/pay`, request({ method: "CRYPTO" }))).status, 400);
}));

test("cash payment marks paid and publishes completion", async () => {
    const original = pool.query;
    const events = [];
    service.setPublishForTests((key, payload) => events.push({ key, payload }));
    pool.query = async (sql) => sql.startsWith("SELECT")
        ? { rows: [payment()] }
        : { rows: [payment({ status: "PAID", method: "CARD" })] };
    try {
        await withServer(async (url) => {
            const cash = await fetch(`${url}/payments/1/pay`, request({ method: "CASH" }));
            assert.equal(cash.status, 200);
            assert.equal((await cash.json()).status, "PAID");
            assert.deepEqual(events.map((event) => event.key), ["payment.completed"]);
        });
    } finally { pool.query = original; service.setPublishForTests(() => {}); }
});

test("Stripe checkout creates a hosted test session and persists its idempotency attempt", async () => {
    const originalConnect = pool.connect;
    const queries = [];
    let created;
    const stripe = {
        checkout: {
            sessions: {
                create: async (params, options) => {
                    created = { params, options };
                    return { id: "cs_test_123", url: "https://checkout.stripe.test/session", status: "open" };
                },
                retrieve: async () => { throw new Error("No prior session should be retrieved"); },
            },
        },
    };
    service.setStripeForTests(stripe);
    pool.connect = async () => ({
        query: async (sql, params) => {
            queries.push({ sql, params });
            if (sql.includes("SELECT * FROM payments")) return { rows: [payment()] };
            return { rows: [], rowCount: 1 };
        },
        release: () => queries.push({ sql: "RELEASE" }),
    });
    try {
        await withServer(async (url) => {
            const response = await fetch(`${url}/payments/1/checkout`, { method: "POST" });
            assert.equal(response.status, 201);
            assert.deepEqual(await response.json(), { checkoutUrl: "https://checkout.stripe.test/session" });
            assert.equal(created.params.mode, "payment");
            assert.deepEqual(created.params.allowed_payment_method_types, ["card"]);
            assert.equal(created.params.line_items[0].price_data.unit_amount, 12000);
            assert.equal(created.params.success_url.includes("{CHECKOUT_SESSION_ID}"), true);
            assert.equal(JSON.stringify(created.params).includes("cardNumber"), false);
            assert.equal(created.options.idempotencyKey, "drivehub-payment-1-checkout-1");
            assert.ok(queries.some(({ sql }) => sql.includes("stripe_checkout_session_id=$2")));
            assert.equal(queries.at(-1).sql, "RELEASE");
        });
    } finally { pool.connect = originalConnect; service.setStripeForTests(null); }
});

test("Stripe checkout reuses an existing open session", async () => {
    const originalConnect = pool.connect;
    let createCount = 0;
    const stripe = {
        checkout: {
            sessions: {
                create: async () => { createCount++; throw new Error("Should reuse existing session"); },
                retrieve: async () => ({ id: "cs_test_existing", url: "https://checkout.stripe.test/existing", status: "open" }),
            },
        },
    };
    service.setStripeForTests(stripe);
    pool.connect = async () => ({
        query: async (sql) => sql.includes("SELECT * FROM payments")
            ? { rows: [payment({ stripe_checkout_session_id: "cs_test_existing", stripe_checkout_attempt: 2 })] }
            : { rows: [], rowCount: 1 },
        release: () => {},
    });
    try {
        await withServer(async (url) => {
            const response = await fetch(`${url}/payments/1/checkout`, { method: "POST" });
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { checkoutUrl: "https://checkout.stripe.test/existing" });
            assert.equal(createCount, 0);
        });
    } finally { pool.connect = originalConnect; service.setStripeForTests(null); }
});

test("Stripe checkout reconciles an already-paid completed session instead of sticking in pending", async () => {
    const originalConnect = pool.connect;
    const originalQuery = pool.query;
    const events = [];
    let released = false;
    let rolledBack = false;
    const stripe = {
        checkout: {
            sessions: {
                retrieve: async () => ({
                    id: "cs_test_done",
                    status: "complete",
                    payment_status: "paid",
                    livemode: false,
                    mode: "payment",
                    currency: "usd",
                    amount_total: 12000,
                    payment_intent: "pi_test_done",
                    metadata: { paymentId: "1", bookingId: "7" },
                }),
            },
        },
    };
    service.setStripeForTests(stripe);
    service.setPublishForTests((key, payload) => events.push({ key, payload }));
    pool.connect = async () => ({
        query: async (sql) => {
            if (sql === "ROLLBACK") rolledBack = true;
            if (sql.includes("SELECT * FROM payments")) {
                return { rows: [payment({ stripe_checkout_session_id: "cs_test_done", stripe_checkout_attempt: 1 })] };
            }
            return { rows: [], rowCount: 1 };
        },
        release: () => { released = true; },
    });
    pool.query = async (sql) => sql.startsWith("SELECT")
        ? { rows: [payment({ stripe_checkout_session_id: "cs_test_done" })] }
        : { rows: [payment({ status: "PAID", method: "STRIPE_TEST", stripe_checkout_session_id: "cs_test_done", stripe_payment_intent_id: "pi_test_done" })] };
    try {
        await withServer(async (url) => {
            const response = await fetch(`${url}/payments/1/checkout`, { method: "POST" });
            assert.equal(response.status, 409);
            assert.match((await response.json()).error, /already PAID/);
            assert.equal(rolledBack, true);
            assert.equal(released, true);
            assert.deepEqual(events.map((e) => e.key), ["payment.completed"]);
        });
    } finally {
        pool.connect = originalConnect;
        pool.query = originalQuery;
        service.setStripeForTests(null);
        service.setPublishForTests(() => {});
    }
});

test("Stripe checkout confirm verifies paid session directly and is idempotent", async () => {
    const originalQuery = pool.query;
    const events = [];
    let saved = payment({ stripe_checkout_session_id: "cs_test_confirm" });
    let retrieveCalls = 0;
    const stripe = {
        checkout: {
            sessions: {
                retrieve: async (sessionId) => {
                    retrieveCalls++;
                    assert.equal(sessionId, "cs_test_confirm");
                    return {
                        id: "cs_test_confirm",
                        status: "complete",
                        payment_status: "paid",
                        livemode: false,
                        mode: "payment",
                        currency: "usd",
                        amount_total: 12000,
                        payment_intent: "pi_test_confirm",
                        metadata: { paymentId: "1", bookingId: "7" },
                    };
                },
            },
        },
    };
    service.setStripeForTests(stripe);
    service.setPublishForTests((key, payload) => events.push({ key, payload }));
    pool.query = async (sql) => {
        if (sql.startsWith("SELECT")) return { rows: [saved] };
        saved = payment({
            status: "PAID",
            method: "STRIPE_TEST",
            stripe_checkout_session_id: "cs_test_confirm",
            stripe_payment_intent_id: "pi_test_confirm",
        });
        return { rows: [saved] };
    };
    try {
        await withServer(async (url) => {
            const first = await fetch(`${url}/payments/1/checkout/confirm`, request({ sessionId: "cs_test_confirm" }));
            assert.equal(first.status, 200);
            assert.equal((await first.json()).status, "PAID");
            assert.equal(events.length, 1);
            assert.equal(events[0].key, "payment.completed");

            const second = await fetch(`${url}/payments/1/checkout/confirm`, request({ sessionId: "cs_test_confirm" }));
            assert.equal(second.status, 200);
            assert.equal((await second.json()).status, "PAID");
            assert.equal(events.length, 1);
            assert.equal(retrieveCalls, 1);
        });
    } finally {
        pool.query = originalQuery;
        service.setStripeForTests(null);
        service.setPublishForTests(() => {});
    }
});

test("Stripe checkout confirm rejects mismatched session and leaves open session pending", async () => {
    const originalQuery = pool.query;
    const stripe = {
        checkout: {
            sessions: {
                retrieve: async () => ({
                    id: "cs_test_open",
                    status: "open",
                    payment_status: "unpaid",
                    livemode: false,
                    metadata: { paymentId: "1" },
                }),
            },
        },
    };
    service.setStripeForTests(stripe);
    pool.query = async () => ({ rows: [payment({ stripe_checkout_session_id: "cs_test_open" })] });
    try {
        await withServer(async (url) => {
            const mismatch = await fetch(`${url}/payments/1/checkout/confirm`, request({ sessionId: "cs_test_other" }));
            assert.equal(mismatch.status, 409);

            const stillOpen = await fetch(`${url}/payments/1/checkout/confirm`, request({ sessionId: "cs_test_open" }));
            assert.equal(stillOpen.status, 200);
            assert.equal((await stillOpen.json()).status, "PENDING");
        });
    } finally {
        pool.query = originalQuery;
        service.setStripeForTests(null);
    }
});

test("Stripe Checkout is disabled unless a test-mode secret key is configured", async () => {
    const previous = process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    service.setStripeForTests(null);
    try {
        await withServer(async (url) => {
            const response = await fetch(`${url}/payments/1/checkout`, { method: "POST" });
            assert.equal(response.status, 503);
            assert.match((await response.json()).error, /STRIPE_SECRET_KEY/);
        });
    } finally {
        if (previous !== undefined) process.env.STRIPE_SECRET_KEY = previous;
    }
});

test("Stripe Checkout rejects live-mode secret keys", async () => {
    const previous = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = "sk_live_not_allowed";
    service.setStripeForTests(null);
    try {
        await withServer(async (url) => {
            const response = await fetch(`${url}/payments/1/checkout`, { method: "POST" });
            assert.equal(response.status, 503);
        });
    } finally {
        if (previous === undefined) delete process.env.STRIPE_SECRET_KEY;
        else process.env.STRIPE_SECRET_KEY = previous;
    }
});

test("Stripe webhook verifies its signature and settles only the matching paid Checkout session", async () => {
    const originalQuery = pool.query;
    const originalWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const stripe = new Stripe("sk_test_webhook");
    const events = [];
    let savedPayment = payment({ stripe_checkout_session_id: "cs_test_paid" });
    service.setStripeForTests(stripe);
    service.setPublishForTests((key, payload) => events.push({ key, payload }));
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_drivehub_test";
    pool.query = async (sql) => {
        if (sql.startsWith("SELECT")) return { rows: [savedPayment] };
        savedPayment = payment({
            status: "PAID",
            method: "STRIPE_TEST",
            stripe_checkout_session_id: "cs_test_paid",
            stripe_payment_intent_id: "pi_test_paid",
        });
        return { rows: [savedPayment] };
    };
    const payload = JSON.stringify({
        id: "evt_drivehub_test",
        object: "event",
        api_version: "2025-02-24.acacia",
        created: 1,
        data: {
            object: {
                id: "cs_test_paid",
                object: "checkout.session",
                mode: "payment",
                payment_status: "paid",
                currency: "usd",
                amount_total: 12000,
                payment_intent: "pi_test_paid",
                metadata: { paymentId: "1", bookingId: "7" },
            },
        },
        livemode: false,
        pending_webhooks: 1,
        request: null,
        type: "checkout.session.completed",
    });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
    try {
        await withServer(async (url) => {
            const response = await fetch(`${url}/webhooks/stripe`, {
                method: "POST",
                headers: { "content-type": "application/json", "stripe-signature": signature },
                body: payload,
            });
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { received: true });
            assert.equal(savedPayment.status, "PAID");
            assert.deepEqual(events.map(({ key }) => key), ["payment.completed"]);

            const invalid = await fetch(`${url}/webhooks/stripe`, {
                method: "POST",
                headers: { "content-type": "application/json", "stripe-signature": "invalid" },
                body: payload,
            });
            assert.equal(invalid.status, 400);
        });
    } finally {
        pool.query = originalQuery;
        service.setStripeForTests(null);
        service.setPublishForTests(() => {});
        if (originalWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
        else process.env.STRIPE_WEBHOOK_SECRET = originalWebhookSecret;
    }
});

test("payment rejects paid state and missing payment when paying", async () => {
    const original = pool.query;
    pool.query = async (_sql, params) => params?.[0] === 1 ? { rows: [payment({ status: "PAID" })] } : { rows: [] };
    try {
        await withServer(async (url) => {
            assert.equal((await fetch(`${url}/payments/1/pay`, request({ method: "CASH" }))).status, 409);
            assert.equal((await fetch(`${url}/payments/9/pay`, request({ method: "CASH" }))).status, 404);
        });
    } finally { pool.query = original; }
});

test("payment only transitions if the pending state has not changed", async () => {
    const original = pool.query;
    pool.query = async (sql) => sql.startsWith("SELECT")
        ? { rows: [payment()] }
        : { rows: [] };
    try {
        await withServer(async (url) => {
            const response = await fetch(`${url}/payments/1/pay`, request({ method: "CASH" }));
            assert.equal(response.status, 409);
        });
    } finally { pool.query = original; }
});

test("booking.created opens payment for rental amount plus deposit, rounded to cents", async () => {
    const original = pool.query;
    let captured;
    pool.query = async (sql, params) => { captured = { sql, params }; return { rows: [], rowCount: 0 }; };
    try {
        await service.handleBookingEvent("booking.created", { bookingId: 5, customerEmail: "a@test.com", totalPrice: 124.55, deposit: 24.91 });
        assert.match(captured.sql, /ON CONFLICT \(booking_id\) DO NOTHING/);
        assert.deepEqual(captured.params, [5, "a@test.com", 149.46, 24.91]);
    } finally { pool.query = original; }
});

test("booking.cancelled fully refunds a paid payment and publishes refund event", async () => {
    const original = pool.query;
    const calls = [];
    let event;
    service.setPublishForTests((key, payload) => { event = { key, payload }; });
    pool.query = async (sql, params) => {
        calls.push({ sql, params });
        return sql.startsWith("SELECT")
            ? { rows: [payment({ status: "PAID" })] }
            : { rows: [payment({ status: "REFUNDED", refund_amount: 120 })], rowCount: 1 };
    };
    try {
        await service.handleBookingEvent("booking.cancelled", { bookingId: 7 });
        assert.match(calls[1].sql, /status='REFUNDED', refund_amount=amount/);
        assert.deepEqual(event, { key: "payment.refunded", payload: { paymentId: 1, bookingId: 7, customerEmail: "a@test.com", refundAmount: 120, reason: "Booking cancelled" } });
    } finally { pool.query = original; service.setPublishForTests(() => {}); }
});

test("Stripe sandbox cancellations issue an idempotent full refund", async () => {
    const original = pool.query;
    let refund;
    let event;
    service.setStripeForTests({
        refunds: {
            create: async (params, options) => { refund = { params, options }; return { id: "re_test" }; },
        },
    });
    service.setPublishForTests((key, payload) => { event = { key, payload }; });
    pool.query = async (sql) => sql.startsWith("SELECT")
        ? { rows: [payment({ status: "PAID", method: "STRIPE_TEST", stripe_payment_intent_id: "pi_test" })] }
        : { rows: [payment({ status: "REFUNDED" })] };
    try {
        await service.handleBookingEvent("booking.cancelled", { bookingId: 7 });
        assert.deepEqual(refund, {
            params: { payment_intent: "pi_test", amount: 12000 },
            options: { idempotencyKey: "booking-cancel-refund-7" },
        });
        assert.equal(event.key, "payment.refunded");
    } finally {
        pool.query = original;
        service.setStripeForTests(null);
        service.setPublishForTests(() => {});
    }
});

test("booking.cancelled closes pending and failed payment requests without refund", async () => {
    const original = pool.query;
    const updates = [];
    let status = "PENDING";
    let published = false;
    service.setPublishForTests(() => { published = true; });
    pool.query = async (sql) => {
        if (sql.startsWith("SELECT")) return { rows: [payment({ status })] };
        updates.push(sql);
        return { rows: [], rowCount: 1 };
    };
    try {
        await service.handleBookingEvent("booking.cancelled", { bookingId: 7 });
        status = "FAILED";
        await service.handleBookingEvent("booking.cancelled", { bookingId: 7 });
        status = "REFUNDED";
        await service.handleBookingEvent("booking.cancelled", { bookingId: 7 });
        assert.equal(updates.length, 2);
        assert.ok(updates.every((sql) => sql.includes("status='CANCELLED'")));
        assert.equal(published, false);
    } finally { pool.query = original; service.setPublishForTests(() => {}); }
});

test("booking.returned returns deposit minus late fee, never below zero", async () => {
    const original = pool.query;
    const events = [];
    service.setPublishForTests((key, payload) => events.push({ key, payload }));
    pool.query = async () => ({ rows: [payment({ status: "PAID", deposit: 25 })] });
    try {
        await service.handleBookingEvent("booking.returned", { bookingId: 7, lateFee: 10 });
        await service.handleBookingEvent("booking.returned", { bookingId: 7, lateFee: 40 });
        await service.handleBookingEvent("booking.returned", { bookingId: 7, lateFee: 0 });
        assert.deepEqual(events.map(({ payload }) => payload.refundAmount), [15, 0, 25]);
        assert.match(events[0].payload.reason, /late fee of 10/);
        assert.equal(events[2].payload.reason, "Deposit returned");
    } finally { pool.query = original; service.setPublishForTests(() => {}); }
});

test("Stripe sandbox return refunds only the deposit after late fees", async () => {
    const original = pool.query;
    let refund;
    service.setStripeForTests({
        refunds: {
            create: async (params, options) => { refund = { params, options }; return { id: "re_test" }; },
        },
    });
    pool.query = async (sql) => sql.startsWith("SELECT")
        ? { rows: [payment({ status: "PAID", method: "STRIPE_TEST", stripe_payment_intent_id: "pi_test" })] }
        : { rows: [payment({ status: "DEPOSIT_RETURNED", refund_amount: 14 })] };
    try {
        await service.handleBookingEvent("booking.returned", { bookingId: 7, lateFee: 10 });
        assert.deepEqual(refund, {
            params: { payment_intent: "pi_test", amount: 1400 },
            options: { idempotencyKey: "booking-return-refund-7" },
        });
    } finally { pool.query = original; service.setStripeForTests(null); }
});

test("Stripe payment failure webhook marks retryable payment failed and publishes failure event", async () => {
    const original = pool.query;
    let published;
    service.setPublishForTests((key, payload) => { published = { key, payload }; });
    pool.query = async (_sql, params) => ({
        rows: [payment({ status: "FAILED", method: "STRIPE_TEST", stripe_payment_intent_id: params[1] })],
    });
    try {
        await service.handleCheckoutFailed({
            id: "pi_failed",
            metadata: { paymentId: "1" },
            last_payment_error: { message: "Your card was declined." },
        });
        assert.equal(published.key, "payment.failed");
        assert.equal(published.payload.reason, "Your card was declined.");
    } finally { pool.query = original; service.setPublishForTests(() => {}); }
});

test("booking event handlers ignore missing payments and non-paid returns", async () => {
    const original = pool.query;
    let status = "PAID";
    let publishCount = 0;
    service.setPublishForTests(() => { publishCount++; });
    pool.query = async (_sql, params) => params?.[0] === 99 ? { rows: [] } : { rows: [payment({ status })] };
    try {
        await service.handleBookingEvent("booking.cancelled", { bookingId: 99 });
        await service.handleBookingEvent("booking.returned", { bookingId: 99, lateFee: 0 });
        status = "CANCELLED";
        await service.handleBookingEvent("booking.returned", { bookingId: 7, lateFee: 0 });
        assert.equal(publishCount, 0);
    } finally { pool.query = original; service.setPublishForTests(() => {}); }
});
