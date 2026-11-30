/**
 * PayU QR audit fixes (controller/payuQRController.js):
 *  - money PayU confirmed but did not apply is reported as "under
 *    verification" (409 from generate-qr, flag on the status poll);
 *  - a half-processed SUCCESS is finished through the normal verifier;
 *  - the webhook no longer broadcasts payment:success to every socket;
 *  - admins can list payments flagged for review.
 *
 * PayU (axios), Mongo models and side-effect modules are stubbed — no
 * network, no database, no real transaction.
 */
const assert = require("assert")
const path = require("path")
const axios = require("axios")

process.env.PAYU_KEY = "testkey"
process.env.PAYU_SALT = "testsalt"
process.env.PAYU_ENV = "test"

const stubModule = (relative, exports) => {
  const filename = require.resolve(path.join(__dirname, "..", relative))
  require.cache[filename] = { id: filename, filename, loaded: true, exports }
}
stubModule("helper/pushNotification.js", { Notification: {}, sendBookingNotification: async () => {} })
stubModule("helper/walletSettlement.js", { settleBookingWallet: async () => null })
stubModule("helper/paymentSession.js", {
  acquirePaymentOrderLock: async () => "test-lock",
  releasePaymentOrderLock: async () => {},
  cancelPendingPaymentSessions: async () => 0,
  terminatePaymentSession: async () => {},
})

let posts = []
let postHandler = () => Promise.reject(new Error("unstubbed PayU call"))
axios.post = async (url, body) => {
  const fields = Object.fromEntries(new URLSearchParams(body))
  posts.push({ url, fields })
  return postHandler(url, fields)
}

const Booking = require("../models/Booking")
const Payment = require("../models/Payment")
const payu = require("../services/payuService")
const verificationService = require("../services/payuVerificationService")
// Keep this controller test independent of the distributed Mongo lease. The
// mocked PayU detail row below remains its authoritative verification input.
payu.verifyPayment = async (txnid) => {
  const response = await axios.post("mock-payu-verify", new URLSearchParams({ var1: txnid }).toString())
  return response.data.transaction_details[txnid]
}
verificationService.verifyPayuTransaction = async (payment) => ({
  details: await payu.verifyPayment(payment.orderId),
  deferred: false,
})
const {
  generateUPIQRCode,
  checkPaymentStatus,
  payuWebhook,
  getFlaggedPayments,
  reviewFlagsOf,
  REVIEW_FLAGS,
} = require("../controller/payuQRController")

const BOOKING = "64b7f0c2a1b2c3d4e5f60002"
const query = (value) => {
  const q = {
    populate: () => q,
    select: () => q,
    sort: () => q,
    skip: () => q,
    limit: () => q,
    lean: () => q,
    then: (resolve, reject) => Promise.resolve(typeof value === "function" ? value() : value).then(resolve, reject),
  }
  return q
}
const res = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this },
  set(name, value) { (this.headers ||= {})[name] = value; return this },
  json(body) { this.body = body; return this },
})
const verifyResponse = (txnid, row) => ({ data: { status: 1, transaction_details: { [txnid]: row } } })

// ── Shared stubs ────────────────────────────────────────────────────────────
let amountDue = 499
let bookingAdvances = 0
const booking = () => ({
  _id: BOOKING,
  status: "payment_selected",
  payment_method: "ONLINE",
  amountDue,
  dealer_id: { _id: "d1" },
  user_id: { _id: "u1", first_name: "Ravi" },
})
Booking.findById = () => query(booking)
Booking.updateOne = async () => ({})
Booking.findByIdAndUpdate = async () => ({})
// Lock acquisition and the "advance booking" claim both use findOneAndUpdate.
Booking.findOneAndUpdate = (filter) =>
  query(() => {
    if (filter?.$or?.some((clause) => "paymentOrderLockUntil" in clause)) return { _id: BOOKING }
    bookingAdvances += 1
    return null // "already finalized": stops before invoice/wallet/notification
  })

let rows = {}
Payment.findOne = (filter) =>
  query(() => {
    if (filter.orderId) return rows[filter.orderId] || null
    return Object.values(rows).find((row) => row.order_status === filter.order_status) || null
  })
