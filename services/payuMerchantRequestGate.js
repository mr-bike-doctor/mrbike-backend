const PayuMerchantRequestGate = require("../models/PayuMerchantRequestGate")

const GATE_ID = "PAYU_MERCHANT"
const DEFAULT_MIN_INTERVAL_MS = 1000
const DEFAULT_MAX_QUEUE_WAIT_MS = 30 * 1000
const BASE_RATE_LIMIT_BACKOFF_MS = 60 * 1000
const MAX_RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000

const envNumber = (name, fallback) => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

const rateLimitedError = (retryAfterMs, message = "PayU merchant request cooldown is active") => {
  const error = new Error(message)
  error.code = "PAYU_RATE_LIMITED"
  error.status = 429
  error.retryAfterMs = Math.max(1, Math.ceil(Number(retryAfterMs) || 0))
  return error
}

function createPayuMerchantRequestGate({
  Model = PayuMerchantRequestGate,
  now = Date.now,
  wait = sleep,
  random = Math.random,
  minIntervalMs = () => envNumber("PAYU_MIN_REQUEST_INTERVAL_MS", DEFAULT_MIN_INTERVAL_MS),
  maxQueueWaitMs = () => envNumber("PAYU_MAX_QUEUE_WAIT_MS", DEFAULT_MAX_QUEUE_WAIT_MS),
} = {}) {
  const ensureRecord = async () => {
    try {
      await Model.updateOne(
        { _id: GATE_ID },
        { $setOnInsert: { nextRequestAt: null, cooldownUntil: null, consecutiveRateLimits: 0 } },
        { upsert: true },
      )
    } catch (error) {
      // Another API worker may create the singleton at the same time.
      if (error?.code !== 11000) throw error
    }
  }

  const readRecord = async () => {
    const query = Model.findById(GATE_ID)
    return typeof query?.lean === "function" ? query.lean() : query
  }

  const acquireSlot = async () => {
    const startedAt = now()
    const maxWait = Math.max(0, Number(typeof maxQueueWaitMs === "function" ? maxQueueWaitMs() : maxQueueWaitMs) || 0)
    // Keep a hard one-second floor even if an environment override is set
    // too low; all backend workers share this Mongo-backed merchant gate.
    const interval = Math.max(DEFAULT_MIN_INTERVAL_MS, Number(typeof minIntervalMs === "function" ? minIntervalMs() : minIntervalMs) || 0)

    await ensureRecord()
    while (true) {
      const current = now()
      const currentDate = new Date(current)
      const claimed = await Model.findOneAndUpdate(
        {
          _id: GATE_ID,
          $and: [
            { $or: [{ nextRequestAt: { $exists: false } }, { nextRequestAt: null }, { nextRequestAt: { $lte: currentDate } }] },
            { $or: [{ cooldownUntil: { $exists: false } }, { cooldownUntil: null }, { cooldownUntil: { $lte: currentDate } }] },
          ],
        },
        { $set: { nextRequestAt: new Date(current + interval) } },
        { new: true },
      )
      if (claimed) return

      const state = await readRecord()
      const cooldownUntil = new Date(state?.cooldownUntil || 0).getTime()
      if (Number.isFinite(cooldownUntil) && cooldownUntil > current) {
        throw rateLimitedError(cooldownUntil - current)
      }

      const nextRequestAt = new Date(state?.nextRequestAt || 0).getTime()
      if (!Number.isFinite(nextRequestAt) || nextRequestAt <= current) continue
      const queueWait = nextRequestAt - current
      if (current - startedAt + queueWait > maxWait) {
        throw rateLimitedError(queueWait, "PayU merchant request queue is busy")
      }
      await wait(queueWait)
    }
  }

  const noteRateLimit = async (retryAfterMs = 0) => {
    await ensureRecord()
    const incremented = await Model.findOneAndUpdate(
      { _id: GATE_ID },
      { $inc: { consecutiveRateLimits: 1 } },
      { new: true },
    )
    const count = Math.max(1, Number(incremented?.consecutiveRateLimits) || 1)
    const exponential = Math.min(MAX_RATE_LIMIT_BACKOFF_MS, BASE_RATE_LIMIT_BACKOFF_MS * (2 ** Math.min(count - 1, 8)))
    const jittered = Math.floor(exponential * (0.8 + random() * 0.4))
    const delay = Math.max(Number(retryAfterMs) || 0, jittered)
    const until = new Date(now() + delay)
    const updated = await Model.findOneAndUpdate(
      { _id: GATE_ID },
      {
        $max: { cooldownUntil: until },
        $set: { lastRateLimitedAt: new Date(now()) },
      },
      { new: true },
    )
    const cooldownUntil = new Date(updated?.cooldownUntil || until).getTime()
    return Math.max(delay, cooldownUntil - now())
  }

  const noteSuccess = async () => {
    const currentDate = new Date(now())
    await Model.updateOne(
      { _id: GATE_ID, $or: [{ cooldownUntil: null }, { cooldownUntil: { $lte: currentDate } }] },
      { $set: { consecutiveRateLimits: 0 } },
    )
  }

  // Read-only: milliseconds left on the shared merchant cooldown (0 if none).
  const cooldownRemainingMs = async () => {
    const state = await readRecord()
    const until = new Date(state?.cooldownUntil || 0).getTime()
    return Number.isFinite(until) ? Math.max(0, until - now()) : 0
  }

  return { acquireSlot, noteRateLimit, noteSuccess, cooldownRemainingMs }
}

const sharedGate = createPayuMerchantRequestGate()

module.exports = {
  acquirePayuRequestSlot: sharedGate.acquireSlot,
  notePayuRateLimit: sharedGate.noteRateLimit,
  notePayuRequestSuccess: sharedGate.noteSuccess,
  payuCooldownRemainingMs: sharedGate.cooldownRemainingMs,
  createPayuMerchantRequestGate,
  rateLimitedError,
  GATE_ID,
  DEFAULT_MIN_INTERVAL_MS,
  DEFAULT_MAX_QUEUE_WAIT_MS,
  BASE_RATE_LIMIT_BACKOFF_MS,
  MAX_RATE_LIMIT_BACKOFF_MS,
}
