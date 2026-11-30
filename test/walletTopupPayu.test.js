/**
 * Dealer wallet top-up through PayU hosted checkout. PayU is stubbed —
 * nothing here talks to the network.
 */
const assert = require("assert")
const crypto = require("crypto")
const axios = require("axios")
const payuRequestGate = require("../services/payuMerchantRequestGate")

payuRequestGate.acquirePayuRequestSlot = async () => {}
payuRequestGate.notePayuRateLimit = async (retryMs) => retryMs
payuRequestGate.notePayuRequestSuccess = async () => {}

process.env.PAYU_KEY = "testkey"
process.env.PAYU_SALT = "testsalt"
process.env.PAYU_ENV = "test"
delete process.env.PAYU_CALLBACK_BASE_URL

let verifyRow = { status: "pending" }
axios.post = async (_url, body) => {
  const fields = Object.fromEntries(new URLSearchParams(body))
  return { data: { status: 1, transaction_details: { [fields.var1]: verifyRow } } }
}

const payu = require("../services/payuService")
const Payment = require("../models/Payment")
const Dealer = require("../models/dealerModel")
const verificationService = require("../services/payuVerificationService")
let verificationCalls = 0
// This unit test exercises the controller's trust decisions; do not use
// Mongo's distributed verification lease for the synthetic string _id rows.
verificationService.verifyPayuTransaction = async () => {
  verificationCalls += 1
  return { details: verifyRow, deferred: false }
}
Payment.updateOne = async () => ({})
const { verifyAndRecordWalletTopup, verifyWalletTopupStatus, mapPayuMode, createOrderForAdd, buildWalletTopupOrderId } = require("../controller/payment")

const topup = (overrides = {}) => ({
  _id: "64b7f0c2a1b2c3d4e5f60001",
  orderId: "WTOP1",
  orderAmount: 500,
  order_currency: "INR",
  order_status: "PENDING",
  payment_type: "WALLET_TOPUP",
  metadata: { gateway: "PAYU" },
  saves: 0,
  async save() { this.saves += 1 },
  ...overrides,
})

Payment.findOneAndUpdate = async (filter, update) => ({
  _id: filter._id,
  order_status: "PENDING",
  metadata: { payu_verification: { lock_token: update.$set["metadata.payu_verification.lock_token"], failure_count: 0 } },
})
Payment.findById = async () => null
Payment.updateOne = async () => ({ modifiedCount: 1 })