Payment.findById = (id) => query(() => Object.values(rows).find((row) => row._id === id) || null)
Payment.findOneAndUpdate = async (_filter, update) => {
  const current = Object.values(rows).find((payment) => payment._id === _filter?._id)
  if (!current) return null
  const token = update?.$set?.["metadata.payu_verification.lock_token"]
  if (token) {
    current.metadata.payu_verification ||= {}
    current.metadata.payu_verification.lock_token = token
    current.metadata.payu_verification.lock_until = update.$set["metadata.payu_verification.lock_until"]
    return current
  }
  if (_filter?.order_status?.$ne === "SUCCESS" && current.order_status !== "SUCCESS") {
    for (const [key, value] of Object.entries(update?.$set || {})) {
      const parts = key.split(".")
      let target = current
      for (const part of parts.slice(0, -1)) target = target[part] ||= {}
      target[parts[parts.length - 1]] = value
    }
    return current
  }
  return null
}
Payment.updateOne = async (filter, update) => {
  const current = Object.values(rows).find((payment) => payment._id === filter?._id)
  if (!current) return {}
  for (const [key, value] of Object.entries(update?.$set || {})) {
    const parts = key.split(".")
    let target = current
    for (const part of parts.slice(0, -1)) target = target[part] ||= {}
    target[parts[parts.length - 1]] = value
  }
  for (const key of Object.keys(update?.$unset || {})) {
    const parts = key.split(".")
    let target = current
    for (const part of parts.slice(0, -1)) target = target?.[part]
    if (target) delete target[parts[parts.length - 1]]
  }
  return {}
}

const row = (overrides = {}) => ({
  _id: "p1",
  orderId: "T1",
  booking_id: BOOKING,
  orderAmount: 499,
  payment_attempt: 1,
  order_status: "PENDING",
  expires_at: new Date(Date.now() + 60000),
  metadata: { gateway: "PAYU", expiry_time: new Date(Date.now() + 60000).toISOString(), qr_code: "data:image/png;base64,x" },
  ...overrides,
})
const generateReq = () => ({ body: { booking_id: BOOKING }, app: { get: () => null }, ip: "127.0.0.1", get: () => "UA" })

