/**
 * Re-verifies stale PENDING PayU transactions — booking UPI QRs and dealer
 * wallet top-ups — that neither a webhook nor a client poll has resolved
 * (webhook never arrived, dealer closed the app, top-up WebView closed early).
 *
 * It adds no new verdict logic: every row goes through the same verifier the
 * status endpoints and the webhook already use —
 *   UPI_QR        → reconcilePayuPayment       (controller/payuQRController.js)
 *   WALLET_TOPUP  → verifyAndRecordWalletTopup + finalizeWalletTopup
 *                                              (controller/payment.js, services/walletTopupService.js)
 * Both are idempotent, so a row raced by a webhook or a poll is harmless.
 *
 * Safety:
 *  - read-only towards PayU (verify_payment only; never cancels or creates);
 *  - rows become eligible after STALE_AFTER; recent rows are checked every
 *    RECHECK_EVERY and older unresolved rows are checked once per day;
 *  - each row is claimed atomically and checked at a controlled interval;
 *  - a small batch per run; skipped entirely when PayU is not configured or
 *    PAYU_PENDING_SWEEP_ENABLED=false.
 */
const Payment = require("../models/Payment")
const payu = require("../services/payuService")
const payuRequestGate = require("../services/payuMerchantRequestGate")

const MINUTE = 60 * 1000
const STALE_AFTER_MS = 2 * MINUTE
const RECHECK_EVERY_MS = 10 * MINUTE
const MAX_AGE_MS = 24 * 60 * MINUTE
const OLD_PENDING_RECHECK_EVERY_MS = 24 * 60 * MINUTE
const BATCH_SIZE = 20
const RUN_INTERVAL_MS = 5 * MINUTE
const SWEPT_TYPES = ["UPI_QR", "WALLET_TOPUP"]

const isEnabled = () => String(process.env.PAYU_PENDING_SWEEP_ENABLED ?? "true").toLowerCase() !== "false"

// Resolved lazily so loading this job never pulls the controllers in early.
const defaultDeps = () => {
  const { reconcilePayuPayment } = require("../controller/payuQRController")
  const { verifyAndRecordWalletTopup } = require("../controller/payment")
  const { finalizeWalletTopup } = require("../services/walletTopupService")
  return { reconcilePayuPayment, verifyAndRecordWalletTopup, finalizeWalletTopup }
}

const recheckDue = (now, intervalMs = RECHECK_EVERY_MS) => ({
  $or: [
    { "metadata.last_status_check": { $exists: false } },
    { "metadata.last_status_check": null },
    { "metadata.last_status_check": { $lte: new Date(now.getTime() - intervalMs) } },
  ],
})

const staleFilter = (now) => ({
  order_status: "PENDING",
  "metadata.gateway": payu.PAYU_GATEWAY,
  payment_type: { $in: SWEPT_TYPES },
  createdAt: { $lte: new Date(now.getTime() - STALE_AFTER_MS) },
  $and: [
    {
      $or: [
        {
          $and: [
            { createdAt: { $gt: new Date(now.getTime() - MAX_AGE_MS) } },
            recheckDue(now),
          ],
        },
        {
          $and: [
            { createdAt: { $lte: new Date(now.getTime() - MAX_AGE_MS) } },
            recheckDue(now, OLD_PENDING_RECHECK_EVERY_MS),
          ],
        },
      ],
    },
    {
      $or: [
        { "metadata.payu_verification.next_allowed_at": { $exists: false } },
        { "metadata.payu_verification.next_allowed_at": null },
        { "metadata.payu_verification.next_allowed_at": { $lte: now } },
      ],
    },
    {
      $or: [
        { "metadata.payu_verification.retry_after_until": { $exists: false } },
        { "metadata.payu_verification.retry_after_until": null },
        { "metadata.payu_verification.retry_after_until": { $lte: now } },
      ],
    },
  ],
})

async function sweepStalePayuPayments({ io = null, now = new Date(), deps, cooldownRemainingMs } = {}) {
  if (!isEnabled()) return { skipped: "disabled" }
  if (!payu.getPayuConfig()) return { skipped: "payu_not_configured" }
  // While PayU's merchant cooldown is active, don't claim any row: claiming
  // would push that row's own retry window out without reaching PayU at all.
  const readCooldown = cooldownRemainingMs || payuRequestGate.payuCooldownRemainingMs
  const remaining = await readCooldown().catch(() => 0)
  if (remaining > 0) return { skipped: "payu_cooldown", retryAfterMs: remaining }
  const { reconcilePayuPayment, verifyAndRecordWalletTopup, finalizeWalletTopup } = deps || defaultDeps()

  const candidates = await Payment.find(staleFilter(now))
    .sort({ createdAt: 1 })
    .limit(BATCH_SIZE)
    .select("_id")
    .lean()

  const summary = { checked: 0, paid: 0, errors: 0, rateLimited: false }
  for (const candidate of candidates) {
    // Claim: only the worker that moves last_status_check forward checks it.
    const payment = await Payment.findOneAndUpdate(
      { _id: candidate._id, ...staleFilter(now) },
      { $set: { "metadata.last_status_check": now, "metadata.swept_at": now } },
      { new: true },
    )
    if (!payment) continue
    summary.checked += 1
    try {
      if (payment.payment_type === "UPI_QR") {
        const verdict = await reconcilePayuPayment(payment, io)
        if (verdict?.isPaid) summary.paid += 1
      } else {
        const verified = await verifyAndRecordWalletTopup(payment)
        if (verified?.status === "SUCCESS") {
          await finalizeWalletTopup(payment._id, { io })
          summary.paid += 1
        }
      }
    } catch (error) {
      summary.errors += 1
      console.error("[PAYU_SWEEP] Could not verify stale payment", {
        orderId: payment.orderId,
        type: payment.payment_type,
        message: error.message,
      })
      if (error.code === "PAYU_RATE_LIMITED" || error.status === 429 || error.response?.status === 429) {
        // Leave the claimed payment unresolved and stop this batch. The
        // merchant gate prevents any other worker from retrying too early.
        summary.rateLimited = true
        break
      }
    }
  }
  if (summary.checked) console.log("[PAYU_SWEEP] Stale PayU payments re-verified", summary)
  return summary
}

let timer = null
let running = false
function start(io = null) {
  if (timer || !isEnabled()) return
  const run = async () => {
    if (running) return
    running = true
    try {
      await sweepStalePayuPayments({ io })
    } catch (error) {
      console.error("[PAYU_SWEEP] Run failed:", error.message)
    } finally {
      running = false
    }
  }
  timer = setInterval(run, RUN_INTERVAL_MS)
  timer.unref?.()
}

module.exports = {
  start,
  sweepStalePayuPayments,
  staleFilter,
  STALE_AFTER_MS,
  RECHECK_EVERY_MS,
  MAX_AGE_MS,
  OLD_PENDING_RECHECK_EVERY_MS,
  BATCH_SIZE,
}
