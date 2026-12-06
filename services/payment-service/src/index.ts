import express, { NextFunction, Request, Response } from "express";
import swaggerUi from "swagger-ui-express";
import YAML from "yaml";
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { z } from "zod";
import Stripe from "stripe";
import { pool, waitForDb } from "./db";
import { connectBroker, publish, subscribe } from "./events";

let publishEvent = publish;
let stripeClient: Stripe | null = null;
export function setPublishForTests(handler: typeof publish): void {
    publishEvent = handler;
}
export function setStripeForTests(client: Stripe | null): void {
    stripeClient = client;
}

const PORT = Number(process.env.PORT ?? 3003);
const RABBITMQ_URL = process.env.RABBITMQ_URL ?? "amqp://guest:guest@localhost:5672";
const FRONTEND_URL = process.env.FRONTEND_URL ?? "http://localhost:5173";

export const app = express();

const spec = YAML.parse(fs.readFileSync(path.join(__dirname, "..", "openapi.yaml"), "utf8"));
app.use("/docs", swaggerUi.serve, swaggerUi.setup(spec));

class HttpError extends Error {
    constructor(public status: number, message: string) {
        super(message);
    }
}

function getStripe(): Stripe {
    if (stripeClient) return stripeClient;
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey?.startsWith("sk_test_")) {
        throw new HttpError(
            503,
            "Stripe Checkout is unavailable. Set STRIPE_SECRET_KEY to an sk_test_ key in the project-root .env, then recreate payment-service. Cash Desk is still available.",
        );
    }
    stripeClient = new Stripe(secretKey);
    return stripeClient;
}

const money = (n: number) => Math.round(n * 100) / 100;
const toCents = (amount: number) => Math.round(amount * 100);

const toPayment = (r: any) => ({
    id: r.id,
    bookingId: r.booking_id,
    customerEmail: r.customer_email,
    amount: r.amount,
    deposit: r.deposit,
    refundAmount: r.refund_amount,
    status: r.status,
    method: r.method,
});

const idParam = (req: Request) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "Invalid id");
    return id;
};

export async function handleBookingEvent(key: string, event: any): Promise<void> {
    if (key === "booking.created") {
        await pool.query(
            `INSERT INTO payments (booking_id, customer_email, amount, deposit)
       VALUES ($1,$2,$3,$4) ON CONFLICT (booking_id) DO NOTHING`,
            [event.bookingId, event.customerEmail, money(event.totalPrice + event.deposit), event.deposit]
        );
        return;
    }

    const { rows } = await pool.query("SELECT * FROM payments WHERE booking_id = $1", [event.bookingId]);
    const payment = rows[0];
    if (!payment) return;

    if (key === "booking.cancelled") {
        if (payment.stripe_checkout_session_id && ["PENDING", "FAILED"].includes(payment.status)) {
            const stripe = getStripe();
            let session = await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id);
            if (session.status === "complete" && session.payment_status === "paid") {
                await handleCheckoutCompleted(session);
                await handleBookingEvent(key, event);
                return;
            }
            if (session.status === "open") {
                try {
                    session = await stripe.checkout.sessions.expire(payment.stripe_checkout_session_id);
                } catch (error) {
                    const latest = await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id);
                    if (latest.status === "complete" && latest.payment_status === "paid") {
                        await handleCheckoutCompleted(latest);
                        await handleBookingEvent(key, event);
                        return;
                    }
                    throw error;
                }
            }
        }

        if (payment.status === "PAID") {
            if (payment.method === "STRIPE_TEST" && payment.stripe_payment_intent_id) {
                await getStripe().refunds.create(
                    { payment_intent: payment.stripe_payment_intent_id, amount: toCents(payment.amount) },
                    { idempotencyKey: `booking-cancel-refund-${payment.booking_id}` }
                );
            }
            const { rows } = await pool.query(
                "UPDATE payments SET status='REFUNDED', refund_amount=amount, updated_at=now() WHERE id=$1 AND status='PAID' RETURNING *",
                [payment.id]
            );
            if (!rows[0]) return;
            publishEvent("payment.refunded", {
                paymentId: payment.id, bookingId: payment.booking_id, customerEmail: payment.customer_email,
                refundAmount: payment.amount, reason: "Booking cancelled",
            });
        } else if (["PENDING", "FAILED"].includes(payment.status)) {
            const { rows } = await pool.query(
                "UPDATE payments SET status='CANCELLED', updated_at=now() WHERE id=$1 AND status IN ('PENDING','FAILED') RETURNING *",
                [payment.id]
            );
            if (!rows[0]) {
                const latest = await pool.query("SELECT * FROM payments WHERE id=$1", [payment.id]);
                if (latest.rows[0]?.status === "PAID") await handleBookingEvent(key, event);
            }
        }
        return;
    }

    if (key === "booking.returned" && payment.status === "PAID") {
        const refund = Math.max(0, money(payment.deposit - event.lateFee));
        if (payment.method === "STRIPE_TEST" && payment.stripe_payment_intent_id && refund > 0) {
            await getStripe().refunds.create(
                { payment_intent: payment.stripe_payment_intent_id, amount: toCents(refund) },
                { idempotencyKey: `booking-return-refund-${payment.booking_id}` }
            );
        }
        const { rows } = await pool.query(
            "UPDATE payments SET status='DEPOSIT_RETURNED', refund_amount=$2, updated_at=now() WHERE id=$1 AND status='PAID' RETURNING *",
            [payment.id, refund]
        );
        if (!rows[0]) return;
        publishEvent("payment.refunded", {
            paymentId: payment.id, bookingId: payment.booking_id, customerEmail: payment.customer_email,
            refundAmount: refund, reason: event.lateFee > 0 ? `Deposit returned minus late fee of ${event.lateFee}` : "Deposit returned",
        });
    }
}

