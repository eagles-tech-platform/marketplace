const crypto = require("crypto");
const SubscriptionPlan = require("../models/SubscriptionPlan");
const Subscription = require("../models/Subscription");
const Payment = require("../models/Payment");
const { claimNextSlot, getStatus: getFoundingStatus } = require("../models/FoundingMemberCounter");
const { currencyForState } = require("../utils/currency");
const { getSubscriptionPrice, getPricesForTier, getConfiguredCurrencies } = require("../config/subscriptionPricing");
const { isLive } = require("../config/paymentConfig");
const { notify } = require("../utils/notify");
const { encryptSecret } = require("../utils/subscriptionCrypto");
const paystack = require("../services/paystack");
const flutterwave = require("../services/flutterwave");

// Prices are deliberately not hardcoded here. Backend environment variables are
// the single source of truth for NGN and USD subscription amounts.
const DEFAULT_PLANS = [
  { name: "Basic", tier: "basic", role: "both", priceNgnMonthly: 0, priceNgnQuarterly: 0, priceNgnYearly: 0, priceUsdMonthly: 0, priceUsdQuarterly: 0, priceUsdYearly: 0, features: ["List up to 5 active services", "Standard placement in search results", "Email support"] },
  { name: "Pro", tier: "pro", role: "both", priceNgnMonthly: 0, priceNgnQuarterly: 0, priceNgnYearly: 0, priceUsdMonthly: 0, priceUsdQuarterly: 0, priceUsdYearly: 0, features: ["Unlimited active services", "Priority placement in search & recommendations", "Verified badge fee discount", "Priority support"] },
];

const INTERVALS = {
  monthly: { months: 1, flutterwave: "monthly" },
  quarterly: { months: 3, flutterwave: "quarterly" },
  annual: { months: 12, flutterwave: "yearly" },
};
const RETRY_DELAYS_DAYS = [1, 3, 5];

async function ensurePlansExist() {
  if (await SubscriptionPlan.countDocuments() === 0) await SubscriptionPlan.insertMany(DEFAULT_PLANS);
  // Backfill quarterly amounts for older plan documents without changing existing prices.
  const plans = await SubscriptionPlan.find({ $or: [{ priceNgnQuarterly: { $exists: false } }, { priceUsdQuarterly: { $exists: false } }] });
  for (const plan of plans) {
    plan.priceNgnQuarterly ??= plan.priceNgnMonthly * 3;
    plan.priceUsdQuarterly ??= plan.priceUsdMonthly * 3;
    await plan.save();
  }
}

function addMonthsClamped(from, months) {
  const date = new Date(from);
  const day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() + months);
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(day, lastDay));
  return date;
}

function priceFor(plan, currency, interval) {
  // Ignore old/stale database prices: checkout always uses backend env.
  return getSubscriptionPrice(plan.tier, currency, interval);
}

function planCacheKey(currency, interval) { return `${currency}_${interval}`; }

async function getFlutterwavePlan(plan, currency, interval, amount) {
  const key = planCacheKey(currency, interval);
  const cached = plan.gatewayPlans?.get?.(key) || plan.gatewayPlans?.[key];
  if (cached?.id && cached.amount === amount) return cached;
  const created = await flutterwave.createPaymentPlan({
    name: `Marketplace ${plan.name} ${interval}`.slice(0, 80),
    amount,
    currency,
    interval: INTERVALS[interval].flutterwave,
  });
  plan.gatewayPlans.set(key, { id: String(created.id), amount, currency, interval, createdAt: new Date() });
  await plan.save();
  return { id: String(created.id), amount, currency, interval };
}

async function getBillingCapabilities(req, res) {
  const paystackEnabled = isLive() && !!process.env.PAYSTACK_SECRET_KEY && !!process.env.SUBSCRIPTION_TOKEN_ENCRYPTION_KEY;
  const flutterwaveEnabled = isLive() && !!process.env.FLUTTERWAVE_SECRET_KEY;
  return res.json({
    recurringEnabled: paystackEnabled || flutterwaveEnabled,
    gateways: {
      paystack: { enabled: paystackEnabled, recurring: true, currencies: getConfiguredCurrencies("paystack") },
      flutterwave: { enabled: flutterwaveEnabled, recurring: true, currencies: getConfiguredCurrencies("flutterwave") },
    },
    intervals: ["monthly", "quarterly", "annual"],
    audiences: ["customer", "provider"],
    mode: isLive() ? "live" : "simulate",
  });
}

async function getPlans(req, res) {
  try {
    await ensurePlansExist();
    const plans = await SubscriptionPlan.find({ isActive: true }).sort({ priceNgnMonthly: 1 });
    const preferredCurrency = currencyForState(req.query.state);
    return res.json({ currency: preferredCurrency, preferredCurrency, currencies: ["NGN", "USD"], intervals: Object.keys(INTERVALS), plans: plans.map((p) => ({
      id: p._id, name: p.name, tier: p.tier, role: p.role, features: p.features,
      prices: getPricesForTier(p.tier),
    })) });
  } catch (err) {
    console.error("[subscriptions] getPlans:", err.message);
    return res.status(500).json({ message: "Could not fetch plans." });
  }
}

async function getFoundingMemberStatus(req, res) {
  try { return res.json(await getFoundingStatus()); }
  catch (err) { return res.status(500).json({ message: "Could not fetch founding member status." }); }
}

