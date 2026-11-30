/**
 * Payment-method switching and cash confirmation can never collect money
 * that already arrived through PayU (controller/booking.js#selectPaymentMethod
 * and #confirmCashReceived).
 *
 * Fully stubbed: Mongo models, PayU (axios), invoice, wallet settlement and
 * push notifications. No database, no network, no real transaction.
 */
const assert = require("assert")
const path = require("path")
const axios = require("axios")
const payuRequestGate = require("../services/payuMerchantRequestGate")

payuRequestGate.acquirePayuRequestSlot = async () => {}
payuRequestGate.notePayuRateLimit = async (retryMs) => retryMs
payuRequestGate.notePayuRequestSuccess = async () => {}

process.env.PAYU_KEY = "testkey"
process.env.PAYU_SALT = "testsalt"
process.env.PAYU_ENV = "test"

// Side-effect modules are replaced before the controller destructures them.
const invoiceCalls = []
const stubModule = (relative, exports) => {
  const filename = require.resolve(path.join(__dirname, "..", relative))
  require.cache[filename] = { id: filename, filename, loaded: true, exports }
}
stubModule("services/invoiceService.js", {
  getOrCreateInvoice: async (bookingId, meta) => {
    invoiceCalls.push({ bookingId, meta })
    return {}
  },
  generateInvoiceNumber: async () => "INV-TEST",
  backfillBikeRegistration: async () => {},
  refreshBillServiceLines: async () => {},
  buildServiceLineItems: () => [],
  buildInvoiceResponse: () => ({}),
})
stubModule("helper/walletSettlement.js", { settleBookingWallet: async () => null })
stubModule("helper/pushNotification.js", { Notification: {}, sendBookingNotification: async () => {} })
stubModule("services/payuMerchantRequestGate.js", {
  acquirePayuRequestSlot: async () => {},
  notePayuRateLimit: async () => 0,
  notePayuRequestSuccess: async () => {},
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
const Vendor = require("../models/dealerModel")
const Customer = require("../models/customer_model")
const { selectPaymentMethod, confirmCashReceived } = require("../controller/booking")

const DEALER = "64b7f0c2a1b2c3d4e5f60001"
const BOOKING = "64b7f0c2a1b2c3d4e5f60002"

// A chainable stand-in for a mongoose Query that resolves to `value`.
const query = (value) => {
  const q = {
    populate: () => q,
    select: () => q,
    sort: () => q,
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
const req = (body, params = { bookingId: BOOKING }) => ({
  params,
  body,
  auth: { id: DEALER, role: "dealer" },
  app: { get: () => null },
})

let saves = 0
const bookingDoc = (overrides = {}) => ({
  _id: BOOKING,
  dealer_id: { toString: () => DEALER },
  user_id: "64b7f0c2a1b2c3d4e5f60003",
  status: "awaiting_payment",
  payment_status: "pending",
  billStatus: "pending",
  payment_method: null,
  totalBill: 999, // stale legacy figure — must NOT be reported
  amountDue: 499,
  async save() { saves += 1 },
  ...overrides,
})

let currentBooking = bookingDoc()
let successRow = null
let pendingRows = []
Booking.findById = () => query(() => currentBooking)
Payment.findOne = (filter) => query(() => (filter.order_status === "SUCCESS" ? successRow : null))
Payment.find = () => query(() => pendingRows)
Payment.findById = async () => pendingRows[0] || null
Payment.findOneAndUpdate = async (filter, update) => {
  const payment = pendingRows.find((row) => String(row._id) === String(filter?._id))
  if (!payment) return null
  const lockToken = update?.$set?.["metadata.payu_verification.lock_token"]
  if (!lockToken && filter?.order_status?.$ne !== "SUCCESS") return null
  for (const [key, value] of Object.entries(update?.$set || {})) {
    const parts = key.split(".")
    let target = payment
    for (const part of parts.slice(0, -1)) target = target[part] ||= {}
    target[parts[parts.length - 1]] = value
  }
  return payment
}
Payment.updateOne = async (filter, update) => {
  const payment = pendingRows.find((row) => String(row._id) === String(filter?._id))
  if (!payment) return {}
  for (const [key, value] of Object.entries(update?.$set || {})) {
    const parts = key.split(".")
    let target = payment
    for (const part of parts.slice(0, -1)) target = target[part] ||= {}
    target[parts[parts.length - 1]] = value
  }
  for (const key of Object.keys(update?.$unset || {})) {
    const parts = key.split(".")
    let target = payment
    for (const part of parts.slice(0, -1)) target = target?.[part]
    if (target) delete target[parts[parts.length - 1]]
  }
  return {}
}
Booking.findOneAndUpdate = async () => null
Vendor.findById = () => query(null)
Customer.findById = () => query(null)

const verifyResponse = (txnid, row) => ({ data: { status: 1, transaction_details: { [txnid]: row } } })
const pendingPayuRow = () => ({
  _id: "64b7f0c2a1b2c3d4e5f60004",
  orderId: "BDQPENDING",
  booking_id: BOOKING,
  order_status: "PENDING",
  metadata: { gateway: "PAYU", expiry_time: new Date(Date.now() + 60000).toISOString() },
  async save() {},
})

const reset = (overrides = {}) => {
  currentBooking = bookingDoc(overrides)
  successRow = null
  pendingRows = []
  posts = []
  saves = 0
  invoiceCalls.length = 0
}

const run = async () => {
  // ── selectPaymentMethod ───────────────────────────────────────────────────
  {
    reset({ status: "payment_selected", payment_method: "ONLINE" })
    successRow = { _id: "p-success", orderId: "BDQPAID", metadata: { gateway: "PAYU", amount_mismatch: true } }
    const r = res()
    await selectPaymentMethod(req({ payment_method: "CASH" }), r)
    assert.strictEqual(r.statusCode, 409, "a received online payment blocks the switch to cash")
    assert.strictEqual(r.body.code, "PAYMENT_ALREADY_RECEIVED")
    assert.strictEqual(saves, 0, "booking untouched")
    assert.strictEqual(posts.length, 0, "no PayU call needed to refuse")
  }
  {
    reset({ status: "payment_selected", payment_method: "ONLINE" })
    pendingRows = [pendingPayuRow()]
    postHandler = async (_url, fields) =>
      fields.command === "cancel_qr_payment"
        ? { data: { status: "failed" } }
        : verifyResponse("BDQPENDING", { status: "success", amt: "499.00" })
    const r = res()
    await selectPaymentMethod(req({ payment_method: "CASH" }), r)
    assert.strictEqual(r.statusCode, 409, "current QR already paid → 409, not 500")
    assert.strictEqual(r.body.code, "PAYMENT_ALREADY_PAID")
    assert.strictEqual(saves, 0)
  }
  {
    reset({ status: "payment_selected", payment_method: "ONLINE" })
    pendingRows = [pendingPayuRow()]
    postHandler = async () => { throw new Error("socket hang up") } // transport failure, no response
    const r = res()
    await selectPaymentMethod(req({ payment_method: "CASH" }), r)
    assert.strictEqual(r.statusCode, 409, "unresolved PayU cancellation → 409, not 500")
    assert.strictEqual(r.body.code, "PAYU_CANCELLATION_UNRESOLVED")
    assert.strictEqual(saves, 0, "method not changed while the QR may still be payable")
  }
  {
    reset()
    const r = res()
    await selectPaymentMethod(req({ payment_method: "ONLINE" }), r)
    assert.strictEqual(r.statusCode, 200)
    assert.strictEqual(r.body.data.amount, 499, "reports amountDue — what the QR will charge")
    assert.deepStrictEqual(r.body.data.next_step.body, { booking_id: BOOKING }, "no client amount suggested")
    assert.strictEqual(currentBooking.status, "payment_selected")
    assert.strictEqual(saves, 1)
  }
  {
    reset({ status: "completed" })
    const r = res()
    await selectPaymentMethod(req({ payment_method: "CASH" }), r)
    assert.strictEqual(r.statusCode, 200, "legacy unpaid `completed` booking can enter the payment flow")
    assert.strictEqual(currentBooking.status, "payment_selected")
  }
  for (const paid of [{ payment_status: "completed" }, { billStatus: "paid" }, { billGenerated: true }, { payment_verified: true }]) {
    reset({ status: "completed", ...paid })
    const r = res()
    await selectPaymentMethod(req({ payment_method: "CASH" }), r)
    assert.ok([400, 409].includes(r.statusCode), `paid completed booking stays closed (${JSON.stringify(paid)})`)
    assert.strictEqual(saves, 0)
  }

  // ── confirmCashReceived ───────────────────────────────────────────────────
  const confirmed = () => ({ ...bookingDoc({ status: "ready_for_delivery", payment_method: "CASH" }), _id: BOOKING })
  let atomicClaims = 0
  Booking.findOneAndUpdate = async () => { atomicClaims += 1; return confirmed() }
  {
    reset({ status: "payment_selected", payment_method: "CASH" })
    successRow = { _id: "p-success", orderId: "BDQPAID", metadata: { gateway: "PAYU", orphaned_after_method_switch: true } }
    atomicClaims = 0
    const r = res()
    await confirmCashReceived(req({ user_id: DEALER }), r)
    assert.strictEqual(r.statusCode, 409, "cash cannot be confirmed over a received online payment")
    assert.strictEqual(r.body.code, "PAYMENT_ALREADY_RECEIVED")
    assert.strictEqual(atomicClaims, 0, "booking not advanced")
  }
  {
    reset({ status: "payment_selected", payment_method: "CASH" })
    const r = res()
    await confirmCashReceived(req({ user_id: DEALER, collection_mode: "CARD" }), r)
    assert.strictEqual(r.statusCode, 400, "unknown collection_mode rejected")
  }
  {
    reset({ status: "payment_selected", payment_method: "CASH" })
    const r = res()
    await confirmCashReceived(req({ user_id: DEALER, collection_mode: "ONLINE_DIRECT" }), r)
    assert.strictEqual(r.statusCode, 200)
    assert.strictEqual(invoiceCalls.at(-1).meta.payment_method, "ONLINE_DIRECT", "invoice records a direct online payment")
  }
  {
    reset({ status: "payment_selected", payment_method: "CASH" })
    const r = res()
    await confirmCashReceived(req({ user_id: DEALER }), r)
    assert.strictEqual(r.statusCode, 200)
    assert.strictEqual(invoiceCalls.at(-1).meta.payment_method, "CASH", "default stays CASH (older app builds)")
  }

  console.log("paymentMethodGuards.test.js: all assertions passed")
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
