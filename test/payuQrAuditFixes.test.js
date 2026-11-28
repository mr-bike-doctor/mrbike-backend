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
Payment.findOneAndUpdate = async () => null // row already SUCCESS / claim lost
Payment.updateOne = async () => ({})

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
  // ── generate-qr: unflagged SUCCESS but PayU unreachable → still 409 ───────
  {
    rows = { T1: row({ order_status: "SUCCESS", metadata: { gateway: "PAYU" } }) }
    postHandler = async () => { throw new Error("ETIMEDOUT") }
    const r = res()
    await generateUPIQRCode(generateReq(), r)
    assert.strictEqual(r.statusCode, 409, "never a fresh QR over received money")
    assert.strictEqual(r.body.code, "PAYMENT_UNDER_VERIFICATION")
  }
  // ── generate-qr: live PENDING QR that PayU says paid with wrong amount ────
  {
    rows = { T1: row() }
    amountDue = 599
    postHandler = async () => verifyResponse("T1", { status: "success", amt: "499.00", transaction_amount: "499.00" })
    const r = res()
    await generateUPIQRCode(generateReq(), r)
    assert.strictEqual(r.statusCode, 409)
    assert.strictEqual(r.body.code, "PAYMENT_UNDER_VERIFICATION")
    amountDue = 499
  }

  // ── status poll exposes under_verification ────────────────────────────────
  {
    rows = { T1: row() }
    amountDue = 599
    postHandler = async () => verifyResponse("T1", { status: "success", amt: "499.00", transaction_amount: "499.00" })
    const r = res()
    await checkPaymentStatus({ params: { order_id: "T1" }, app: { get: () => null } }, r)
    assert.strictEqual(r.body.data.order_status, "PAID")
    assert.strictEqual(r.body.data.is_paid, false)
    assert.strictEqual(r.body.data.under_verification, true)
    amountDue = 499

    rows = { T1: row() }
    postHandler = async () => verifyResponse("T1", { status: "pending" })
    const pending = res()
    await checkPaymentStatus({ params: { order_id: "T1" }, app: { get: () => null } }, pending)
    assert.strictEqual(pending.body.data.order_status, "ACTIVE")
    assert.strictEqual(pending.body.data.under_verification, false)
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
