const crypto = require("crypto")
const Payment = require("../models/Payment")
const payu = require("./payuService")

const VERIFY_LOCK_MS = 60 * 1000
const PENDING_CACHE_MS = 10 * 60 * 1000
const MIN_RETRY_MS = 60 * 1000
const MAX_RETRY_MS = 30 * 60 * 1000
const WEBHOOK_DEDUPE_MS = 60 * 1000

const compactDetails = (details = {}) => ({
  status: details.status || "not found",
  unmappedstatus: details.unmappedstatus || null,
  amt: details.amt ?? null,
  transaction_amount: details.transaction_amount ?? null,
  mihpayid: details.mihpayid ?? null,
  bank_ref_num: details.bank_ref_num ?? null,
  mode: details.mode ?? null,
})

const cachedDetails = (payment) => payment?.metadata?.payu_verification?.result || null
const cacheFresh = (payment, now = Date.now()) => {
  const verifiedAt = new Date(payment?.metadata?.payu_verification?.verified_at || 0).getTime()
  return Number.isFinite(verifiedAt) && now - verifiedAt < PENDING_CACHE_MS
}

const unavailable = (payment, reason) => ({
  details: cachedDetails(payment) || { status: payment?.gateway_status || "pending" },
  deferred: true,
  reason,
})

/**
 * Distributed, per-order PayU verification gate. Mongo's conditional update
 * owns the lease, cache and retry deadline, so every API worker shares it.
 * Webhooks bypass a fresh pending cache, but never bypass an active lease or
 * PayU's Retry-After window.
 */
async function verifyPayuTransaction(payment, { force = false, callbackStatus = null, now = new Date() } = {}) {
  if (!payment?._id || !payment.orderId) throw new Error("PayU payment row is required")
  const cached = cachedDetails(payment)
  const lastWebhookAt = new Date(payment?.metadata?.payu_verification?.last_webhook_at || 0).getTime()
  const lastWebhookStatus = payment?.metadata?.payu_verification?.last_webhook_status
  if (force && cached && String(lastWebhookStatus || "").toLowerCase() === String(callbackStatus || "").toLowerCase() &&
      Number.isFinite(lastWebhookAt) && now.getTime() - lastWebhookAt < WEBHOOK_DEDUPE_MS) {
    return { details: cached, deferred: false, cached: true, deduplicated: true }
  }
  if (force && cached && payu.mapPayuStatus(cached.status) === "SUCCESS") {
    return { details: cached, deferred: false, cached: true, deduplicated: true }
  }
  if (!force && cached && cacheFresh(payment, now.getTime())) {
    return { details: cached, deferred: false, cached: true }
  }

  const token = crypto.randomUUID()
  const lockExpiresAt = new Date(now.getTime() + VERIFY_LOCK_MS)
  const conditions = [
    {
      $or: [
        { "metadata.payu_verification.lock_until": { $exists: false } },
        { "metadata.payu_verification.lock_until": null },
        { "metadata.payu_verification.lock_until": { $lte: now } },
      ],
    },
    {
      $or: [
        { "metadata.payu_verification.retry_after_until": { $exists: false } },
        { "metadata.payu_verification.retry_after_until": null },
        { "metadata.payu_verification.retry_after_until": { $lte: now } },
      ],
    },
  ]
  if (!force) {
    conditions.push({
      $or: [
        { "metadata.payu_verification.next_allowed_at": { $exists: false } },
        { "metadata.payu_verification.next_allowed_at": null },
        { "metadata.payu_verification.next_allowed_at": { $lte: now } },
      ],
    })
  }

  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, order_status: { $in: ["PENDING", "SUCCESS"] }, $and: conditions },
    {
      $set: {
        "metadata.payu_verification.lock_token": token,
        "metadata.payu_verification.lock_until": lockExpiresAt,
        "metadata.payu_verification.started_at": now,
      },
      $inc: { "metadata.payu_verification.attempts": 1 },
    },
    { new: true },
  )
  if (!claimed) {
    const current = await Payment.findById(payment._id)
    if (!force && current && cacheFresh(current, now.getTime()) && cachedDetails(current)) {
      return { details: cachedDetails(current), deferred: false, cached: true }
    }
    return unavailable(current || payment, "verification_in_progress_or_throttled")
  }

  try {
    const details = compactDetails(await payu.verifyPayment(payment.orderId))
    const verifiedAt = new Date()
    const status = payu.mapPayuStatus(details.status)
    const nextAllowedAt = status === "PENDING" ? new Date(verifiedAt.getTime() + PENDING_CACHE_MS) : null
    await Payment.updateOne(
      { _id: payment._id, "metadata.payu_verification.lock_token": token },
      {
        $set: {
          "metadata.payu_verification.result": details,
          "metadata.payu_verification.verified_at": verifiedAt,
          "metadata.payu_verification.next_allowed_at": nextAllowedAt,
          "metadata.payu_verification.retry_after_until": null,
        ...(callbackStatus != null ? {
          "metadata.payu_verification.last_webhook_status": String(callbackStatus),
          "metadata.payu_verification.last_webhook_at": verifiedAt,
        } : {}),
          "metadata.payu_verification.failure_count": 0,
          "metadata.payu_verification.last_error": null,
          "metadata.payu_verification.lock_until": null,
        },
        $unset: { "metadata.payu_verification.lock_token": 1 },
      },
    )
    return { details, deferred: false, cached: false }
  } catch (error) {
    const failedAt = new Date()
    const attempts = Number(claimed.metadata?.payu_verification?.failure_count || 0) + 1
    const exponentialMs = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * (2 ** Math.min(attempts - 1, 5)))
    const jitteredMs = Math.floor(exponentialMs * (0.8 + Math.random() * 0.4))
    // Retry-After is a lower bound supplied by PayU and must never be capped
    // by our local retry window.
    const retryMs = Math.max(Number(error.retryAfterMs) || 0, jitteredMs)
    error.retryAfterMs = retryMs
    await Payment.updateOne(
      { _id: payment._id, "metadata.payu_verification.lock_token": token },
      {
        $set: {
          "metadata.payu_verification.failure_count": attempts,
          "metadata.payu_verification.last_error": error.code || (error.response?.status ? `HTTP_${error.response.status}` : "PAYU_VERIFY_ERROR"),
          "metadata.payu_verification.last_failed_at": failedAt,
          "metadata.payu_verification.next_allowed_at": new Date(failedAt.getTime() + retryMs),
          "metadata.payu_verification.retry_after_until": new Date(failedAt.getTime() + retryMs),
          "metadata.payu_verification.lock_until": null,
        },
        $unset: { "metadata.payu_verification.lock_token": 1 },
      },
    )
    throw error
  }
}

module.exports = {
  verifyPayuTransaction,
  compactDetails,
  cacheFresh,
  PENDING_CACHE_MS,
  VERIFY_LOCK_MS,
}