// ---------- routes ----------
app.get("/health", (_req, res) => res.json({ status: "ok", service: "payment-service" }));

app.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) throw new HttpError(503, "Stripe webhook signing secret is not configured");
    const stripe = getStripe();

    let event: Stripe.Event;
    try {
        event = stripe.webhooks.constructEvent(req.body, req.header("stripe-signature") ?? "", webhookSecret);
    } catch (error) {
        const message = error instanceof Error ? error.message : "Invalid Stripe webhook signature";
        return res.status(400).json({ error: message });
    }
    if (event.livemode) return res.status(400).json({ error: "Live Stripe events are not accepted" });

    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.payment_status === "paid") await handleCheckoutCompleted(session);
    } else if (event.type === "payment_intent.payment_failed") {
        await handleCheckoutFailed(event.data.object as Stripe.PaymentIntent);
    }
    res.json({ received: true });
});

app.use(express.json());

app.get("/payments", async (req, res) => {
    const params: any[] = [];
    let sql = "SELECT * FROM payments";
    if (req.query.bookingId) {
        const { bookingId } = z.object({
            bookingId: z.coerce.number().int().positive(),
        }).parse({ bookingId: req.query.bookingId });
        params.push(bookingId);
        sql += " WHERE booking_id = $1";
    }
    const { rows } = await pool.query(sql + " ORDER BY id", params);
    res.json(rows.map(toPayment));
});

app.get("/payments/:id", async (req, res) => {
    const { rows } = await pool.query("SELECT * FROM payments WHERE id = $1", [idParam(req)]);
    if (!rows[0]) throw new HttpError(404, "Payment not found");
    res.json(toPayment(rows[0]));
});

export async function handleCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
    if (session.mode !== "payment" || session.payment_status !== "paid") return;
    if (session.currency !== "usd") throw new Error(`Unexpected Stripe Checkout currency: ${session.currency}`);

    const paymentId = Number(session.metadata?.paymentId);
    if (!Number.isSafeInteger(paymentId) || paymentId <= 0) throw new Error("Stripe Checkout session has invalid payment metadata");

    const current = await pool.query("SELECT * FROM payments WHERE id = $1", [paymentId]);
    const payment = current.rows[0];
    if (!payment || payment.stripe_checkout_session_id !== session.id) return;
    if (session.amount_total !== toCents(payment.amount)) {
        throw new Error(`Stripe Checkout total does not match payment ${paymentId}`);
    }

    const paymentIntentId = typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id;
    if (!paymentIntentId) throw new Error(`Stripe Checkout session ${session.id} has no PaymentIntent`);

    const { rows } = await pool.query(
        `UPDATE payments
         SET status='PAID', method='STRIPE_TEST', stripe_payment_intent_id=$3, updated_at=now()
         WHERE id=$1 AND stripe_checkout_session_id=$2 AND status IN ('PENDING','FAILED')
         RETURNING *`,
        [paymentId, session.id, paymentIntentId]
    );
    const paid = rows[0];
    if (!paid) return;

    publishEvent("payment.completed", {
        paymentId: paid.id,
        bookingId: paid.booking_id,
        customerEmail: paid.customer_email,
        amount: paid.amount,
    });
}

