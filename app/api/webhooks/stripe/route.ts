import { NextRequest, NextResponse } from "next/server";
import { getStripe } from "@/lib/stripe";
import { getSql, ensureOrdersTable, ensureGiftCardsTable, generateGiftCardCode } from "@/lib/db";
import { sendEmail } from "@/lib/mailer";
import { sendMetaPurchaseEvent } from "@/lib/meta-conversions";
import { getProduct, formatPrice } from "@/lib/products";
import type Stripe from "stripe";

// Webhooks arrive as raw bytes — Stripe signs the exact raw body, so this
// route must not let Next.js parse it as JSON first, or signature
// verification will fail.
export const runtime = "nodejs";

// Delivery details for the business inbox, so dispatch never needs a trip to Stripe.
// Newer Stripe API versions move shipping_details under collected_information,
// so both places are checked.
function dispatchDetails(session: Stripe.Checkout.Session, deliveryLabel: string | null) {
  const s: any = session;
  const ship = s.collected_information?.shipping_details || s.shipping_details || null;
  const addr = ship?.address || session.customer_details?.address || null;
  const addressLines = addr
    ? [ship?.name, addr.line1, addr.line2, addr.city, addr.state, addr.postal_code, addr.country]
        .filter((x: string | null | undefined) => x && String(x).trim())
        .map((x: string) => `  ${x}`)
        .join("\n")
    : "  (no address on the order — check Stripe)";
  const shippingPaid =
    session.shipping_cost?.amount_total != null ? formatPrice(session.shipping_cost.amount_total) : null;
  return {
    phone: session.customer_details?.phone || "(not given)",
    addressLines,
    delivery: [deliveryLabel, shippingPaid].filter(Boolean).join(" — ") || "(see Stripe)",
  };
}

async function sendConfirmationEmail(
  session: Stripe.Checkout.Session,
  productSlugs: string[],
  itemLabels: string[] = [],
  deliveryLabel: string | null = null
) {
  const email = session.customer_details?.email;
  const name = session.customer_details?.name || "there";
  if (!email) {
    console.error("Checkout session has no customer email — cannot send confirmation.");
    return false;
  }

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://www.velluvia.co.uk";
  // Prefer the Stripe line-item names (they include the chosen colour and quantity);
  // fall back to the product names from the slugs.
  const lines = itemLabels.length
    ? itemLabels.map((l) => `  • ${l}`).join("\n")
    : productSlugs
        .map((slug) => getProduct(slug))
        .filter(Boolean)
        .map((p) => `  • ${p!.name}`)
        .join("\n");
  const total = formatPrice(session.amount_total || 0);

  // Two sends: one to the customer, one to the business inbox, so an order is
  // never placed without *someone* getting notified even if one send fails.
  const [customerSent, ownerSent] = await Promise.all([
    sendEmail({
      to: email,
      subject: "Your Velluvia order is confirmed",
      text: `Hi ${name},

Thank you for your order — it's confirmed and being prepared with the full Velluvia unboxing ritual.

Order summary:
${lines}

Total paid: ${total}

We'll be in touch if there's anything else needed. Once your gift arrives, we'd love to hear what you thought — you'll get a short follow-up from us with a link to leave a review.

With love,
Velluvia

${siteUrl}`,
    }),
    sendEmail({
      to: process.env.CONTACT_TO_EMAIL || "hello@velluvia.co.uk",
      subject: `New order — ${total} — ${name}`,
      text: (() => {
        const d = dispatchDetails(session, deliveryLabel);
        return `A new order just came in.

CUSTOMER
  Name:   ${session.customer_details?.name || name}
  Email:  ${email}
  Mobile: ${d.phone}

DELIVER TO
${d.addressLines}

Delivery: ${d.delivery}

ITEMS
${lines}

Total paid: ${total}

Stripe session: ${session.id}`;
      })(),
    }),
  ]);

  if (!customerSent) console.error("Customer confirmation email failed to send.");
  if (!ownerSent) console.error("Owner notification email failed to send.");

  // Report success if at least one of the two got through — a customer email
  // failure and an owner-notification failure are independent problems, and
  // one working is much better than treating "partial success" as total failure.
  return customerSent || ownerSent;
}

/**
 * Database bookkeeping (idempotency + review-request tracking) is treated as
 * best-effort and fully isolated from the email send above. If the database
 * isn't connected, hasn't been set up yet, or is briefly unreachable, orders
 * should still get their confirmation email — that's the critical path.
 * A database outage should never silently take email down with it.
 */
