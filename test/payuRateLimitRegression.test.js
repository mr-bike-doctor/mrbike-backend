/**
 * PayU rate-limit and recovery regressions. Mongo and PayU HTTP are mocked;
 * no production data or gateway is contacted.
 */
const assert = require("assert")
const axios = require("axios")
const Payment = require("../models/Payment")
const Booking = require("../models/Booking")

process.env.PAYU_KEY = "testkey"
process.env.PAYU_SALT = "testsalt"
process.env.PAYU_ENV = "test"

const payuGate = require("../services/payuMerchantRequestGate")
const payu = require("../services/payuService")
const { createPayuMerchantRequestGate } = payuGate
const { verifyPayuTransaction } = require("../services/payuVerificationService")
const { payuWebhook, checkPaymentStatus } = require("../controller/payuQRController")

const clone = (value) => JSON.parse(JSON.stringify(value))
const setPath = (object, path, value) => {
  const parts = path.split(".")
  const leaf = parts.pop()
  let target = object
  for (const part of parts) target = target[part] = target[part] || {}
  target[leaf] = value
}
const unsetPath = (object, path) => {
  const parts = path.split(".")
  const leaf = parts.pop()
  let target = object
  for (const part of parts) target = target?.[part]
  if (target) delete target[leaf]
}

function fakeGateModel() {
  let row = null
  const matchesDue = (field, condition, now) => {
    const value = row?.[field]
    if (condition.$exists === false) return value === undefined
    if (condition.$lte != null) return value != null && new Date(value).getTime() <= new Date(condition.$lte).getTime()
    return false
  }
  const matches = (filter, now) => {
    if (!row || row._id !== filter._id) return false
    if (!filter.$and) return true
    return filter.$and.every((clause) => clause.$or.some((condition) => {
      const [field, value] = Object.entries(condition)[0]
      return value === null ? row[field] == null : matchesDue(field, value, now)
    }))
  }
  const apply = (update) => {
    for (const [key, value] of Object.entries(update.$set || {})) row[key] = value
    for (const [key, value] of Object.entries(update.$inc || {})) row[key] = (row[key] || 0) + value
    for (const [key, value] of Object.entries(update.$max || {})) {
      if (row[key] == null || new Date(value).getTime() > new Date(row[key]).getTime()) row[key] = value
    }
  }
  return {
    get row() { return row && { ...row } },
    updateOne: async (filter, update, options = {}) => {
      if (!row && options.upsert) row = { _id: filter._id, ...(update.$setOnInsert || {}) }
      if (row && row._id === filter._id) apply(update)
      return { acknowledged: true }
    },
    findById: () => ({ lean: async () => row && { ...row } }),
    findOneAndUpdate: async (filter, update) => {
      if (!matches(filter, nowMs)) return null
      apply(update)
      return { ...row }
    },
  }
}

let nowMs

const response = () => ({
  statusCode: null,
  body: null,
  headers: {},
  set(name, value) { this.headers[name] = value; return this },
  status(code) { this.statusCode = code; return this },
  json(body) { this.body = body; return this },
})