async function getMySubscription(req, res) {
  try {
    const subscriptions = await Subscription.find({ user: req.user._id }).populate("plan", "name tier features").sort({ createdAt: -1 });
    return res.json({ subscriptions, subscription: subscriptions.find((s) => s.audience === "customer") || subscriptions[0] || null });
  } catch (err) {
    console.error("[subscriptions] getMine:", err.message);
    return res.status(500).json({ message: "Could not fetch your subscriptions." });
  }
}

async function getMyHistory(req, res) {
  try {
    const subscriptionIds = await Subscription.find({ user: req.user._id }).distinct("_id");
    const payments = await Payment.find({ user: req.user._id, purpose: { $in: ["subscription_initial", "subscription_renewal"] }, "meta.subscriptionId": { $in: subscriptionIds } }).sort({ createdAt: -1 }).limit(100).select("amount currency provider status reference createdAt meta");
    return res.json({ payments });
  } catch (err) {
    console.error("[subscriptions] history:", err.message);
    return res.status(500).json({ message: "Could not fetch billing history." });
  }
}

async function enrollNewUser(user) {
  try {
    const claim = await claimNextSlot();
    if (claim) {
      const freeUntil = new Date(); freeUntil.setMonth(freeUntil.getMonth() + claim.freeMonths);
      await Subscription.updateOne({ user: user._id, audience: "customer" }, { $setOnInsert: { user: user._id, audience: "customer", status: "founding_free", isFoundingMember: true, foundingMemberNumber: claim.slotNumber, freeUntil, currency: currencyForState(user.state) } }, { upsert: true });
    } else {
      await Subscription.updateOne({ user: user._id, audience: "customer" }, { $setOnInsert: { user: user._id, audience: "customer", status: "none", currency: currencyForState(user.state) } }, { upsert: true });
    }
  } catch (err) { console.error("[subscriptions] enrollNewUser:", err.message); }
}

/**
 * Resolve an unfinished initial checkout before allowing another one.
 * A pending gateway transaction must never be duplicated. If we saved the
 * hosted checkout URL, return that exact URL so the customer can continue.
 * Only terminal gateway outcomes release the subscription for a new attempt.
 */
async function resumeOrReleasePendingCheckout(subscription, res) {
  const payment = await Payment.findOne({
    user: subscription.user,
    purpose: "subscription_initial",
    "meta.subscriptionId": String(subscription._id),
  }).sort({ createdAt: -1 });

  if (!payment || payment.status === "not_paid" || payment.status === "failed") {
    subscription.status = "not_paid";
    subscription.autoRenew = false;
    subscription.lastFailureCode = payment?.meta?.gatewayStatus || "checkout_not_completed";
    await subscription.save();
    return null;
  }

  if (payment.status === "success") {
    let verified;
    try {
      verified = payment.provider === "paystack"
        ? await paystack.verifyTransaction(payment.reference)
        : await flutterwave.verifyByReference(payment.reference);
    } catch (err) {
      console.warn("[subscriptions] successful payment re-verification deferred:", err.message);
      return res.status(503).json({ message: "Your payment was received. We are finishing subscription activation; please refresh shortly." });
    }
    const gatewayStatus = String(verified?.status || "").toLowerCase();
    const successful = payment.provider === "paystack"
      ? gatewayStatus === "success"
      : ["successful", "succeeded"].includes(gatewayStatus);
    if (successful) {
      await activateFromVerifiedPayment(payment, verified, payment.provider);
      const activated = await Subscription.findById(subscription._id);
      if (activated?.status === "pending") {
        return res.status(503).json({ message: "Your payment was received. We are finishing subscription activation; please refresh shortly." });
      }
      return res.status(200).json({
        message: "Your previous payment has been verified. Your subscription is now active.",
        subscription: activated,
        resumed: true,
        alreadyPaid: true,
      });
    }
    const activated = await Subscription.findById(subscription._id);
    if (activated?.status === "pending") {
      return res.status(503).json({ message: "Your payment was received. We are finishing subscription activation; please refresh shortly." });
    }
    return res.status(409).json({
      message: "This subscription payment has already been completed.",
      subscription: activated || subscription,
    });
  }

  if (payment.status !== "pending") return null;

  let verified;
  try {
    verified = payment.provider === "paystack"
      ? await paystack.verifyTransaction(payment.reference)
      : await flutterwave.verifyByReference(payment.reference);
  } catch (err) {
    console.warn("[subscriptions] existing checkout verification deferred:", err.message);
    return res.status(503).json({
      message: "We are checking your previous payment with the payment provider. Please wait a moment and try again; a second charge has not been started.",
    });
  }

  const gatewayStatus = String(verified?.status || "").toLowerCase();
  const successful = payment.provider === "paystack"
    ? gatewayStatus === "success"
    : ["successful", "succeeded"].includes(gatewayStatus);

  if (successful) {
    await activateFromVerifiedPayment(payment, verified, payment.provider);
    const activated = await Subscription.findById(subscription._id);
    return res.status(200).json({
      message: "Your previous payment has been verified. Your subscription is now active.",
      subscription: activated,
      resumed: true,
      alreadyPaid: true,
    });
  }

  const stillProcessing = ["pending", "processing", "in_process", "initiated", "awaiting_payment", "not_found", ""].includes(gatewayStatus);
  if (stillProcessing) {
    const checkoutUrl = payment.meta?.checkoutUrl;
    if (checkoutUrl) {
      return res.status(200).json({
        message: "Your previous checkout is still available. Continue with that payment instead of starting another one.",
        checkoutUrl,
        reference: payment.reference,
        subscriptionId: String(subscription._id),
        gateway: payment.provider,
        currency: payment.currency,
        amount: payment.amount,
        interval: subscription.interval,
        audience: subscription.audience,
        resumed: true,
      });
    }

    // Older deployments did not persist the hosted URL. We cannot reconstruct
    // it from a tx_ref, and must not create another charge while the old
    // transaction may still be payable.
    return res.status(409).json({
      message: "Your earlier payment is still pending. Return to the original payment tab to continue. If you no longer have it, wait for the provider to finalize the attempt or contact support; starting another checkout now could charge you twice.",
      reference: payment.reference,
    });
  }

  const wasCancelled = ["cancelled", "canceled", "abandoned"].includes(gatewayStatus);
  const terminalFailure = ["failed", "declined", "rejected", "error", "reversed", "expired"].includes(gatewayStatus);
  if (wasCancelled || terminalFailure) {
    await Payment.updateOne({ _id: payment._id, status: "pending" }, {
      $set: {
        status: wasCancelled ? "not_paid" : "failed",
        "meta.gatewayStatus": gatewayStatus,
        "meta.verifiedAt": new Date(),
      },
    });
    subscription.status = "not_paid";
    subscription.autoRenew = false;
    subscription.cancelledAt = wasCancelled ? new Date() : subscription.cancelledAt;
    subscription.lastFailureCode = gatewayStatus || "payment_failed";
    await subscription.save();
    return null;
  }

  // Unknown provider states are treated conservatively as pending.
  return res.status(409).json({
    message: "The payment provider has not returned a final result yet. Your existing checkout is being preserved to prevent a duplicate charge.",
    reference: payment.reference,
  });
}