async function recordOrder(
  session: Stripe.Checkout.Session,
  productSlugs: string[]
): Promise<{ alreadySent: boolean; recorded: boolean }> {
  try {
    await ensureOrdersTable();
    const sql = getSql();

    const existing = await sql`
      SELECT id, confirmation_sent FROM orders WHERE stripe_session_id = ${session.id};
    `;
    if (existing.length > 0 && existing[0].confirmation_sent) {
      return { alreadySent: true, recorded: true };
    }

    if (existing.length > 0) {
      await sql`UPDATE orders SET confirmation_sent = TRUE WHERE stripe_session_id = ${session.id};`;
    } else {
      await sql`
        INSERT INTO orders (stripe_session_id, customer_email, customer_name, product_slugs, amount_total, confirmation_sent)
        VALUES (
          ${session.id},
          ${session.customer_details?.email || ""},
          ${session.customer_details?.name || null},
          ${productSlugs},
          ${session.amount_total || 0},
          TRUE
        );
      `;
    }
    return { alreadySent: false, recorded: true };
  } catch (err) {
    console.error(
      "Order database bookkeeping failed (email will still be attempted) — is a Neon Postgres database connected to this Vercel project yet? Storage > Create Database > Neon.",
      err
    );
    return { alreadySent: false, recorded: false };
  }
}

/**
 * Gift card purchases are a completely separate flow from product orders —
 * there's no catalog product/slug involved, so this must be checked before
 * the normal order-confirmation path runs. Idempotency comes from the same
 * pattern as recordOrder: stripe_session_id is UNIQUE, so a Stripe retry of
 * this webhook can never mint two codes for one purchase.
 */
async function handleGiftCardPurchase(session: Stripe.Checkout.Session): Promise<boolean> {
  const purchaserEmail = session.metadata?.purchaserEmail || session.customer_details?.email || "";
  const recipientEmail = session.metadata?.recipientEmail || purchaserEmail;
  const recipientName = session.metadata?.recipientName || "";
  const message = session.metadata?.message || "";
  const amountPence = session.amount_total || 0;

  if (!purchaserEmail) {
    console.error(`Gift card session ${session.id} has no purchaser email — cannot deliver.`);
    return false;
  }

  try {
    await ensureGiftCardsTable();
    const sql = getSql();

    const existing = await sql`
      SELECT code FROM gift_cards WHERE stripe_session_id = ${session.id};
    `;
    let code: string;
    if (existing.length > 0) {
      code = existing[0].code as string; // already processed (Stripe retry) — reuse, don't re-email a fresh code
    } else {
      code = generateGiftCardCode();
      await sql`
        INSERT INTO gift_cards (code, initial_balance_pence, balance_pence, purchaser_email, recipient_email, recipient_name, message, stripe_session_id)
        VALUES (${code}, ${amountPence}, ${amountPence}, ${purchaserEmail}, ${recipientEmail}, ${recipientName || null}, ${message || null}, ${session.id});
      `;
    }

    const greeting = recipientName ? `Hi ${recipientName},` : "Hi there,";
    const giftedLine =
      recipientEmail !== purchaserEmail
        ? `${purchaserEmail} sent you a Velluvia Gift Card worth ${formatPrice(amountPence)}!`
        : `Your Velluvia Gift Card worth ${formatPrice(amountPence)} is ready to use.`;
    const messageBlock = message ? `\nTheir message to you:\n"${message}"\n` : "";

    await sendEmail({
      to: recipientEmail,
      subject: "Your Velluvia Gift Card",
      text: `${greeting}

${giftedLine}
${messageBlock}
Your gift card code:
${code}

Enter this code at checkout on velluvia.co.uk against any gift set — it never expires, and can be used across multiple orders until the balance runs out.

With love,
Velluvia`,
    });

    // Let the purchaser know it was sent, if it went to someone else.
    if (recipientEmail !== purchaserEmail) {
      await sendEmail({
        to: purchaserEmail,
        subject: "Your Velluvia Gift Card has been sent",
        text: `Hi,

Your ${formatPrice(amountPence)} Velluvia Gift Card has been emailed to ${recipientEmail}.

With love,
Velluvia`,
      });
    }

    return true;
  } catch (err) {
    console.error("Gift card purchase handling failed:", err);
    return false;
  }
}

/**
 * Deducts a redeemed gift card's balance — only ever called after payment
 * has actually succeeded (never at redemption-check time), and only once
 * per session via the same orders-table idempotency check used for regular
 * order recording, so a Stripe webhook retry can't double-deduct.
 */