const run = async () => {
  // ── generate-qr: flagged SUCCESS → 409, no PayU call ──────────────────────
  {
    rows = { T1: row({ order_status: "SUCCESS", metadata: { gateway: "PAYU", amount_mismatch: true } }) }
    posts = []
    const r = res()
    await generateUPIQRCode(generateReq(), r)
    assert.strictEqual(r.statusCode, 409)
    assert.strictEqual(r.body.code, "PAYMENT_UNDER_VERIFICATION")
    assert.strictEqual(r.body.data.under_verification, true)
    assert.strictEqual(r.body.data.qr_code, null, "no QR is handed out")
    assert.strictEqual(posts.length, 0, "flagged money is not re-verified")
  }
  // ── generate-qr: unflagged SUCCESS is finished through the verifier ───────
  {
    rows = { T1: row({ order_status: "SUCCESS", metadata: { gateway: "PAYU" } }) }
    postHandler = async () => verifyResponse("T1", { status: "success", amt: "499.00", transaction_amount: "499.00", mihpayid: "1" })
    bookingAdvances = 0
    const r = res()
    await generateUPIQRCode(generateReq(), r)
    assert.strictEqual(r.statusCode, 200)
    assert.strictEqual(r.body.data.is_paid, true)
    assert.strictEqual(bookingAdvances, 1, "booking advance re-attempted (idempotent claim)")
  }
  // ── generate-qr preserves an upstream PayU HTTP 429 ───────────────────────
  {
    rows = {}
    const originalCreate = Payment.create
    const originalCreateQr = payu.createDynamicQr
    const originalCancelQr = payu.cancelQr
    Payment.create = async (values) => ({ ...values, _id: "generated-payu-qr", save: async () => {} })
    payu.createDynamicQr = async () => {
      const error = new Error("PayU could not create the UPI QR: Too many requests")
      error.code = "PAYU_RATE_LIMITED"
      error.status = 429
      error.retryAfterMs = 75000
      throw error
    }
    payu.cancelQr = async () => {}
    const limited = res()
    await generateUPIQRCode(generateReq(), limited)
    assert.strictEqual(limited.statusCode, 429, "upstream rate limit is not hidden as a generic server error")
    assert.strictEqual(limited.body.code, "PAYU_RATE_LIMITED")
    assert.strictEqual(limited.headers["Retry-After"], "75")
    Payment.create = originalCreate
    payu.createDynamicQr = originalCreateQr
    payu.cancelQr = originalCancelQr
  }
  // ── generate-qr: unflagged SUCCESS but PayU unreachable → still 409 ───────
  {
    rows = { T1: row({ order_status: "SUCCESS", metadata: { gateway: "PAYU" } }) }
    postHandler = async () => { throw new Error("ETIMEDOUT") }
    const r = res()
    await generateUPIQRCode(generateReq(), r)
    assert.strictEqual(r.statusCode, 409, "never a fresh QR over received money")
    assert.strictEqual(r.body.code, "PAYMENT_UNDER_VERIFICATION")
  }
  // ── generate-qr reuses a live attempt without contacting PayU ────────────
  {
    rows = { T1: row() }
    amountDue = 499
    const before = posts.length
    const r = res()
    await generateUPIQRCode(generateReq(), r)
    assert.strictEqual(r.statusCode, 200)
    assert.strictEqual(r.body.data.reused, true)
    const repeated = res()
    await generateUPIQRCode(generateReq(), repeated)
    assert.strictEqual(repeated.statusCode, 200)
    assert.strictEqual(repeated.body.data.reused, true)
    assert.strictEqual(posts.length, before, "reopening or repeating the create request reuses the DBQR without contacting PayU")
  }

  // ── status poll exposes under_verification ────────────────────────────────
  {
    rows = { T1: row({ metadata: { gateway: "PAYU", amount_mismatch: true } }) }
    amountDue = 599
    const r = res()
    await checkPaymentStatus({ params: { order_id: "T1" }, app: { get: () => null } }, r)
    assert.strictEqual(r.body.data.order_status, "PAID")
    assert.strictEqual(r.body.data.is_paid, false)
    assert.strictEqual(r.body.data.under_verification, true)
    amountDue = 499

    rows = { T1: row({ order_status: "SUCCESS" }) }
    const unverifiedSuccess = res()
    await checkPaymentStatus({ params: { order_id: "T1" }, app: { get: () => null } }, unverifiedSuccess)
    assert.strictEqual(unverifiedSuccess.body.data.order_status, "ACTIVE", "a SUCCESS row without PayU verification proof is never reported as paid")
    assert.strictEqual(unverifiedSuccess.body.data.is_paid, false)
    assert.strictEqual(unverifiedSuccess.body.data.under_verification, true)

    rows = { T1: row() }
    postHandler = async () => verifyResponse("T1", { status: "pending" })
    const pending = res()
    await checkPaymentStatus({ params: { order_id: "T1" }, app: { get: () => null } }, pending)
    assert.strictEqual(pending.body.data.order_status, "ACTIVE")
    assert.strictEqual(pending.body.data.under_verification, false)
    const verifiesAfterFirstPoll = posts.length
    const repeated = res()
    await checkPaymentStatus({ params: { order_id: "T1" }, app: { get: () => null } }, repeated)
    assert.strictEqual(repeated.body.data.order_status, "ACTIVE")
    assert.strictEqual(posts.length, verifiesAfterFirstPoll, "status reads never call PayU verify_payment")
  }

  // ── webhook: no global broadcast ──────────────────────────────────────────
  {
    rows = { T1: row() }
    postHandler = async () => verifyResponse("T1", { status: "success", amt: "499.00", transaction_amount: "499.00", mihpayid: "1" })
    let globalEmits = 0
    const io = { emit: () => { globalEmits += 1 }, to: () => ({ emit: () => {} }) }
    const body = { key: "testkey", txnid: "T1", status: "success", amount: "499.00", productinfo: "Bike Service Booking", firstname: "Ravi", email: "r@x.in", udf1: BOOKING, udf2: "d1" }
    body.hash = payu.expectedResponseHash(payu.getPayuConfig(), body)
    const r = res()
    await payuWebhook({ body, app: { get: () => io } }, r)
    assert.strictEqual(r.statusCode, 200)
    assert.strictEqual(globalEmits, 0, "payment:success is not broadcast to every socket")
  }

  // ── admin: flagged payments ───────────────────────────────────────────────
  {
    assert.deepStrictEqual(REVIEW_FLAGS, ["amount_mismatch", "duplicate_paid_attempt", "orphaned_after_method_switch"])
    assert.deepStrictEqual(reviewFlagsOf({ metadata: { amount_mismatch: true, duplicate_paid_attempt: false } }), ["amount_mismatch"])

    let lastFilter = null
    Payment.find = (filter) => { lastFilter = filter; return query([{ _id: "p9", orderId: "T9", orderAmount: 499, order_status: "SUCCESS", metadata: { gateway: "PAYU", orphaned_after_method_switch: true } }]) }
    Payment.countDocuments = async () => 1

    const all = res()
    await getFlaggedPayments({ query: {} }, all)
    assert.strictEqual(all.statusCode, 200)
    assert.strictEqual(lastFilter["metadata.gateway"], "PAYU")
    assert.deepStrictEqual(lastFilter.$or.map((clause) => Object.keys(clause)[0]).sort(), REVIEW_FLAGS.map((f) => `metadata.${f}`).sort())
    assert.deepStrictEqual(all.body.data.payments[0].review_flags, ["orphaned_after_method_switch"])

    const one = res()
    await getFlaggedPayments({ query: { flag: "amount_mismatch" } }, one)
    assert.deepStrictEqual(lastFilter.$or, [{ "metadata.amount_mismatch": true }])

    const bad = res()
    await getFlaggedPayments({ query: { flag: "nope" } }, bad)
    assert.strictEqual(bad.statusCode, 400)
  }

  console.log("payuQrAuditFixes.test.js: all assertions passed")
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
