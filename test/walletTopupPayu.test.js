/**
 * Dealer wallet top-up through PayU hosted checkout. PayU is stubbed —
 * nothing here talks to the network.
 */
const assert = require("assert")
const crypto = require("crypto")
const axios = require("axios")
const payuRequestGate = require("../services/payuMerchantRequestGate")
const { selectLimiter, paymentWrite } = require("../middlewares/rateLimits")
const { verifyDealerToken } = require("../middlewares/dealerAuth")

payuRequestGate.acquirePayuRequestSlot = async () => {}
payuRequestGate.notePayuRateLimit = async (retryMs) => retryMs
payuRequestGate.notePayuRequestSuccess = async () => {}

process.env.PAYU_KEY = "testkey"
process.env.PAYU_SALT = "testsalt"
process.env.PAYU_ENV = "test"
delete process.env.PAYU_CALLBACK_BASE_URL

let verifyRow = { status: "pending" }
let verifyError = null
let verifyDeferred = false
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
  if (verifyError) throw verifyError
  return { details: verifyRow, deferred: verifyDeferred }
}
const paymentRouter = require("../routes/payment")
const walletTopupService = require("../services/walletTopupService")
const finalizeCalls = []
walletTopupService.finalizeWalletTopup = async (id) => { finalizeCalls.push(String(id)); return { credited: true } }
Payment.updateOne = async () => ({})
const { verifyAndRecordWalletTopup, verifyWalletTopupStatus, generateWalletTopupCheckoutProHash, mapPayuMode, createOrderForAdd, buildWalletTopupOrderId } = require("../controller/payment")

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
      const row = typeof filter.orderId === "string"
        ? rows.get(filter.orderId) || null
        : [...rows.values()]
            .filter(item => item.order_status === "PENDING" && String(item.dealer_id) === String(filter.dealer_id) && item.orderId !== filter.orderId?.$ne)
            .sort((a, b) => b.createdAt - a.createdAt)[0] || null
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
        headers: {},
        set(name, value) { this.headers[name] = value; return this; },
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

    for (const amount of ["0", "-1", "not-a-number"]) {
      const rejected = await invoke(amount)
      assert.strictEqual(rejected.statusCode, 400, `invalid wallet amount ${amount} is rejected`)
    }

    const first = await invoke()
    const retry = await invoke()
    assert.strictEqual(first.statusCode, 200)
    assert.strictEqual(retry.statusCode, 200)
    assert.strictEqual(first.body.order_id, retry.body.order_id)
    assert.strictEqual(first.body.checkout.fields.txnid, retry.body.checkout.fields.txnid)
    assert.deepStrictEqual(first.body.checkout.fields, retry.body.checkout.fields, "retry returns the original signed checkout form")
    assert.strictEqual(first.body.checkout_pro.transactionId, first.body.order_id, "CheckoutPro uses the same idempotent server order")
    assert.strictEqual(first.body.checkout_pro.environment, "1", "test checkout receives the test SDK environment")
    assert.strictEqual(first.body.checkout_pro.android_surl, first.body.checkout.callback_url)
    assert.strictEqual(first.body.checkout_pro.ios_furl, first.body.checkout.callback_url)
    assert.strictEqual(first.body.checkout_pro.additionalParam.payment, first.body.checkout.fields.hash, "SDK payment hash matches the hosted form's signed fields")
    assert.strictEqual(
      first.body.checkout_pro.additionalParam.payment_related_details_for_mobile_sdk,
      crypto.createHash("sha512").update("testkey|payment_related_details_for_mobile_sdk|testkey:dealer1|testsalt").digest("hex"),
    )
    assert.strictEqual(
      first.body.checkout_pro.additionalParam.vas_for_mobile_sdk,
      crypto.createHash("sha512").update("testkey|vas_for_mobile_sdk|default|testsalt").digest("hex"),
    )
    assert.ok(!JSON.stringify(first.body.checkout_pro).includes("testsalt"), "CheckoutPro params do not expose the merchant salt")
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

    // ── Older unresolved checkout: reconciled with PayU before a new one ──
    const seedStale = (orderId, amount = 500) => {
      rows.clear()
      rows.set(orderId, {
        _id: `stale-${orderId}`, orderId, dealer_id: "dealer1", orderAmount: amount,
        payment_type: "WALLET_TOPUP", order_status: "PENDING", metadata: { gateway: "PAYU" },
        createdAt: new Date(Date.now() - 3 * 60 * 1000),
      })
      verificationCalls = 0
      finalizeCalls.length = 0
      verifyError = null
      verifyDeferred = false
    }
    const createsBefore = () => createCount

    // Still unpaid at PayU (closed WebView): fresh checkout, old row untouched.
    seedStale("WTOPSTALEPENDING")
    verifyRow = { status: "pending" }
    const afterAbandon = await invoke(700, true, "wallet-deposit-attempt-4")
    assert.strictEqual(afterAbandon.statusCode, 200, "stale unpaid top-up no longer blocks a new deposit")
    assert.notStrictEqual(afterAbandon.body.order_id, "WTOPSTALEPENDING", "a fresh PayU txnid is issued")
    assert.strictEqual(rows.get("WTOPSTALEPENDING").order_status, "PENDING", "an unpaid row is never marked failed by the app flow")
    assert.strictEqual(verificationCalls, 1, "the previous attempt is reconciled once before opening a new one")
    // Duplicate tap of that new attempt: same order, no second reconcile.
    const afterAbandonRetry = await invoke(700, true, "wallet-deposit-attempt-4")
    assert.strictEqual(afterAbandonRetry.body.order_id, afterAbandon.body.order_id, "duplicate tap opens the same checkout")
    assert.strictEqual(verificationCalls, 1, "duplicate tap does not call PayU again")

    // PayU confirms the previous attempt failed: it is recorded FAILED, new checkout opens.
    seedStale("WTOPSTALEFAILED")
    verifyRow = { status: "failure", amt: "500.00" }
    const afterFailed = await invoke(500, true, "wallet-deposit-attempt-5")
    assert.strictEqual(afterFailed.statusCode, 200, "failed checkout recovery")
    assert.strictEqual(rows.get("WTOPSTALEFAILED").order_status, "FAILED", "PayU's failed verdict is recorded")
    assert.notStrictEqual(afterFailed.body.order_id, "WTOPSTALEFAILED")
    assert.notStrictEqual(afterFailed.body.checkout.fields.txnid, "WTOPSTALEFAILED", "the old txnid is never resubmitted")

    // PayU says the previous attempt was paid: credit it (idempotent ledger) and open nothing new.
    seedStale("WTOPSTALEPAID")
    verifyRow = { status: "success", amt: "500.00", transaction_amount: "500.00", mihpayid: "999" }
    let created = createsBefore()
    const afterPaid = await invoke(500, true, "wallet-deposit-attempt-6")
    assert.strictEqual(afterPaid.statusCode, 409)
    assert.strictEqual(afterPaid.body.code, "WALLET_TOPUP_PREVIOUS_SUCCESS")
    assert.deepStrictEqual(finalizeCalls, ["stale-WTOPSTALEPAID"], "paid previous top-up is credited through finalizeWalletTopup")
    assert.strictEqual(createCount, created, "no second payable checkout when the previous one was paid")

    // PayU rate limited: status unknown, so no new checkout; 429 + Retry-After.
    seedStale("WTOPSTALE429")
    verifyError = Object.assign(new Error("Too many requests"), { code: "PAYU_RATE_LIMITED", status: 429, retryAfterMs: 90000 })
    created = createsBefore()
    const limited = await invoke(500, true, "wallet-deposit-attempt-7")
    assert.strictEqual(limited.statusCode, 429, "HTTP 429 while reconciling blocks a possibly-duplicate payment")
    assert.strictEqual(limited.headers["Retry-After"], "90")
    assert.strictEqual(limited.body.code, "WALLET_TOPUP_PREVIOUS_UNVERIFIED")
    assert.strictEqual(createCount, created, "no new order while the previous status is unknown")
    assert.strictEqual(rows.get("WTOPSTALE429").order_status, "PENDING", "rate limit never marks the previous row failed")
    // 429 recovery: once PayU answers, the dealer can deposit.
    verifyError = null
    verifyRow = { status: "pending" }
    const recovered = await invoke(500, true, "wallet-deposit-attempt-7")
    assert.strictEqual(recovered.statusCode, 200, "deposit recovers after the PayU cooldown")

    // Verification lease/cooldown held elsewhere (deferred): also unknown → 429.
    seedStale("WTOPSTALEDEFER")
    verifyRow = { status: "pending" }
    verifyDeferred = true
    const deferred = await invoke(500, true, "wallet-deposit-attempt-8")
    assert.strictEqual(deferred.statusCode, 429)
    assert.ok(Number(deferred.headers["Retry-After"]) > 0)
    verifyDeferred = false
    verifyRow = { status: "pending" }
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
      udf1: "dealer1", surl: "https://api.mrbikedoctor.com/bikedoctor/payu/webhook", furl: "https://api.mrbikedoctor.com/bikedoctor/payu/webhook",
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
    assert.strictEqual(payu.getCallbackBaseUrl(), "https://api.mrbikedoctor.com", "callbacks never use BACKEND_URL")
    process.env.PAYU_ENV = originalEnv
  }

  // CheckoutPro dynamic hash generation follows PayU's SHA-512 and V2 HMAC
  // rules, and the HTTP handler scopes requests to an owned pending order.
  {
    const hashString = "testkey|validateVPA|user@upi|"
    const hashRoute = paymentRouter.stack.find(layer => layer.route?.path === "/wallet-topups/:orderId/checkoutpro/hash")?.route
    assert.ok(hashRoute, "CheckoutPro hash route is registered")
    assert.strictEqual(hashRoute.methods.post, true)
    assert.strictEqual(hashRoute.stack[0].handle, verifyDealerToken, "hash requests require dealer authentication")
    assert.strictEqual(hashRoute.stack[1].handle, paymentWrite, "hash requests use the actor-keyed payment write limiter")
    let authNextCalled = false
    const unauthenticated = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    }
    await verifyDealerToken({ headers: {} }, unauthenticated, () => { authNextCalled = true })
    assert.strictEqual(unauthenticated.statusCode, 401, "missing dealer credentials are rejected before the handler")
    assert.strictEqual(authNextCalled, false)
    assert.strictEqual(
      selectLimiter({ path: "/bikedoctor/payment/wallet-topups/WTOPHASH/checkoutpro/hash", method: "POST" }),
      null,
      "the hash route uses the authenticated actor-keyed payment limiter",
    )
    assert.strictEqual(
      payu.generateCheckoutProDynamicHash({ hashName: "validateVPA", hashString }),
      crypto.createHash("sha512").update(`${hashString}testsalt`).digest("hex"),
    )
    assert.strictEqual(
      payu.generateCheckoutProDynamicHash({ hashName: "getBinInfo", hashString, hashType: "V2" }),
      crypto.createHmac("sha256", "testsalt").update(hashString).digest("hex"),
    )
    assert.strictEqual(
      payu.generateCheckoutProDynamicHash({ hashName: "lookup api hash", hashString }),
      crypto.createHmac("sha1", "testsalt").update(hashString).digest("hex"),
    )
    assert.throws(
      () => payu.generateCheckoutProDynamicHash({ hashName: "payment", hashString }),
      error => error.code === "PAYU_HASH_UNSUPPORTED",
      "dynamic callback cannot be used to mint another payment hash",
    )
    assert.throws(
      () => payu.generateCheckoutProDynamicHash({ hashName: "validateVPA", hashString, hashType: "V1" }),
      error => error.code === "PAYU_HASH_INVALID",
      "only the documented V2 hash type is accepted",
    )

    const originalFindOne = Payment.findOne
    const pending = topup({ orderId: "WTOPHASH", dealer_id: "dealer1" })
    Payment.findOne = async filter => {
      assert.strictEqual(filter.orderId, "WTOPHASH")
      assert.strictEqual(filter.payment_type, "WALLET_TOPUP")
      assert.strictEqual(filter["metadata.gateway"], "PAYU")
      return String(filter.dealer_id) === String(pending.dealer_id) ? pending : null
    }
    const response = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer1",
      body: { hashName: "validateVPA", hashString },
    }, response)
    assert.strictEqual(response.statusCode, 200)
    assert.strictEqual(response.body.hash, crypto.createHash("sha512").update(`${hashString}testsalt`).digest("hex"))
    assert.ok(!JSON.stringify(response.body).includes("testsalt"), "dynamic hash response does not expose the merchant salt")
    const foreignOwner = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer2",
      body: { hashName: "validateVPA", hashString },
    }, foreignOwner)
    assert.strictEqual(foreignOwner.statusCode, 404, "a dealer cannot request hashes for another dealer's order")
    pending.order_status = "SUCCESS"
    const closed = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer1",
      body: { hashName: "validateVPA", hashString },
    }, closed)
    assert.strictEqual(closed.statusCode, 404, "completed orders cannot request more hashes")
    Payment.findOne = originalFindOne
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