async function deductGiftCardBalance(session: Stripe.Checkout.Session) {
  const code = session.metadata?.giftCardCode;
  const redeemedPence = Number(session.metadata?.giftCardRedeemedPence || 0);
  if (!code || !redeemedPence) return;

  try {
    await ensureGiftCardsTable();
    const sql = getSql();
    await sql`
      UPDATE gift_cards
      SET balance_pence = GREATEST(0, balance_pence - ${redeemedPence})
      WHERE code = ${code};
    `;
  } catch (err) {
    console.error(`Failed to deduct gift card ${code} balance for session ${session.id}:`, err);
  }
}

export async function POST(req: NextRequest) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error("STRIPE_WEBHOOK_SECRET is not set — rejecting webhook.");
    return NextResponse.json({ error: "Webhook not configured." }, { status: 500 });
  }

  const stripe = getStripe();
  const signature = req.headers.get("stripe-signature");
  const rawBody = await req.text();

  let event: Stripe.Event;
  try {
    if (!signature) throw new Error("Missing stripe-signature header.");
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err: any) {
    console.error("Webhook signature verification failed:", err.message);
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }

  if (event.type !== "checkout.session.completed") {
    return NextResponse.json({ received: true });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  if (session.metadata?.type === "gift_card") {
    const delivered = await handleGiftCardPurchase(session);
    return NextResponse.json({ received: true, giftCardDelivered: delivered });
  }

  let productSlugs: string[] = [];
  let itemLabels: string[] = [];
  try {
    const lineItems = await stripe.checkout.sessions.listLineItems(session.id, {
      expand: ["data.price.product"],
      limit: 100,
    });
    productSlugs = lineItems.data
      .map((item) => {
        const product = item.price?.product;
        if (!product || typeof product === "string" || !("metadata" in product)) return null;
        return (product as any).metadata?.slug as string | undefined;
      })
      .filter((slug): slug is string => Boolean(slug));
    itemLabels = lineItems.data.map((item) => {
      const product = item.price?.product;
      const name =
        product && typeof product !== "string" && "name" in product
          ? (product as Stripe.Product).name
          : item.description || "Item";
      return (item.quantity ?? 1) > 1 ? `${name} × ${item.quantity}` : name;
    });
  } catch (err) {
    console.error("Could not fetch line items for order email — sending without item list:", err);
  }

  // Check for a duplicate delivery first (best-effort — see recordOrder), then
  // send the email regardless of whether that check succeeded.
  const { alreadySent } = await recordOrder(session, productSlugs);
  if (alreadySent) {
    return NextResponse.json({ received: true, alreadyProcessed: true });
  }

  // Only deduct once, on the same "genuinely new" path as the confirmation
  // email below — a Stripe retry that hits the alreadySent branch above must
  // never reach here a second time.
  await deductGiftCardBalance(session);

  // Which delivery option they chose (Standard / Express), for the dispatch email.
  let deliveryLabel: string | null = null;
  try {
    const rate = session.shipping_cost?.shipping_rate;
    if (rate) {
      const r = typeof rate === "string" ? await stripe.shippingRates.retrieve(rate) : rate;
      deliveryLabel = r.display_name || null;
    }
  } catch (err) {
    console.error("Could not look up the delivery option for the order email:", err);
  }

  const emailed = await sendConfirmationEmail(session, productSlugs, itemLabels, deliveryLabel);
  if (!emailed) {
    console.error(
      `Order ${session.id} completed but no confirmation email could be sent — check RESEND_API_KEY and that your sending domain is verified in Resend.`
    );
  }

  // Best-effort, isolated from everything above — a Meta API hiccup should
  // never affect whether the customer gets their confirmation email.
  try {
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://www.velluvia.co.uk";
    await sendMetaPurchaseEvent({
      eventId: session.id, // shared with the client-side Pixel event for deduplication
      email: session.customer_details?.email || undefined,
      valueMinorUnits: session.amount_total || 0,
      currency: session.currency || "gbp",
      eventSourceUrl: `${siteUrl}/checkout/success`,
    });
  } catch (err) {
    console.error("Meta Purchase event failed (order still processed normally):", err);
  }

  // Always acknowledge the webhook once we've made a genuine attempt, so Stripe
  // doesn't retry indefinitely for a persistent config issue that a retry can't
  // fix (e.g. wrong SMTP credentials) — the console error above is what should
  // get investigated, not Stripe hammering this endpoint.
  return NextResponse.json({ received: true, emailed });
}