const run = async () => {
  // Wallet checkout retries with one idempotency key reuse the same PayU
  // transaction id and hosted form, including concurrent-safe DB uniqueness.
  {
    const originalFindOne = Payment.findOne
    const originalCreate = Payment.create
    const originalUpdateOne = Payment.updateOne
    const originalBuildCheckoutRequest = payu.buildCheckoutRequest
    const originalDealerFindOneAndUpdate = Dealer.findOneAndUpdate
    const originalDealerUpdateOne = Dealer.updateOne
    const rows = new Map()
    let createCount = 0
    let checkoutBuildCount = 0
    payu.buildCheckoutRequest = (...args) => {
      checkoutBuildCount += 1
      return originalBuildCheckoutRequest(...args)
    }
    const query = value => ({
      sort() { return this; },
      then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
    })
    Payment.findOne = filter => {
      const row = filter.orderId
        ? rows.get(filter.orderId) || null
        : [...rows.values()].find(item => item.order_status === "PENDING" && String(item.dealer_id) === String(filter.dealer_id) &&
            (!filter.createdAt?.$gte || item.createdAt >= filter.createdAt.$gte)) || null
      return query(row)
    }
    Payment.create = async row => {
      createCount += 1
      if (rows.has(row.orderId)) {
        const error = new Error("duplicate key")
        error.code = 11000
        throw error
      }
      const saved = { ...row, _id: `pay-${createCount}`, dealer_id: String(row.dealer_id), createdAt: new Date() }
      rows.set(row.orderId, saved)
      return saved
    }
    Payment.updateOne = async (filter, update) => {
      const row = [...rows.values()].find(item => String(item._id) === String(filter._id))
      if (row) {
        for (const [key, value] of Object.entries(update.$set || {})) {
          const parts = key.split(".")
          let target = row
          for (const part of parts.slice(0, -1)) target = target[part] ||= {}
          target[parts[parts.length - 1]] = value
        }
      }
      return {}
    }
    Dealer.findOneAndUpdate = async () => ({ _id: "dealer1" })
    Dealer.updateOne = async () => ({})
    const idempotencyKey = "wallet-deposit-attempt-1"
    const dealer = { _id: "dealer1", shopName: "Shop One", email: "d@x.in", phone: "9876543210" }
    const invoke = async (amount = 500, useIdempotencyKey = true, key = idempotencyKey) => {
      const payload = Buffer.from(JSON.stringify({ user_id: "dealer1", user_type: 2 })).toString("base64url")
      const response = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      }
      await createOrderForAdd({
        headers: { token: `x.${payload}.x`, ...(useIdempotencyKey ? {"x-idempotency-key": key} : {}) },
        body: { dealer_id: "dealer1", amount },
        dealer_id: "dealer1",
        dealer,
      }, response)
      return response
    }

    const first = await invoke()
    const retry = await invoke()
    assert.strictEqual(first.statusCode, 200)
    assert.strictEqual(retry.statusCode, 200)
    assert.strictEqual(first.body.order_id, retry.body.order_id)
    assert.strictEqual(first.body.checkout.fields.txnid, retry.body.checkout.fields.txnid)
    assert.deepStrictEqual(first.body.checkout.fields, retry.body.checkout.fields, "retry returns the original signed checkout form")
    assert.strictEqual(createCount, 1, "only one wallet payment row is created for a repeated key")
    assert.strictEqual(checkoutBuildCount, 1, "only one checkout form is generated per payment attempt")
    assert.strictEqual(buildWalletTopupOrderId("dealer1", idempotencyKey).length, 25, "PayU txnid remains within its 25 character limit")
    const oldAppRetry = await invoke(500, false)
    assert.strictEqual(oldAppRetry.statusCode, 200, "older app builds without an idempotency header can reuse an active checkout")
    assert.strictEqual(oldAppRetry.body.order_id, first.body.order_id)

    const mismatch = await invoke(501)
    assert.strictEqual(mismatch.statusCode, 409, "a reused key cannot silently change the deposit amount")

    // A new attempt within the reuse window still gets the open checkout or
    // a 409 for a different amount — no second payable is opened.
    const secondDevice = await invoke(500, true, "wallet-deposit-attempt-2")
    assert.strictEqual(secondDevice.body.order_id, first.body.order_id, "recent pending checkout reused across keys")
    const differentAmount = await invoke(700, true, "wallet-deposit-attempt-3")
    assert.strictEqual(differentAmount.statusCode, 409)
    assert.strictEqual(differentAmount.body.code, "WALLET_TOPUP_PENDING")

    // An abandoned checkout older than the window must not block the dealer.
    rows.get(first.body.order_id).createdAt = new Date(Date.now() - 3 * 60 * 1000)
    const afterAbandon = await invoke(700, true, "wallet-deposit-attempt-4")
    assert.strictEqual(afterAbandon.statusCode, 200, "stale pending top-up no longer blocks a new deposit")
    assert.notStrictEqual(afterAbandon.body.order_id, first.body.order_id, "a fresh PayU txnid is issued")
    assert.strictEqual(rows.get(first.body.order_id).order_status, "PENDING", "the old order is left for webhook/sweep to settle")
    Payment.findOne = originalFindOne
    Payment.create = originalCreate
    Payment.updateOne = originalUpdateOne
    payu.buildCheckoutRequest = originalBuildCheckoutRequest
    Dealer.findOneAndUpdate = originalDealerFindOneAndUpdate
    Dealer.updateOne = originalDealerUpdateOne
  }

  // Hosted checkout request: production endpoint and the documented complete
  // SHA-512 field order, independently recomputed from the form fields.
  {
    const originalEnv = process.env.PAYU_ENV
    process.env.PAYU_ENV = "production"
    const req = payu.buildCheckoutRequest({
      txnid: "WTOP1", amount: 500, productinfo: "Wallet Topup",
      customer: { name: "Shop & Co.", email: "d@x.in", phone: "9876543210" },
      udf1: "dealer1", surl: "https://api.mrbikedoctor.cloud/bikedoctor/payu/webhook", furl: "https://api.mrbikedoctor.cloud/bikedoctor/payu/webhook",
    })
    assert.strictEqual(req.action, "https://secure.payu.in/_payment")
    assert.strictEqual(req.fields.amount, "500.00")
    assert.strictEqual(req.fields.firstname, "Shop  Co", "firstname stripped to PayU-safe characters")
    for (const name of ["key", "txnid", "amount", "productinfo", "firstname", "email", "phone", "udf1", "udf2", "surl", "furl", "hash"]) {
      assert.ok(Object.hasOwn(req.fields, name), `posted checkout includes ${name}`)
    }
    const signedFields = [
      req.fields.key,
      req.fields.txnid,
      req.fields.amount,
      req.fields.productinfo,
      req.fields.firstname,
      req.fields.email,
      req.fields.udf1,
      req.fields.udf2,
      req.fields.udf3 || "",
      req.fields.udf4 || "",
      req.fields.udf5 || "",
      "", "", "", "", "",
      process.env.PAYU_SALT,
    ].join("|")
    const expectedHash = crypto.createHash("sha512").update(signedFields).digest("hex")
    assert.strictEqual(req.fields.hash, expectedHash, "request hash matches PayU's documented SHA-512 formula")
    assert.ok(!JSON.stringify(req).includes("testsalt"), "salt never leaves the server")
    assert.strictEqual(payu.getCallbackBaseUrl(), "https://api.mrbikedoctor.cloud", "callbacks never use BACKEND_URL")
    process.env.PAYU_ENV = originalEnv
  }

  // Not yet submitted → stays PENDING.
  verifyRow = { status: "Not Found" }
  let p = topup()
  let r = await verifyAndRecordWalletTopup(p)
  assert.strictEqual(r.status, "PENDING")

  // Paid in full → SUCCESS with PayU references.
  verifyRow = { status: "success", amt: "500.00", transaction_amount: "500.00", mihpayid: "4039", bank_ref_num: "UTR9", mode: "UPI" }
  p = topup()
  r = await verifyAndRecordWalletTopup(p)
  assert.strictEqual(r.status, "SUCCESS")
  assert.strictEqual(p.order_status, "SUCCESS")
  assert.strictEqual(p.transaction_id, "4039")
  assert.strictEqual(p.utr_number, "UTR9")
  assert.strictEqual(p.payment_method, "upi")

  // Amount mismatch → never credited.
  verifyRow = { status: "success", amt: "5.00", transaction_amount: "5.00" }
  await assert.rejects(verifyAndRecordWalletTopup(topup()), /amount mismatch/)

  // Failed payment → FAILED.
  verifyRow = { status: "failure", amt: "500.00" }
  p = topup()
  r = await verifyAndRecordWalletTopup(p)
  assert.strictEqual(r.status, "FAILED")

  // A confirmed top-up is never downgraded by a later read.
  verifyRow = { status: "pending" }
  p = topup({
    order_status: "SUCCESS",
    gateway_status: "success",
    verified_timestamp: new Date(),
    verified_amount: 500,
    metadata: { gateway: "PAYU", verified_via: "payu_verify_payment" },
  })
  r = await verifyAndRecordWalletTopup(p)
  assert.strictEqual(p.order_status, "SUCCESS")

  // Wallet status reads are local DB reads. A legacy SUCCESS without
  // authoritative verification evidence is never returned as paid.
  {
    const originalFindOne = Payment.findOne
    const originalFindById = Payment.findById
    const statusPayment = topup({ order_status: "SUCCESS" })
    Payment.findOne = async () => statusPayment
    Payment.findById = () => ({
      select() { return this },
      lean: async () => ({ wallet_credit_state: "PENDING" }),
    })
    const response = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    const callsBefore = verificationCalls
    await verifyWalletTopupStatus({ params: { orderId: statusPayment.orderId }, dealer_id: "dealer1" }, response)
    assert.strictEqual(response.body.data.payment_status, "PENDING")
    assert.strictEqual(response.body.data.under_verification, true)
    assert.strictEqual(verificationCalls, callsBefore, "wallet status reads do not call PayU")
    Payment.findOne = originalFindOne
    Payment.findById = originalFindById
  }

  assert.strictEqual(mapPayuMode("CC"), "card")
  assert.strictEqual(mapPayuMode("NB"), "netbanking")
  assert.strictEqual(mapPayuMode("weird"), null)

  console.log("walletTopupPayu.test.js: all assertions passed")
}

run().then(() => process.exit(0)).catch((error) => {
  console.error(error)
  process.exit(1)
})