async function subscribe(req, res) {
  try {
    const { planId, interval, gateway, currency, audience = "customer", consent } = req.body || {};
    if (!planId || !["monthly", "quarterly", "annual"].includes(interval) || !["paystack", "flutterwave"].includes(gateway) || !["customer", "provider"].includes(audience) || !["NGN", "USD"].includes(currency)) {
      return res.status(400).json({ message: "Provide planId, interval, gateway, currency (NGN/USD) and audience (customer/provider)." });
    }
    if (audience === "provider" && !req.user.canBeProvider) return res.status(403).json({ message: "Only provider-enabled accounts can buy provider membership." });
    if (audience === "customer" && !req.user.canBeCustomer) return res.status(403).json({ message: "This account cannot buy customer membership." });

    const existing = await Subscription.findOne({ user: req.user._id, audience });
    const hasRecordedConsent = existing?.status === "pending" &&
      existing.metadata?.consentVersion && existing.metadata?.consentAt;
    if (consent !== true && !hasRecordedConsent) {
      return res.status(400).json({ message: "You must explicitly authorize recurring billing before continuing." });
    }
    if (existing && ["active", "past_due", "non_renewing"].includes(existing.status)) {
      return res.status(409).json({ message: "You already have an active membership for this account type. Manage or cancel it before purchasing another one.", subscription: existing });
    }
    if (existing?.status === "pending") {
      const pendingResult = await resumeOrReleasePendingCheckout(existing, res);
      if (pendingResult) return pendingResult;
    }

    const plan = await SubscriptionPlan.findById(planId);
    if (!plan || !plan.isActive || (plan.role !== "both" && plan.role !== audience)) return res.status(404).json({ message: "Plan is unavailable for this account type." });
    const amount = priceFor(plan, currency, interval);
    if (!amount) return res.status(400).json({ message: `This plan has no configured ${currency} ${interval} price. Configure SUBSCRIPTION_${plan.tier.toUpperCase()}_${currency}_${interval.toUpperCase()} in the backend environment.` });
    if (!getConfiguredCurrencies(gateway).includes(currency)) {
      return res.status(400).json({ message: `${gateway} recurring billing is not enabled for ${currency} on this deployment.` });
    }
    if (!isLive()) {
      return res.status(409).json({ message: "Recurring subscriptions are disabled in simulate mode. Use gateway test credentials and PAYMENTS_MODE=live in a staging environment." });
    }
    if (gateway === "paystack" && !process.env.SUBSCRIPTION_TOKEN_ENCRYPTION_KEY) return res.status(503).json({ message: "Paystack recurring billing is not configured. Contact support." });

    if (gateway === "flutterwave") {
      const otherFlutterwaveMembership = await Subscription.findOne({ user: req.user._id, gateway: "flutterwave", status: { $in: ["pending", "active", "past_due", "non_renewing"] }, audience: { $ne: audience } });
      if (otherFlutterwaveMembership) return res.status(409).json({ message: "This account already has a Flutterwave recurring membership for the other account type. Use Paystack for the second membership or cancel the existing Flutterwave mandate first." });
    }

    const subscription = await Subscription.findOneAndUpdate(
      { user: req.user._id, audience },
      { $set: { plan: plan._id, interval, currency, amount, gateway, status: "pending", autoRenew: true, cancelAtPeriodEnd: false, retryCount: 0, nextRetryAt: null, graceUntil: null, gatewayEmail: req.user.email, gatewayPlanId: null, gatewaySubscriptionId: null, lastFailureCode: null, metadata: { consentVersion: "recurring-v1", consentAt: new Date(), consentIp: req.ip, consentUserAgent: String(req.headers["user-agent"] || "").slice(0, 300) } } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    const reference = `subinit_${Date.now()}_${crypto.randomBytes(8).toString("hex")}`;
    const payment = await Payment.create({ user: req.user._id, purpose: "subscription_initial", provider: gateway, amount, currency, status: "pending", reference, meta: { subscriptionId: String(subscription._id), planId: String(plan._id), audience, interval } });
    const callbackUrl = `${(process.env.PAYMENT_CALLBACK_BASE_URL || process.env.CLIENT_URL || "").split(",")[0].replace(/\/+$/, "")}/subscription/callback`;

    try {
      let checkoutUrl;
      if (gateway === "paystack") {
        const tx = await paystack.initializeTransaction({ email: req.user.email, amountNaira: amount, reference, callbackUrl, metadata: { purpose: "subscription_initial", subscriptionId: String(subscription._id), userId: String(req.user._id), audience, interval } , currency });
        checkoutUrl = tx.authorization_url;
      } else {
        const gatewayPlan = await getFlutterwavePlan(plan, currency, interval, amount);
        subscription.gatewayPlanId = gatewayPlan.id;
        await subscription.save();
        const tx = await flutterwave.initializeTransaction({ email: req.user.email, name: req.user.name, amountNaira: amount, reference, redirectUrl: callbackUrl, currency, paymentPlanId: gatewayPlan.id, meta: { purpose: "subscription_initial", subscriptionId: String(subscription._id), userId: String(req.user._id), audience, interval } });
        checkoutUrl = tx.link;
      }
      // Keep the provider-hosted URL so a later visit to Pricing can resume
      // this exact payment instead of hitting a duplicate-subscription block.
      try {
        await Payment.updateOne({ _id: payment._id }, {
          $set: {
            "meta.checkoutUrl": checkoutUrl,
            "meta.checkoutCreatedAt": new Date(),
          },
        });
      } catch (persistError) {
        // The live checkout URL is still returned to the customer. Do not
        // mark a possibly payable gateway transaction as failed just because
        // persisting its resume URL encountered a transient database error.
        console.error("[subscriptions] checkout URL persistence failed:", persistError.message);
      }
      return res.status(201).json({ message: "Subscription checkout initialized.", checkoutUrl, reference, subscriptionId: subscription._id, gateway, currency, amount, interval, audience });
    } catch (gatewayError) {
      await Payment.updateOne({ _id: payment._id, status: "pending" }, { status: "failed", "meta.initFailure": true });
      await Subscription.updateOne({ _id: subscription._id, status: "pending" }, { status: "expired", autoRenew: false, lastFailureCode: "checkout_initialization_failed" });
      throw gatewayError;
    }
  } catch (err) {
    console.error("[subscriptions] subscribe:", err.message);
    return res.status(502).json({ message: "Could not initialize subscription checkout." });
  }
}

/**
 * Resolve a Flutterwave subscription to its provider-side individual ID.
 * Prefer Flutterwave's transaction_id filter for newly activated records;
 * fall back to the customer's email + shared plan, then fail closed unless
 * exactly one candidate matches. Never infer an ID from a payment-plan ID.
 */
async function resolveFlutterwaveSubscriptionId(subscription, verified = null) {
  if (subscription.gatewaySubscriptionId) {
    return { id: String(subscription.gatewaySubscriptionId), status: "unknown" };
  }
  if (!subscription.gatewayEmail || !subscription.gatewayPlanId) {
    throw new Error("Flutterwave subscription identity is incomplete (email or payment plan ID missing).");
  }

  let candidates = [];
  if (verified?.id) {
    try {
      candidates = await flutterwave.listSubscriptions({
        email: subscription.gatewayEmail,
        planId: subscription.gatewayPlanId,
        transactionId: verified.id,
        status: "active",
      });
    } catch (err) {
      console.warn("[subscriptions] Flutterwave transaction-specific subscription lookup failed:", err.message);
    }
  }
  if (!candidates.length) {
    candidates = await flutterwave.listSubscriptions({
      email: subscription.gatewayEmail,
      planId: subscription.gatewayPlanId,
      status: "active",
    });
  }
  if (!candidates.length) {
    // A customer may already have cancelled from Flutterwave's reminder email.
    candidates = await flutterwave.listSubscriptions({
      email: subscription.gatewayEmail,
      planId: subscription.gatewayPlanId,
      status: "cancelled",
    });
  }

  const email = String(subscription.gatewayEmail).trim().toLowerCase();
  const planId = String(subscription.gatewayPlanId);
  const expectedAmount = Number(subscription.amount);
  const matches = candidates.filter((candidate) => {
    const candidateEmail = String(candidate.customer?.customer_email || candidate.customer?.email || candidate.customer_email || "").trim().toLowerCase();
    const candidatePlan = String(candidate.plan?.id || candidate.plan || candidate.payment_plan || "");
    const candidateAmount = Number(candidate.amount);
    return candidateEmail === email && candidatePlan === planId &&
      (!Number.isFinite(expectedAmount) || !Number.isFinite(candidateAmount) || candidateAmount === expectedAmount) &&
      ["active", "cancelled", "canceled", "deactivated"].includes(String(candidate.status || "").toLowerCase());
  });

  if (matches.length !== 1 || !matches[0]?.id) {
    throw new Error(matches.length > 1
      ? "Flutterwave returned multiple matching subscriptions; cancellation was not attempted to avoid cancelling the wrong customer subscription."
      : "Flutterwave could not identify this customer's active subscription. No local cancellation was recorded.");
  }
  subscription.gatewaySubscriptionId = String(matches[0].id);
  await subscription.save();
  return { id: subscription.gatewaySubscriptionId, status: String(matches[0].status || "").toLowerCase() };
}

async function cancelFlutterwaveSubscription(subscription, verified = null) {
  const providerSubscription = await resolveFlutterwaveSubscriptionId(subscription, verified);
  let cancelled;
  if (["cancelled", "canceled", "deactivated"].includes(providerSubscription.status)) {
    // It was already cancelled through Flutterwave's email/dashboard flow.
    cancelled = { id: providerSubscription.id };
  } else {
    try {
      cancelled = await flutterwave.cancelSubscription(providerSubscription.id);
    } catch (cancelError) {
      const alreadyCancelled = await flutterwave.listSubscriptions({
        email: subscription.gatewayEmail,
        planId: subscription.gatewayPlanId,
        status: "cancelled",
      });
      const confirmed = alreadyCancelled.find((item) => String(item.id) === providerSubscription.id &&
        String(item.customer?.customer_email || item.customer?.email || item.customer_email || "").trim().toLowerCase() === String(subscription.gatewayEmail).trim().toLowerCase() &&
        String(item.plan?.id || item.plan || item.payment_plan || "") === String(subscription.gatewayPlanId));
      if (!confirmed) throw cancelError;
      cancelled = { id: confirmed.id };
    }
  }
  // Provider confirmation is required before changing local renewal state.
  subscription.gatewaySubscriptionId = String(cancelled.id);
  subscription.autoRenew = false;
  subscription.cancelAtPeriodEnd = true;
  subscription.status = subscription.currentPeriodEnd && subscription.currentPeriodEnd > new Date()
    ? "non_renewing"
    : "cancelled";
  subscription.cancelledAt = new Date();
  subscription.nextRetryAt = null;
  subscription.lastFailureCode = null;
  await subscription.save();
  return subscription;
}

async function activateFromVerifiedPayment(payment, verified, gateway) {
  const expectedAmount = Math.round(payment.amount * 100);
  const actualAmount = gateway === "paystack" ? Number(verified.amount) : Math.round(Number(verified.amount) * 100);
  const actualCurrency = String(verified.currency || "").toUpperCase();
  const statusOk = gateway === "paystack" ? verified.status === "success" : ["successful", "succeeded"].includes(verified.status);
  const referenceOk = gateway === "paystack" ? verified.reference === payment.reference : verified.tx_ref === payment.reference;
  if (!statusOk || !referenceOk || actualAmount !== expectedAmount || actualCurrency !== payment.currency) {
    const reason = "Gateway transaction did not exactly match expected status, reference, amount and currency.";
    await Payment.updateOne(
      { _id: payment._id, status: { $ne: "success" } },
      { $set: { status: "failed", "meta.verifyFailure": reason, "meta.verifiedAt": new Date() } }
    );
    const pendingSubscription = payment.meta?.subscriptionId
      ? await Subscription.findOne({ _id: payment.meta.subscriptionId, status: "pending" })
      : null;
    if (pendingSubscription) {
      pendingSubscription.status = "not_paid";
      pendingSubscription.autoRenew = false;
      pendingSubscription.lastFailureCode = "payment_verification_mismatch";
      await pendingSubscription.save();
    }
    throw new Error(reason);
  }

  const subId = payment.meta?.subscriptionId;
  let subscription = subId ? await Subscription.findById(subId).select("+paymentMethod.authorizationCiphertext +paymentMethod.authorizationIv +paymentMethod.authorizationTag") : null;
  if (!subscription && payment.purpose === "subscription_renewal") subscription = await Subscription.findOne({ lastPaymentReference: payment.reference });
  if (!subscription) throw new Error("Subscription record for verified payment was not found.");

  const claimed = await Payment.findOneAndUpdate({ _id: payment._id, status: { $ne: "success" } }, { status: "success", "meta.verifiedAt": new Date() }, { new: true });
  if (!claimed && payment.status !== "success") return subscription;
  if (!claimed && payment.status === "success" && String(subscription.lastPayment || "") === String(payment._id)) {
    return subscription; // Idempotent replay: this payment already granted this period.
  }

  const now = new Date();
  const isRenewal = payment.purpose === "subscription_renewal";
  const periodStart = isRenewal && subscription.currentPeriodEnd > now ? subscription.currentPeriodEnd : now;
  subscription.status = subscription.cancelAtPeriodEnd ? "non_renewing" : "active";
  subscription.currentPeriodStart = periodStart;
  subscription.currentPeriodEnd = addMonthsClamped(periodStart, INTERVALS[subscription.interval].months);
  subscription.nextPaymentDate = subscription.currentPeriodEnd;
  subscription.nextRetryAt = null;
  subscription.graceUntil = null;
  subscription.retryCount = 0;
  subscription.lastFailureCode = null;
  subscription.lastPayment = payment._id;
  subscription.lastPaymentReference = payment.reference;
  subscription.billingLockUntil = null;

  if (gateway === "paystack" && !isRenewal) {
    const authorization = verified.authorization || {};
    if (authorization.reusable === true && authorization.authorization_code) {
      const encrypted = encryptSecret(authorization.authorization_code);
      subscription.paymentMethod = {
        ...encrypted, reusable: true, brand: authorization.brand || authorization.card_type,
        last4: authorization.last4, expMonth: authorization.exp_month, expYear: authorization.exp_year,
      };
      subscription.autoRenew = !subscription.cancelAtPeriodEnd;
    } else {
      subscription.autoRenew = false;
      subscription.lastFailureCode = "authorization_not_reusable";
    }
  }
  if (gateway === "flutterwave") {
    subscription.autoRenew = !subscription.cancelAtPeriodEnd;
    if (!isRenewal && !subscription.gatewaySubscriptionId) {
      try {
        await resolveFlutterwaveSubscriptionId(subscription, verified);
      } catch (lookupError) {
        // Do not invalidate a verified, paid transaction because Flutterwave's
        // subscription listing may become visible a few seconds later. The
        // cancellation route retries discovery before it ever changes local state.
        console.warn("[subscriptions] Could not persist Flutterwave subscription ID yet:", lookupError.message);
      }
    }
  }
  await subscription.save();

  await notify({ userId: subscription.user, type: "payment", title: isRenewal ? "Subscription renewed" : "Subscription activated", message: isRenewal ? `Your ${subscription.interval} subscription renewal was successful.` : `Your ${subscription.interval} subscription is now active.`, link: "/dashboard/settings" });
  if (gateway === "paystack" && !isRenewal && !subscription.autoRenew) {
    await notify({ userId: subscription.user, type: "payment", title: "Automatic renewal unavailable", message: "Your payment succeeded, but the gateway did not return a reusable authorization. Your membership is active for this period; renew manually before it expires.", link: "/dashboard/settings" });
  }
  return subscription;
}

async function verifySubscriptionPayment(req, res) {
  try {
    const payment = await Payment.findOne({ reference: req.params.reference, user: req.user._id, purpose: { $in: ["subscription_initial", "subscription_renewal"] } });
    if (!payment) return res.status(404).json({ message: "Subscription payment not found." });
    if (payment.status === "success") {
      const subscription = await Subscription.findById(payment.meta?.subscriptionId);
      return res.json({ status: "success", payment, subscription });
    }

    const callbackStatus = String(req.query.status || "").toLowerCase();
    const callbackCancelled = ["cancelled", "canceled"].includes(callbackStatus);

    let verified;
    if (payment.provider === "paystack") {
      verified = await paystack.verifyTransaction(payment.reference);
    } else {
      const transactionId = req.query.transaction_id;
      verified = transactionId
        ? await flutterwave.verifyById(transactionId)
        : await flutterwave.verifyByReference(payment.reference);
    }

    const gatewayStatus = String(verified.status || "").toLowerCase();
    if (gatewayStatus === "not_found" && callbackCancelled) {
      await Payment.updateOne({ _id: payment._id, status: "pending" }, {
        $set: { status: "not_paid", "meta.cancelledAt": new Date(), "meta.gatewayCallbackStatus": callbackStatus },
      });
      const subscription = await Subscription.findOne({ _id: payment.meta?.subscriptionId, status: "pending" });
      if (subscription) {
        subscription.status = "not_paid";
        subscription.autoRenew = false;
        subscription.cancelledAt = new Date();
        subscription.lastFailureCode = "checkout_cancelled";
        await subscription.save();
      }
      return res.json({ status: "not_paid", payment: await Payment.findById(payment._id), subscription });
    }
    const isSuccessful = payment.provider === "paystack"
      ? gatewayStatus === "success"
      : ["successful", "succeeded"].includes(gatewayStatus);

    if (isSuccessful) {
      const subscription = await activateFromVerifiedPayment(payment, verified, payment.provider);
      return res.json({ status: "success", payment: await Payment.findById(payment._id), subscription });
    }

    if (["cancelled", "canceled", "abandoned"].includes(gatewayStatus)) {
      await Payment.updateOne({ _id: payment._id, status: "pending" }, {
        $set: { status: "not_paid", "meta.gatewayStatus": gatewayStatus, "meta.verifiedAt": new Date() },
      });
      const subscription = await Subscription.findOne({ _id: payment.meta?.subscriptionId, status: "pending" });
      if (subscription) {
        subscription.status = "not_paid";
        subscription.autoRenew = false;
        subscription.cancelledAt = new Date();
        subscription.lastFailureCode = "checkout_cancelled";
        await subscription.save();
      }
      return res.json({ status: "not_paid", payment: await Payment.findById(payment._id), subscription });
    }

    if (["failed", "declined", "rejected", "error"].includes(gatewayStatus)) {
      await Payment.updateOne({ _id: payment._id, status: "pending" }, {
        $set: { status: "failed", "meta.gatewayStatus": gatewayStatus, "meta.verifiedAt": new Date() },
      });
      const subscription = await Subscription.findOne({ _id: payment.meta?.subscriptionId, status: "pending" });
      if (subscription) {
        subscription.status = "not_paid";
        subscription.autoRenew = false;
        subscription.lastFailureCode = gatewayStatus;
        await subscription.save();
      }
      return res.json({ status: "failed", payment: await Payment.findById(payment._id), subscription });
    }

    return res.json({ status: "pending", payment: await Payment.findById(payment._id) });
  } catch (err) {
    console.error("[subscriptions] verify:", err.message);
    const refreshedPayment = await Payment.findOne({ reference: req.params.reference, user: req.user._id });
    if (refreshedPayment?.status === "failed") {
      const subscription = await Subscription.findById(refreshedPayment.meta?.subscriptionId);
      return res.json({ status: "failed", payment: refreshedPayment, subscription });
    }
    return res.status(502).json({ message: "Could not verify the payment status with the gateway. It remains pending until verification succeeds." });
  }
}

async function handlePaystackChargeSuccess(reference) {
  const payment = await Payment.findOne({ reference, purpose: { $in: ["subscription_initial", "subscription_renewal"] } });
  if (!payment) return false;
  const verified = await paystack.verifyTransaction(reference);
  await activateFromVerifiedPayment(payment, verified, "paystack");
  return true;
}

async function handlePaystackChargeFailure(reference) {
  const payment = await Payment.findOne({ reference, purpose: { $in: ["subscription_initial", "subscription_renewal"] } });
  if (!payment || payment.status !== "pending") return Boolean(payment);
  const verified = await paystack.verifyTransaction(reference);
  const status = String(verified.status || "").toLowerCase();
  if (status === "success") {
    await activateFromVerifiedPayment(payment, verified, "paystack");
    return true;
  }
  if (["abandoned", "cancelled", "canceled"].includes(status)) {
    await Payment.updateOne({ _id: payment._id, status: "pending" }, { $set: { status: "not_paid", "meta.gatewayStatus": status, "meta.verifiedAt": new Date() } });
  } else if (["failed", "reversed", "declined", "rejected"].includes(status)) {
    await Payment.updateOne({ _id: payment._id, status: "pending" }, { $set: { status: "failed", "meta.gatewayStatus": status, "meta.verifiedAt": new Date() } });
  } else {
    return true; // Still pending at the gateway.
  }

  const subscription = await Subscription.findById(payment.meta?.subscriptionId);
  if (subscription && payment.purpose === "subscription_initial" && subscription.status === "pending") {
    subscription.status = "not_paid";
    subscription.autoRenew = false;
    subscription.cancelledAt = ["abandoned", "cancelled", "canceled"].includes(status) ? new Date() : subscription.cancelledAt;
    subscription.lastFailureCode = status || "payment_failed";
    await subscription.save();
  } else if (subscription && payment.purpose === "subscription_renewal" && ["active", "past_due"].includes(subscription.status)) {
    subscription.status = "past_due";
    subscription.retryCount = Number(subscription.retryCount || 0) + 1;
    subscription.lastFailureCode = status || "renewal_failed";
    await subscription.save();
  }
  return true;
}

async function handleFlutterwaveWebhook(payload) {
  const data = payload?.data || {};
  const eventType = payload?.type || payload?.event;
  if (eventType === "subscription.cancelled" || data.status === "deactivated") {
    const email = String(data.customer?.email || data.customer?.customer_email || "").trim().toLowerCase();
    const planId = String(data.plan?.id || data.payment_plan || "");
    const providerId = data.id ? String(data.id) : "";
    let sub = providerId
      ? await Subscription.findOne({ gateway: "flutterwave", gatewaySubscriptionId: providerId })
      : null;
    if (!sub && email && planId) {
      const matches = await Subscription.find({
        gateway: "flutterwave", gatewayEmail: email, gatewayPlanId: planId,
        status: { $in: ["active", "past_due", "non_renewing"] },
      }).limit(2);
      if (matches.length === 1) sub = matches[0];
    }
    if (sub) {
      sub.gatewaySubscriptionId = sub.gatewaySubscriptionId || providerId || undefined;
      sub.autoRenew = false;
      sub.cancelAtPeriodEnd = true;
      sub.status = sub.currentPeriodEnd && sub.currentPeriodEnd > new Date() ? "non_renewing" : "cancelled";
      sub.cancelledAt = new Date();
      sub.nextRetryAt = null;
      await sub.save();
    } else {
      console.warn("[subscriptions] Flutterwave cancellation webhook could not be matched uniquely; no local subscription was changed.");
    }
    return;
  }
  if (!data.id) return;
  const verified = await flutterwave.verifyById(data.id);
  const reference = verified.tx_ref;
  if (!reference) throw new Error("Flutterwave verification did not return tx_ref.");
  let payment = await Payment.findOne({ reference, purpose: { $in: ["subscription_initial", "subscription_renewal"] } });
  if (!payment) {
    const email = verified.customer?.email || data.customer?.email;
    const planId = String(verified.payment_plan || data.payment_plan || data.plan?.id || "");
    const filter = { gateway: "flutterwave", gatewayEmail: email, status: { $in: ["active", "past_due", "non_renewing"] } };
    if (planId) filter.gatewayPlanId = planId;
    if (Number.isFinite(Number(verified.amount))) filter.amount = Number(verified.amount);
    if (verified.currency) filter.currency = String(verified.currency).toUpperCase();
    const matches = await Subscription.find(filter).limit(2);
    if (matches.length !== 1) return; // fail closed if customer has ambiguous subscriptions
    const sub = matches[0];
    payment = await Payment.findOneAndUpdate({ reference }, { $setOnInsert: { user: sub.user, purpose: "subscription_renewal", provider: "flutterwave", amount: sub.amount, currency: sub.currency, status: "pending", reference, meta: { subscriptionId: String(sub._id), webhookCreated: true } } }, { new: true, upsert: true });
  }
  if (["successful", "succeeded"].includes(verified.status)) {
    await activateFromVerifiedPayment(payment, verified, "flutterwave");
  } else if (payment.status === "pending") {
    const gatewayStatus = String(verified.status || "unsuccessful").toLowerCase();
    const wasCancelled = ["cancelled", "canceled", "abandoned"].includes(gatewayStatus);
    const isStillProcessing = ["pending", "processing", "in_process", "initiated", "awaiting_payment"].includes(gatewayStatus);
    // Flutterwave can send an event while a payment is still being processed.
    // Do not convert an in-flight transaction into a terminal failure.
    if (isStillProcessing) return;
    const isTerminalFailure = ["failed", "declined", "rejected", "error", "reversed", "expired", "unsuccessful"].includes(gatewayStatus);
    if (!wasCancelled && !isTerminalFailure) {
      console.warn("[subscriptions] Flutterwave webhook returned an unrecognized transaction state; preserving pending payment:", gatewayStatus);
      return;
    }
    await Payment.updateOne({ _id: payment._id, status: "pending" }, {
      $set: { status: wasCancelled ? "not_paid" : "failed", "meta.failure": gatewayStatus, "meta.verifiedAt": new Date() },
    });
    const sub = await Subscription.findById(payment.meta?.subscriptionId);
    if (sub && payment.purpose === "subscription_initial" && sub.status === "pending") {
      sub.status = "not_paid";
      sub.autoRenew = false;
      sub.cancelledAt = wasCancelled ? new Date() : sub.cancelledAt;
      sub.lastFailureCode = gatewayStatus;
      await sub.save();
    } else if (sub && ["active", "past_due"].includes(sub.status)) {
      sub.status = "past_due";
      sub.retryCount = Number(sub.retryCount || 0) + 1;
      sub.lastFailureCode = gatewayStatus;
      await sub.save();
      if (sub.retryCount === 1 || sub.retryCount >= 3) await notify({ userId: sub.user, type: "payment", title: "Subscription payment needs attention", message: "Flutterwave could not complete your recurring charge. It may retry automatically; please check your card or bank balance.", link: "/dashboard/settings" });
    }
  }
}

async function cancelMySubscription(req, res) {
  try {
    const sub = await Subscription.findOne({ _id: req.params.id, user: req.user._id });
    if (!sub) return res.status(404).json({ message: "Subscription not found." });
    if (!["active", "past_due", "pending", "non_renewing"].includes(sub.status)) {
      return res.status(400).json({ message: "This subscription cannot be cancelled in its current state." });
    }

    if (sub.gateway === "flutterwave") {
      if (sub.status === "non_renewing" && !sub.autoRenew) {
        return res.json({ message: "Automatic renewal has already been stopped. Access remains until the paid period ends.", subscription: sub });
      }
      await cancelFlutterwaveSubscription(sub);
    } else {
      sub.autoRenew = false;
      sub.cancelAtPeriodEnd = true;
      sub.status = sub.currentPeriodEnd && sub.currentPeriodEnd > new Date() ? "non_renewing" : "cancelled";
      sub.cancelledAt = new Date();
      sub.nextRetryAt = null;
      await sub.save();
    }

    await notify({ userId: sub.user, type: "payment", title: "Subscription cancellation confirmed", message: "Your subscription will not renew. Access remains available until the end of the paid period.", link: "/dashboard/settings" });
    return res.json({ message: "Automatic renewal has been stopped. Access remains until the paid period ends.", subscription: sub });
  } catch (err) {
    console.error("[subscriptions] cancel:", err.message);
    if (/multiple matching|could not identify|identity is incomplete/i.test(err.message)) {
      return res.status(409).json({ message: err.message });
    }
    return res.status(502).json({ message: "Flutterwave could not confirm cancellation. Your Marketplace subscription has not been marked cancelled. Please retry or contact support.", detail: process.env.NODE_ENV === "development" ? err.message : undefined });
  }
}

async function requestRetry(req, res) {
  const sub = await Subscription.findOne({ _id: req.params.id, user: req.user._id });
  if (!sub) return res.status(404).json({ message: "Subscription not found." });
  if (sub.gateway !== "paystack" || sub.status !== "past_due" || !sub.autoRenew || !sub.paymentMethod?.reusable) return res.status(409).json({ message: "This subscription cannot be retried automatically. Update your payment method or contact support." });
  sub.nextRetryAt = new Date();
  await sub.save();
  return res.json({ message: "A renewal retry has been queued. You will be notified when it is processed." });
}

async function adminListSubscriptions(req, res) {
  try {
    const { status, gateway, audience } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (gateway) filter.gateway = gateway;
    if (audience) filter.audience = audience;
    const subscriptions = await Subscription.find(filter).populate("user", "name email activeRole").populate("plan", "name tier").sort({ updatedAt: -1 }).limit(300);
    return res.json({ subscriptions });
  } catch (err) { return res.status(500).json({ message: "Could not fetch subscriptions." }); }
}

async function adminCancelSubscription(req, res) {
  try {
    const sub = await Subscription.findById(req.params.id);
    if (!sub) return res.status(404).json({ message: "Subscription not found." });
    if (sub.gateway === "flutterwave") {
      if (!(sub.status === "non_renewing" && !sub.autoRenew)) await cancelFlutterwaveSubscription(sub);
    } else {
      sub.autoRenew = false;
      sub.cancelAtPeriodEnd = true;
      sub.status = sub.currentPeriodEnd && sub.currentPeriodEnd > new Date() ? "non_renewing" : "cancelled";
      sub.cancelledAt = new Date();
      sub.nextRetryAt = null;
      await sub.save();
    }
    await notify({ userId: sub.user, type: "payment", title: "Subscription cancelled by support", message: "Marketplace support has stopped your subscription from renewing. Access remains until the paid period ends.", link: "/dashboard/settings" });
    return res.json({ message: "Subscription renewal stopped.", subscription: sub });
  } catch (err) { return res.status(500).json({ message: "Could not cancel subscription." }); }
}

module.exports = { getBillingCapabilities, getPlans, getFoundingMemberStatus, getMySubscription, getMyHistory, enrollNewUser, subscribe, verifySubscriptionPayment, handlePaystackChargeSuccess, handlePaystackChargeFailure, handleFlutterwaveWebhook, cancelMySubscription, requestRetry, adminListSubscriptions, adminCancelSubscription, activateFromVerifiedPayment };
