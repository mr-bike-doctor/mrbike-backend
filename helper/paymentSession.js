const Payment = require("../models/Payment");
const Booking = require("../models/Booking");
const crypto = require("crypto");
const payu = require("../services/payuService");
const { verifyPayuTransaction } = require("../services/payuVerificationService");

const ORDER_LOCK_MS = 60 * 1000;

async function acquirePaymentOrderLock(bookingId) {
  const token = crypto.randomUUID();
  const now = new Date();
  const booking = await Booking.findOneAndUpdate(
    {
      _id: bookingId,
      payment_status: { $ne: "completed" },
      $or: [
        { paymentOrderLockUntil: null },
        { paymentOrderLockUntil: { $exists: false } },
        { paymentOrderLockUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        paymentOrderLockToken: token,
        paymentOrderLockUntil: new Date(now.getTime() + ORDER_LOCK_MS),
      },
    },
    { new: true },
  ).select("+paymentOrderLockToken +paymentOrderLockUntil");

  if (!booking) {
    const error = new Error("A payment order is already being created or payment is complete");
    error.code = "PAYMENT_ORDER_LOCKED";
    throw error;
  }
  return token;
}

async function releasePaymentOrderLock(bookingId, token) {
  if (!token) return;
  await Booking.updateOne(
    { _id: bookingId, paymentOrderLockToken: token },
    { $unset: { paymentOrderLockToken: 1, paymentOrderLockUntil: 1 } },
  );
}

// Close one PENDING payment at PayU before it is retired locally. Throws
// code PAYMENT_ALREADY_PAID when PayU says the attempt was paid. Rows from
// the retired Cashfree integration have no live gateway left to call and
// are closed locally only.
async function terminatePaymentSession(payment) {
  if (payment?.metadata?.gateway !== payu.PAYU_GATEWAY || !payment.orderId) return;
  try {
    await payu.cancelQr(payment.orderId, {
      verify: async () => {
        const result = await verifyPayuTransaction(payment, { force: true });
        if (result.deferred) {
          const error = new Error("PayU verification is throttled; the old QR was not retired locally");
          error.code = "PAYU_VERIFY_DEFERRED";
          throw error;
        }
        return result.details;
      },
    });
  } catch (error) {
    if (error.code === "PAYU_ALREADY_PAID") error.code = "PAYMENT_ALREADY_PAID";
    throw error;
  }
}

/**
 * Cancel any still-PENDING payment sessions for a booking.
 *
 * Called whenever the dealer (re)selects a payment method or generates a
 * fresh QR, so a stale/abandoned order can never be paid later and get
 * mistaken by the webhook for the customer's current, active session.
 * SUCCESS/FAILED/CANCELLED/EXPIRED payments are left untouched.
 *
 * @param {string|ObjectId} bookingId
 * @returns {number} how many pending sessions were cancelled
 */
async function cancelPendingPaymentSessions(bookingId, reason = "payment_method_changed") {
  const pendingPayments = await Payment.find({ booking_id: bookingId, order_status: "PENDING" });
  for (const payment of pendingPayments) {
    await terminatePaymentSession(payment);
    // A row whose own QR lifetime already elapsed is recorded as EXPIRED so
    // the history says what actually happened; anything else we tore down
    // deliberately is CANCELLED. Either way it leaves PENDING, which is what
    // frees the one_pending_payment_per_booking index for the fresh order.
    const expiresAt = new Date(payment.metadata?.expiry_time || 0).getTime();
    const lapsed = !Number.isFinite(expiresAt) || expiresAt <= Date.now();
    payment.order_status = lapsed ? "EXPIRED" : "CANCELLED";
    payment.gateway_status = "TERMINATED";
    payment.metadata = {
      ...payment.metadata,
      cancelled_at: new Date(),
      cancelled_reason: reason,
      gateway_termination_requested: true,
    };
    await payment.save();
  }
  return pendingPayments.length;
}

// A SUCCESS gateway row on a booking that is still collecting payment means
// the customer's money already arrived but was not applied (flagged for
// review, or a confirmation still being finished). Collecting again — by
// cash or a fresh QR — would charge the customer twice.
async function findReceivedPayment(bookingId) {
  return Payment.findOne({ booking_id: bookingId, order_status: "SUCCESS" })
    .select("_id orderId metadata")
    .lean();
}

const RECEIVED_PAYMENT_CONFLICT = Object.freeze({
  code: "PAYMENT_ALREADY_RECEIVED",
  message:
    "An online payment has already been received for this booking and is under verification. Do not collect it again; contact support if the booking does not update.",
});

// Why a pending PayU session could not be retired, as the 409 the dealer
// app shows. Nothing changes on the booking in either case.
function paymentSessionConflict(error) {
  if (error?.code === "PAYMENT_ALREADY_PAID") {
    return {
      code: "PAYMENT_ALREADY_PAID",
      message:
        "The customer has already paid the current QR. Do not collect again; the payment is being verified.",
    };
  }
  return {
    code: "PAYU_CANCELLATION_UNRESOLVED",
    message:
      "Could not confirm with PayU that the current QR is closed, so the payment method was not changed. Check the payment status and try again.",
  };
}

module.exports = {
  acquirePaymentOrderLock,
  releasePaymentOrderLock,
  terminatePaymentSession,
  cancelPendingPaymentSessions,
  findReceivedPayment,
  paymentSessionConflict,
  RECEIVED_PAYMENT_CONFLICT,
};