async function run() {
  // Retry-After seconds and HTTP date formats are both parsed.
  {
    const now = Date.now()
    assert.strictEqual(payu.retryAfterMs({ "Retry-After": "120" }, now), 120000)
    assert.ok(Math.abs(payu.retryAfterMs({ "rEtRy-AfTeR": new Date(now + 90000).toUTCString() }, now) - 90000) < 1000)
  }

  // Shared Mongo gate serializes callers and retains the merchant cooldown.
  {
    nowMs = 100000
    const Model = fakeGateModel()
    const gateOptions = {
      Model,
      now: () => nowMs,
      wait: async (milliseconds) => { nowMs += milliseconds },
      random: () => 0.5,
      minIntervalMs: () => 1000,
      maxQueueWaitMs: () => 5000,
    }
    const firstWorkerGate = createPayuMerchantRequestGate(gateOptions)
    const secondWorkerGate = createPayuMerchantRequestGate(gateOptions)
    await firstWorkerGate.acquireSlot()
    assert.strictEqual(new Date(Model.row.nextRequestAt).getTime(), nowMs + 1000)
    await secondWorkerGate.acquireSlot()
    assert.strictEqual(nowMs, 101000, "second worker waits for the shared request slot")
    const cooldownMs = await firstWorkerGate.noteRateLimit(120000)
    assert.ok(cooldownMs >= 120000, "cooldown respects Retry-After")
    await assert.rejects(secondWorkerGate.acquireSlot(), (error) => error.code === "PAYU_RATE_LIMITED" && error.retryAfterMs >= 120000)
    nowMs += cooldownMs + 1
    await firstWorkerGate.noteRateLimit()
    assert.ok(new Date(Model.row.cooldownUntil).getTime() > nowMs, "repeated rate limits extend exponential cooldown")
  }

  // A PayU 429 records the shared cooldown, preserves the header and is only
  // one outbound request.
  {
    const originalPost = axios.post
    const originalAcquire = payuGate.acquirePayuRequestSlot
    const originalRateLimit = payuGate.notePayuRateLimit
    const originalSuccess = payuGate.notePayuRequestSuccess
    let calls = 0
    let cooldownInput = null
    axios.post = async () => {
      calls += 1
      const error = new Error("too many requests")
      error.response = { status: 429, headers: { "Retry-After": "120" } }
      throw error
    }
    payuGate.acquirePayuRequestSlot = async () => {}
    payuGate.notePayuRateLimit = async (retryMs) => { cooldownInput = retryMs; return retryMs }
    payuGate.notePayuRequestSuccess = async () => {}
    try {
      await assert.rejects(payu.verifyPayment("WTOP-RATE-LIMIT"), (error) =>
        error.code === "PAYU_RATE_LIMITED" && error.status === 429 && error.retryAfterMs >= 120000)
      assert.strictEqual(calls, 1)
      assert.strictEqual(cooldownInput, 120000)
    } finally {
      axios.post = originalPost
      payuGate.acquirePayuRequestSlot = originalAcquire
      payuGate.notePayuRateLimit = originalRateLimit
      payuGate.notePayuRequestSuccess = originalSuccess
    }
  }

  // Concurrent workers share the per-payment atomic claim; a 429 leaves the
  // pending row unresolved and a later retry can recover it.
  {
    const originalFindOneAndUpdate = Payment.findOneAndUpdate
    const originalFindById = Payment.findById
    const originalUpdateOne = Payment.updateOne
    const originalVerifyPayment = payu.verifyPayment
    let row = { _id: "pay-lease", orderId: "BDQ-LEASE", order_status: "PENDING", metadata: {} }
    let claims = 0
    let remoteCalls = 0
    let resolveRemote
    let remoteStartedResolve
    const remoteStarted = new Promise((resolve) => { remoteStartedResolve = resolve })
    Payment.findOneAndUpdate = async (_filter, update) => {
      claims += 1
      if (claims > 1) return null
      const token = update.$set["metadata.payu_verification.lock_token"]
      row = { ...row, metadata: { ...row.metadata, payu_verification: { lock_token: token, failure_count: 0 } } }
      return clone(row)
    }
    Payment.findById = async () => clone(row)
    Payment.updateOne = async (filter, update) => {
      for (const [path, value] of Object.entries(update.$set || {})) setPath(row, path, value)
      for (const path of Object.keys(update.$unset || {})) unsetPath(row, path)
      return { modifiedCount: 1 }
    }
    payu.verifyPayment = async () => {
      remoteCalls += 1
      remoteStartedResolve()
      return new Promise((resolve) => { resolveRemote = resolve })
    }
    try {
      const first = verifyPayuTransaction(clone(row), { force: true })
      await remoteStarted
      const second = await verifyPayuTransaction(clone(row), { force: true })
      assert.strictEqual(second.deferred, true)
      resolveRemote({ status: "pending" })
      await first
      assert.strictEqual(remoteCalls, 1, "only the worker holding the payment lease calls PayU")
    } finally {
      Payment.findOneAndUpdate = originalFindOneAndUpdate
      Payment.findById = originalFindById
      Payment.updateOne = originalUpdateOne
      payu.verifyPayment = originalVerifyPayment
    }
  }

  // Missed-webhook fallback: PayU 429 never writes FAILED, then the row can
  // be verified successfully after its retry window.
  {
    const originalFindOneAndUpdate = Payment.findOneAndUpdate
    const originalFindById = Payment.findById
    const originalUpdateOne = Payment.updateOne
    const originalVerifyPayment = payu.verifyPayment
    let row = { _id: "pay-recovery", orderId: "BDQ-RECOVER", order_status: "PENDING", metadata: {} }
    Payment.findOneAndUpdate = async (_filter, update) => {
      const token = update.$set["metadata.payu_verification.lock_token"]
      return { ...clone(row), metadata: { ...row.metadata, payu_verification: { ...(row.metadata.payu_verification || {}), lock_token: token, failure_count: 0 } } }
    }
    Payment.findById = async () => clone(row)
    Payment.updateOne = async (_filter, update) => {
      for (const [path, value] of Object.entries(update.$set || {})) setPath(row, path, value)
      for (const path of Object.keys(update.$unset || {})) unsetPath(row, path)
      return { modifiedCount: 1 }
    }
    let calls = 0
    payu.verifyPayment = async () => {
      calls += 1
      if (calls === 1) {
        const error = new Error("rate limited")
        error.code = "PAYU_RATE_LIMITED"
        error.status = 429
        error.retryAfterMs = 90000
        throw error
      }
      return { status: "success", amt: "100.00", transaction_amount: "100.00" }
    }
    try {
      await assert.rejects(verifyPayuTransaction(row, { force: true }), (error) => error.retryAfterMs >= 90000)
      assert.strictEqual(row.order_status, "PENDING", "HTTP 429 cannot fail the payment")
      assert.ok(new Date(row.metadata.payu_verification.retry_after_until).getTime() > Date.now())
      const recovered = await verifyPayuTransaction(row, { force: true, now: new Date(Date.now() + 100000) })
      assert.strictEqual(recovered.details.status, "success")
      assert.strictEqual(row.order_status, "PENDING", "the reconciliation caller still owns settlement")
      assert.strictEqual(calls, 2)
    } finally {
      Payment.findOneAndUpdate = originalFindOneAndUpdate
      Payment.findById = originalFindById
      Payment.updateOne = originalUpdateOne
      payu.verifyPayment = originalVerifyPayment
    }
  }

  // Duplicate signed webhook and frequent provider status reads: the webhook
  // verifies once; six local reads issue zero additional PayU API requests.
  {
    const originalFindOne = Payment.findOne
    const originalFindOneAndUpdate = Payment.findOneAndUpdate
    const originalFindById = Payment.findById
    const originalUpdateOne = Payment.updateOne
    const originalBookingFindById = Booking.findById
    const originalBookingFindOneAndUpdate = Booking.findOneAndUpdate
    const originalVerifyPayment = payu.verifyPayment
    const originalVerifyHash = payu.verifyResponseHash
    let row = {
      _id: "pay-webhook",
      orderId: "BDQ-WEBHOOK",
      booking_id: "booking-1",
      orderAmount: 500,
      order_status: "PENDING",
      payment_type: "UPI_QR",
      metadata: { gateway: "PAYU" },
      expires_at: new Date(Date.now() + 60000),
    }
    let verifyCalls = 0
    const applyUpdate = (update) => {
      for (const [path, value] of Object.entries(update.$set || {})) setPath(row, path, value)
      for (const [path, value] of Object.entries(update.$inc || {})) {
        const previous = path.split(".").reduce((target, part) => target?.[part], row) || 0
        setPath(row, path, previous + value)
      }
      for (const path of Object.keys(update.$unset || {})) unsetPath(row, path)
    }
    Payment.findOne = async () => clone(row)
    Payment.findById = async () => clone(row)
    Payment.findOneAndUpdate = async (_filter, update) => { applyUpdate(update); return clone(row) }
    Payment.updateOne = async (_filter, update) => { applyUpdate(update); return { modifiedCount: 1 } }
    Booking.findById = () => ({ select: async () => ({ amountDue: 500 }) })
    Booking.findOneAndUpdate = async () => null
    payu.verifyPayment = async () => {
      verifyCalls += 1
      return { status: "success", amt: "500.00", transaction_amount: "500.00", mihpayid: "PAYU-1", bank_ref_num: "UTR-1" }
    }
    payu.verifyResponseHash = () => true
    const makeRequest = () => ({
      body: { txnid: "BDQ-WEBHOOK", status: "success" },
      app: { get: () => null },
    })
    try {
      const first = response()
      await payuWebhook(makeRequest(), first)
      assert.strictEqual(first.statusCode, 200)
      const duplicate = response()
      await payuWebhook(makeRequest(), duplicate)
      assert.strictEqual(duplicate.statusCode, 200)
      assert.strictEqual(verifyCalls, 1, "duplicate webhook does not call verify_payment twice")

      for (let index = 0; index < 6; index += 1) {
        const statusResponse = response()
        await checkPaymentStatus({ params: { order_id: row.orderId } }, statusResponse)
        assert.strictEqual(statusResponse.statusCode, 200)
      }
      assert.strictEqual(verifyCalls, 1, "local status reads make no PayU requests")
      console.log("[PAYU_CONTROLLED_COUNTS] provider status polls: before=6 PayU calls, after=0 PayU calls")
    } finally {
      Payment.findOne = originalFindOne
      Payment.findOneAndUpdate = originalFindOneAndUpdate
      Payment.findById = originalFindById
      Payment.updateOne = originalUpdateOne
      Booking.findById = originalBookingFindById
      Booking.findOneAndUpdate = originalBookingFindOneAndUpdate
      payu.verifyPayment = originalVerifyPayment
      payu.verifyResponseHash = originalVerifyHash
    }
  }

  console.log("payuRateLimitRegression.test.js: all assertions passed")
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