export async function handleCheckoutFailed(intent: Stripe.PaymentIntent): Promise<void> {
    const paymentId = Number(intent.metadata?.paymentId);
    if (!Number.isSafeInteger(paymentId) || paymentId <= 0) return;

    const { rows } = await pool.query(
        `UPDATE payments
         SET status='FAILED', method='STRIPE_TEST', stripe_payment_intent_id=$2, updated_at=now()
         WHERE id=$1 AND status IN ('PENDING','FAILED')
         RETURNING *`,
        [paymentId, intent.id]
    );
    const failed = rows[0];
    if (!failed) return;

    publishEvent("payment.failed", {
        paymentId: failed.id,
        bookingId: failed.booking_id,
        customerEmail: failed.customer_email,
        amount: failed.amount,
        reason: intent.last_payment_error?.message ?? "Stripe test payment failed",
    });
}

app.post("/payments/:id/checkout", async (req, res) => {
    const id = idParam(req);
    const stripe = getStripe();
    const client = await pool.connect();

    try {
        await client.query("BEGIN");
        const { rows } = await client.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [id]);
        const payment = rows[0];
        if (!payment) throw new HttpError(404, "Payment not found");
        if (!["PENDING", "FAILED"].includes(payment.status)) {
            throw new HttpError(409, `Payment is already ${payment.status}`);
        }

        if (payment.stripe_checkout_session_id) {
            const existing = await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id);
            if (existing.status === "open" && existing.url) {
                await client.query("COMMIT");
                return res.json({ checkoutUrl: existing.url });
            }
            if (existing.status === "complete") {
                await client.query("ROLLBACK");
                if (existing.payment_status === "paid" && !existing.livemode) {
                    await handleCheckoutCompleted(existing);
                    return res.status(409).json({ error: "Payment is already PAID on Stripe; refresh to view updated status" });
                }
                return res.status(409).json({ error: "Payment is being confirmed; refresh shortly" });
            }
        }

        const attempt = Number(payment.stripe_checkout_attempt ?? 0) + 1;
        const metadata = { paymentId: String(payment.id), bookingId: String(payment.booking_id) };
        const frontendRoot = new URL("/", FRONTEND_URL).toString();
        const successUrl = `${frontendRoot}?checkout=success&payment_id=${payment.id}&session_id={CHECKOUT_SESSION_ID}`;
        const cancelUrl = `${frontendRoot}?checkout=cancelled&payment_id=${payment.id}`;

        const session = await stripe.checkout.sessions.create(
            {
                mode: "payment",
                allowed_payment_method_types: ["card"],
                customer_email: payment.customer_email,
                client_reference_id: String(payment.id),
                metadata,
                payment_intent_data: { metadata },
                line_items: [{
                    quantity: 1,
                    price_data: {
                        currency: "usd",
                        unit_amount: toCents(payment.amount),
                        product_data: {
                            name: `DriveHub booking #${payment.booking_id}`,
                            description: `Rental and refundable deposit (${Number(payment.deposit).toFixed(2)})`,
                        },
                    },
                }],
                success_url: successUrl.toString(),
                cancel_url: cancelUrl.toString(),
            },
            { idempotencyKey: `drivehub-payment-${payment.id}-checkout-${attempt}` }
        );
        if (!session.url) throw new Error("Stripe did not return a Checkout URL");

        await client.query(
            `UPDATE payments
             SET stripe_checkout_session_id=$2, stripe_checkout_attempt=$3, updated_at=now()
             WHERE id=$1`,
            [id, session.id, attempt]
        );
        await client.query("COMMIT");
        res.status(201).json({ checkoutUrl: session.url });
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
});

app.post("/payments/:id/checkout/confirm", async (req, res) => {
    const id = idParam(req);
    const { sessionId } = z.object({ sessionId: z.string().min(1).optional() }).parse(req.body ?? {});

    const { rows } = await pool.query("SELECT * FROM payments WHERE id = $1", [id]);
    const payment = rows[0];
    if (!payment) throw new HttpError(404, "Payment not found");

    if (["PAID", "REFUNDED", "DEPOSIT_RETURNED"].includes(payment.status)) {
        if (sessionId && payment.stripe_checkout_session_id && payment.stripe_checkout_session_id !== sessionId) {
            throw new HttpError(409, "Checkout session does not match this payment");
        }
        return res.json(toPayment(payment));
    }
    if (!["PENDING", "FAILED"].includes(payment.status)) {
        throw new HttpError(409, `Payment is ${payment.status}`);
    }

    const targetSessionId = sessionId ?? payment.stripe_checkout_session_id;
    if (!targetSessionId) {
        throw new HttpError(409, "No Stripe Checkout session exists for this payment");
    }
    if (payment.stripe_checkout_session_id && payment.stripe_checkout_session_id !== targetSessionId) {
        throw new HttpError(409, "Checkout session does not match the latest payment attempt");
    }

    const session = await getStripe().checkout.sessions.retrieve(targetSessionId);
    if (session.livemode) throw new HttpError(400, "Live Stripe events are not accepted");
    if (Number(session.metadata?.paymentId) !== payment.id) {
        throw new HttpError(409, "Checkout session does not belong to this payment");
    }

    if (session.status === "complete" && session.payment_status === "paid") {
        await handleCheckoutCompleted(session);
        const latest = await pool.query("SELECT * FROM payments WHERE id = $1", [id]);
        return res.json(toPayment(latest.rows[0] ?? payment));
    }

    res.json(toPayment(payment));
});

app.post("/payments/:id/pay", async (req, res) => {
    const id = idParam(req);
    const { method } = z.object({ method: z.literal("CASH") }).parse(req.body);

    const { rows } = await pool.query("SELECT * FROM payments WHERE id = $1", [id]);
    const p = rows[0];
    if (!p) throw new HttpError(404, "Payment not found");
    if (!["PENDING", "FAILED"].includes(p.status)) throw new HttpError(409, `Payment is already ${p.status}`);

    const upd = await pool.query(
        "UPDATE payments SET status='PAID', method=$2, updated_at=now() WHERE id=$1 AND status IN ('PENDING','FAILED') RETURNING *",
        [id, method]
    );
    const out = upd.rows[0];
    if (!out) throw new HttpError(409, "Payment status changed; reload and try again");

    const base = { paymentId: out.id, bookingId: out.booking_id, customerEmail: out.customer_email, amount: out.amount };
    publishEvent("payment.completed", base);

    res.status(200).json(toPayment(out));
});

// ---------- error handling ----------
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) return res.status(400).json({ error: "Validation failed", details: err.issues });
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
});

// ---------- startup ----------
async function main() {
    await waitForDb();
    await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id             SERIAL PRIMARY KEY,
      booking_id     INT NOT NULL UNIQUE,
      customer_email TEXT NOT NULL,
      amount         NUMERIC(10,2) NOT NULL,
      deposit        NUMERIC(10,2) NOT NULL,
      refund_amount  NUMERIC(10,2) NOT NULL DEFAULT 0,
      status         TEXT NOT NULL DEFAULT 'PENDING',
      method         TEXT,
      stripe_checkout_session_id TEXT,
      stripe_checkout_attempt INT NOT NULL DEFAULT 0,
      stripe_payment_intent_id TEXT,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await pool.query(`
      ALTER TABLE payments
        ADD COLUMN IF NOT EXISTS stripe_checkout_session_id TEXT,
        ADD COLUMN IF NOT EXISTS stripe_checkout_attempt INT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS stripe_payment_intent_id TEXT
    `);

    await connectBroker(RABBITMQ_URL);

    await subscribe("payment-service.q", ["booking.created", "booking.cancelled", "booking.returned"], handleBookingEvent);

    app.listen(PORT, () => console.log(`payment-service on :${PORT} (docs at /docs)`));
}
if (process.env.NODE_ENV !== "test") {
    main().catch((e) => {
        console.error(e);
        process.exit(1);
    });
}
