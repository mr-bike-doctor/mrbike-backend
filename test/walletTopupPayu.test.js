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
  // CheckoutPro environment follows a strictly parsed, supported PayU action
  // URL and must match the server configuration, including persisted retries.
  {
    const originalEnv = process.env.PAYU_ENV
    const fields = {
      txnid: "WTOPENV",
      amount: "1.00",
      productinfo: "Wallet Topup",
      firstname: "Shop One",
      email: "dealer@example.test",
      phone: "9876543210",
      udf1: "dealer1",
      surl: "https://api.mrbikedoctor.com/bikedoctor/payu/webhook",
      furl: "https://api.mrbikedoctor.com/bikedoctor/payu/webhook",
    }
    try {
      process.env.PAYU_ENV = "production"
      const productionEnvironment = payu.getCheckoutProEnvironment("https://secure.payu.in/_payment")
      assert.strictEqual(productionEnvironment, "0", "secure.payu.in maps to CheckoutPro production")
      assert.strictEqual(
        payu.buildCheckoutProParams({ fields, userId: "dealer1", production: productionEnvironment === "0" }).environment,
        "0",
      )
      assert.throws(
        () => payu.getCheckoutProEnvironment("https://test.payu.in/_payment"),
        error => error.code === "PAYU_CHECKOUT_ENVIRONMENT_MISMATCH",
        "test.payu.in is rejected while production is configured",
      )

      process.env.PAYU_ENV = "test"
      assert.strictEqual(payu.getCheckoutProEnvironment("https://test.payu.in/_payment"), "1", "test.payu.in maps to CheckoutPro test")
      assert.throws(
        () => payu.getCheckoutProEnvironment("https://secure.payu.in/_payment"),
        error => error.code === "PAYU_CHECKOUT_ENVIRONMENT_MISMATCH",
        "secure.payu.in is rejected while test is configured",
      )

      for (const action of [
        "not a URL",
        "http://secure.payu.in/_payment",
        "https://secure.payu.in.attacker.example/_payment",
        "https://attacker.example/_payment",
        "https://test.payu.in/other",
      ]) {
        assert.throws(
          () => payu.getCheckoutProEnvironment(action),
          error => error.code === "PAYU_CHECKOUT_URL_INVALID",
          `unsupported PayU action is rejected: ${action}`,
        )
      }
    } finally {
      process.env.PAYU_ENV = originalEnv
    }
  }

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
    assert.strictEqual(first.body.checkout_pro.userToken, "dealer1", "the backend passes the authenticated dealer id as userToken")
    assert.strictEqual(first.body.checkout_pro.userCredential, "testkey:dealer1", "the backend passes merchant-key:dealer-id as userCredential")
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

    // A persisted test-mode checkout cannot be returned after configuration
    // changes to production. The pending order and signed action remain intact.
    const originalEnv = process.env.PAYU_ENV
    const savedAction = rows.get(first.body.order_id).metadata.payu_checkout_action
    try {
      process.env.PAYU_ENV = "production"
      const environmentMismatch = await invoke()
      assert.strictEqual(environmentMismatch.statusCode, 409)
      assert.strictEqual(environmentMismatch.body.code, "PAYU_CHECKOUT_ENVIRONMENT_MISMATCH")
      assert.strictEqual(rows.get(first.body.order_id).order_status, "PENDING", "environment mismatch preserves pending status")
      assert.strictEqual(rows.get(first.body.order_id).metadata.payu_checkout_action, savedAction, "environment mismatch preserves the persisted action")
      assert.strictEqual(checkoutBuildCount, 1, "environment mismatch does not regenerate the pending checkout")
    } finally {
      process.env.PAYU_ENV = originalEnv
    }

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

    // Wallet deposits reject below the minimum before creating a payment row
    // or generating any hosted/CheckoutPro payment session.
    const countBeforeMinimumChecks = createCount
    const checkoutBuildsBeforeMinimumChecks = checkoutBuildCount
    for (const amount of [99, 99.99]) {
      const belowMinimum = await invoke(amount, true, `wallet-deposit-min-${String(amount).replace(".", "-")}`)
      assert.strictEqual(belowMinimum.statusCode, 400, `wallet deposit ₹${amount} is below the minimum`)
      assert.strictEqual(belowMinimum.body.code, "WALLET_TOPUP_MINIMUM_NOT_MET")
      assert.strictEqual(belowMinimum.body.message, "Minimum wallet deposit amount is ₹100.")
    }
    assert.strictEqual(createCount, countBeforeMinimumChecks, "below-minimum deposits create no payment orders")
    assert.strictEqual(checkoutBuildCount, checkoutBuildsBeforeMinimumChecks, "below-minimum deposits generate no PayU sessions")

    rows.clear()
    const minimumDeposit = await invoke(100, true, "wallet-deposit-min-100")
    assert.strictEqual(minimumDeposit.statusCode, 200, "₹100 wallet deposits are accepted")
    assert.strictEqual(minimumDeposit.body.checkout.fields.amount, "100.00")
    rows.clear()
    const aboveMinimumDeposit = await invoke(101, true, "wallet-deposit-min-101")
    assert.strictEqual(aboveMinimumDeposit.statusCode, 200, "₹101 wallet deposits are accepted")
    assert.strictEqual(aboveMinimumDeposit.body.checkout.fields.amount, "101.00")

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

  // CheckoutPro dynamic callbacks are authenticated against the persisted
  // wallet session. Hash names and formulas follow the installed Android SDK
  // and PayU docs; mutable client strings cannot mint arbitrary hashes.
  {
    const fields = {
      key: "testkey",
      txnid: "WTOPHASH",
      amount: "500.00",
      productinfo: "Wallet Topup",
      firstname: "Shop Co",
      email: "dealer@example.test",
      phone: "9876543210",
      udf1: "dealer1",
      udf2: "",
      udf3: "",
      udf4: "",
      udf5: "",
    }
    const pending = topup({
      orderId: "WTOPHASH",
      dealer_id: "dealer1",
      metadata: { gateway: "PAYU", payu_checkout_fields: fields },
    })
    const generate = (hashName, hashString, overrides = {}) =>
      payu.generateCheckoutProDynamicHash({
        hashName,
        hashString,
        payment: pending,
        dealerId: "dealer1",
        ...overrides,
      })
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

    const paymentSourceHashString = [
      fields.key, fields.txnid, fields.amount, fields.productinfo,
      fields.firstname, fields.email, fields.udf1, fields.udf2,
      fields.udf3, fields.udf4, fields.udf5,
      "", "", "", "", "",
    ].join("|") + "|"
    assert.strictEqual(
      generate("payment_source", paymentSourceHashString),
      crypto.createHash("sha512").update(`${paymentSourceHashString}testsalt`).digest("hex"),
      "payment_source binds the exact stored PayU payment fields",
    )
    assert.strictEqual(
      generate("payment_related_details_for_mobile_sdk", "testkey|payment_related_details_for_mobile_sdk|testkey:dealer1|", { hashType: "V1" }),
      crypto.createHash("sha512").update("testkey|payment_related_details_for_mobile_sdk|testkey:dealer1|testsalt").digest("hex"),
      "explicit V1 callbacks use the documented SHA-512 formula",
    )
    assert.strictEqual(
      generate("vas_for_mobile_sdk", "testkey|vas_for_mobile_sdk|default|", { hashType: "V2" }),
      crypto.createHmac("sha256", "testsalt").update("testkey|vas_for_mobile_sdk|default|").digest("hex"),
      "V2 callbacks use HMAC-SHA256 with the merchant salt as key",
    )
    assert.strictEqual(
      generate("getBinInfo", "testkey|getBinInfo|411111|"),
      crypto.createHash("sha512").update("testkey|getBinInfo|411111|testsalt").digest("hex"),
      "getBinInfo validates its command and six-digit BIN parameter",
    )
    assert.strictEqual(
      generate("validateVPA", "testkey|validateVPA|dealer@upi|"),
      crypto.createHash("sha512").update("testkey|validateVPA|dealer@upi|testsalt").digest("hex"),
      "validateVPA validates the SDK command and VPA format",
    )
    const eligibility = JSON.stringify({
      amount: fields.amount,
      txnid: fields.txnid,
      mobile_number: fields.phone,
      first_name: fields.firstname,
      bankCode: "OLAM",
      email: fields.email,
      last_name: "",
    })
    const eligibilityHashString = `testkey|get_eligible_payment_options|${eligibility}|`
    assert.strictEqual(
      generate("get_eligible_payment_options", eligibilityHashString),
      crypto.createHash("sha512").update(`${eligibilityHashString}testsalt`).digest("hex"),
      "OlaMoney eligibility parameters match the stored payment session",
    )

    const checkoutDetailsVar1 = JSON.stringify({
      requestId: `${fields.txnid}${Date.now()}`,
      transactionDetails: { amount: 500, txnId: fields.txnid, source: "Android_SDK" },
      customerDetails: { mobile: fields.phone, ifscCodes: [] },
      useCase: {
        checkCustomerEligibility: true,
        checkDownStatus: true,
        getAdditionalCharges: true,
        getExtendedPaymentDetails: true,
        getTaxSpecification: true,
        getMerchantDetails: true,
        getPaymentDetailsWithExtraFields: true,
        getSdkDetails: true,
      },
      isSITxn: false,
    })
    const checkoutDetailsHashString = `testkey|get_checkout_details|${checkoutDetailsVar1}|`
    assert.strictEqual(
      generate("get_checkout_details", checkoutDetailsHashString, { hashType: null }),
      crypto.createHash("sha512").update(`${checkoutDetailsHashString}testsalt`).digest("hex"),
      "get_checkout_details accepts the installed Android SDK JSON shape while binding its payment fields to the pending session",
    )
    const sdkConfigurationHashString = "testkey|get_sdk_configuration|GET|"
    assert.strictEqual(
      generate("get_sdk_configuration", sdkConfigurationHashString, { hashType: null }),
      crypto.createHash("sha512").update(`${sdkConfigurationHashString}testsalt`).digest("hex"),
      "get_sdk_configuration validates the SDK's fixed GET command parameter",
    )
    const v2SigningDate = new Date(Date.now() + 330 * 60 * 1000).toUTCString()
    const allOffersSigningString = `${JSON.stringify({ amount: 500, userToken: "dealer1" })}|${v2SigningDate}|`
    assert.strictEqual(
      generate("get_all_offer_details", allOffersSigningString, { hashType: null }),
      crypto.createHash("sha512").update(`${allOffersSigningString}testsalt`).digest("hex"),
      "get_all_offer_details accepts the resolved SDK V2 request envelope only for this dealer and amount",
    )
    const amountOnlyOfferSigningString = `${JSON.stringify({ amount: 500 })}|${v2SigningDate}|`
    assert.match(
      generate("get_all_offer_details", amountOnlyOfferSigningString, { hashType: null }),
      /^[0-9a-f]{128}$/,
      "the SDK's verified amount-only offer request is accepted when its nullable userToken is omitted",
    )
    const sdkOfferDetailsSigningString = `${JSON.stringify({
      userToken: "dealer1",
      offerKeys: ["synthetic-offer-key"],
      amount: 500,
      userDetail: { isConsented: true, loggedInPhoneNumber: "9000000000" },
    })}|${v2SigningDate}|`
    assert.strictEqual(
      generate("get_all_offer_details", sdkOfferDetailsSigningString, { hashType: null }),
      crypto.createHash("sha512").update(`${sdkOfferDetailsSigningString}testsalt`).digest("hex"),
      "the installed SDK offer payload is accepted even when Vault identity differs from checkout phone and consent=true",
    )
    const sdkSkuOfferSigningString = `${JSON.stringify({
      userToken: "dealer1",
      amount: 500,
      skus: [{ skuId: "synthetic-sku", skuName: "Synthetic item", skuAmount: "500", quantity: 1 }],
      skusDetail: [{ skuId: "synthetic-sku", skuAmount: 500 }],
    })}|${v2SigningDate}|`
    assert.match(
      generate("get_all_offer_details", sdkSkuOfferSigningString, { hashType: null }),
      /^[0-9a-f]{128}$/,
      "optional SDK SKU offer fields do not change pending-session amount and dealer checks",
    )
    const emptyOfferPhoneSigningString = `${JSON.stringify({
      amount: 500,
      userToken: "dealer1",
      userDetail: { loggedInPhoneNumber: "   ", isConsented: false },
    })}|${v2SigningDate}|`
    assert.throws(
      () => generate("get_all_offer_details", emptyOfferPhoneSigningString, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID" &&
        error.reasonCode === "OFFER_DETAILS_INPUT_INVALID" &&
        error.inputDiagnostics.emptyFields.includes("userDetail.loggedInPhoneNumber") &&
        error.inputDiagnostics.amountMatchesSession &&
        error.inputDiagnostics.userTokenMatchesSession &&
        error.inputDiagnostics.userCredentialMatchesSession === null &&
        error.inputDiagnostics.signingEnvelopeValid,
      "offer diagnostics identify a blank Vault phone field without logging its value",
    )
    assert.throws(
      () => generate("get_all_offer_details", `${JSON.stringify({ amount: 500, userToken: "dealer1" })}|invalid-date|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID" &&
        error.inputDiagnostics.signingEnvelopeValid === false &&
        error.inputDiagnostics.amountMatchesSession === false &&
        error.inputDiagnostics.userTokenMatchesSession === false,
      "offer diagnostics distinguish an invalid V2 signing envelope without exposing its string",
    )
    const quickPaySigningString = `${JSON.stringify({
      amount: 500,
      // CheckoutPro 3.3.3 sources these two fields from its PayU Global Vault
      // identity store. They can differ from the current merchant dealer.
      userToken: "vault-session-token",
      phone: "+91 9123456780",
      requestId: `${fields.txnid}${Date.now()}`,
      requestType: "quickpay",
      deviceId: "",
      userCredential: "testkey:dealer1",
    })}|${v2SigningDate}|`
    assert.strictEqual(
      generate("quickPayEvent", quickPaySigningString, { hashType: null }),
      crypto.createHash("sha512").update(`${quickPaySigningString}testsalt`).digest("hex"),
      "quickPayEvent accepts the SDK-managed Vault identity while binding merchant credentials and payment fields to the session",
    )
    const anonymousQuickPaySigningString = `${JSON.stringify({
      amount: 500,
      userToken: "",
      phone: "",
      requestId: `${fields.txnid}${Date.now()}`,
      requestType: "quickpay",
      deviceId: "",
      userCredential: "testkey:dealer1",
    })}|${v2SigningDate}|`
    assert.match(
      generate("quickPayEvent", anonymousQuickPaySigningString, { hashType: null }),
      /^[0-9a-f]{128}$/,
      "quickPayEvent accepts the SDK's explicit non-logged-in Vault identity state",
    )

    // Lookup hash remains HMAC-SHA1 per PayU documentation, but the request
    // string must first have been recorded by the server with this order.
    const lookupHashString = "testkey|lookup_api_hash|server-owned-lookup-request"
    const lookupPayment = topup({
      ...pending,
      metadata: {
        ...pending.metadata,
        payu_checkout_dynamic_hash_inputs: {
          lookup_api_hash: lookupHashString,
          "lookup api hash": "testkey|lookup api hash|server-owned-lookup-request",
        },
      },
    })
    assert.strictEqual(
      payu.generateCheckoutProDynamicHash({
        hashName: "lookup_api_hash", hashString: lookupHashString, payment: lookupPayment, dealerId: "dealer1",
      }),
      crypto.createHmac("sha1", "testsalt").update(lookupHashString).digest("hex"),
      "installed SDK lookup_api_hash preserves PayU's HMAC-SHA1 formula",
    )
    assert.strictEqual(
      payu.generateCheckoutProDynamicHash({
        hashName: "lookup api hash",
        hashString: "testkey|lookup api hash|server-owned-lookup-request",
        payment: lookupPayment,
        dealerId: "dealer1",
      }),
      crypto.createHmac("sha1", "testsalt").update("testkey|lookup api hash|server-owned-lookup-request").digest("hex"),
      "documented lookup alias retains HMAC-SHA1",
    )
    const optionalHashInputs = {
      check_balance: "testkey|check_balance|server-owned-session-balance",
      checkBalanceApiHash: "testkey|checkBalanceApiHash|server-owned-session-balance",
    }
    const optionalHashPayment = topup({
      ...pending,
      metadata: { ...pending.metadata, payu_checkout_dynamic_hash_inputs: optionalHashInputs },
    })
    for (const [hashName, hashString] of Object.entries(optionalHashInputs)) {
      assert.strictEqual(
        payu.generateCheckoutProDynamicHash({ hashName, hashString, payment: optionalHashPayment, dealerId: "dealer1" }),
        crypto.createHash("sha512").update(`${hashString}testsalt`).digest("hex"),
        `${hashName} requires the exact server-owned request string`,
      )
    }
    const sessionPostSaltPayment = topup({
      ...pending,
      metadata: { ...pending.metadata, payu_checkout_post_salt: "charge-data" },
    })
    assert.strictEqual(
      payu.generateCheckoutProDynamicHash({
        hashName: "payment_source",
        hashString: paymentSourceHashString,
        hashType: "V1",
        postSalt: "charge-data",
        payment: sessionPostSaltPayment,
        dealerId: "dealer1",
      }),
      crypto.createHash("sha512").update(`${paymentSourceHashString}testsaltcharge-data`).digest("hex"),
      "documented postSalt is appended only when the payment session owns it",
    )

    assert.throws(
      () => generate("payment", paymentSourceHashString),
      error => error.code === "PAYU_HASH_UNSUPPORTED" && error.reasonCode === "HASH_NAME_UNSUPPORTED",
      "payment is a static additional parameter, not a dynamic callback name",
    )
    assert.throws(
      () => generate("validateVPA", "testkey|validateVPA|dealer@upi|", { hashType: "V3" }),
      error => error.code === "PAYU_HASH_INVALID" && error.reasonCode === "HASH_TYPE_UNSUPPORTED",
      "unknown hash types remain rejected",
    )
    assert.throws(
      () => generate("validateVPA", "testkey|validateVPA|not-a-vpa|"),
      error => error.code === "PAYU_HASH_INVALID",
      "malformed VPA payloads are rejected",
    )
    assert.throws(
      () => generate("getBinInfo", "testkey|getBinInfo|4111111|"),
      error => error.code === "PAYU_HASH_INVALID",
      "malformed BIN payloads are rejected",
    )
    const wrongEligibility = JSON.stringify({
      amount: "1.00", txnid: fields.txnid, mobile_number: fields.phone,
      first_name: fields.firstname, bankCode: "OLAM", email: fields.email, last_name: "",
    })
    assert.throws(
      () => generate("get_eligible_payment_options", `testkey|get_eligible_payment_options|${wrongEligibility}|`),
      error => error.code === "PAYU_HASH_INVALID",
      "client-selected eligibility amounts are not signed",
    )
    assert.throws(
      () => generate("get_checkout_details", "testkey|get_checkout_details|client-controlled|"),
      error => error.code === "PAYU_HASH_INVALID" && error.reasonCode === "GET_CHECKOUT_DETAILS_INPUT_INVALID",
      "checkout details reject non-JSON and unbound inputs with a sanitized reason",
    )
    assert.throws(
      () => generate("get_checkout_details", `testkey|get_checkout_details|${JSON.stringify({ requestId: "bad", transactionDetails: { amount: 1 } })}|`),
      error => error.code === "PAYU_HASH_INVALID" && error.reasonCode === "GET_CHECKOUT_DETAILS_INPUT_INVALID",
      "checkout details reject a client-selected amount",
    )
    assert.throws(
      () => generate("get_checkout_details", `testkey|get_checkout_details|${JSON.stringify({
        requestId: `${fields.txnid}${Date.now()}`,
        transactionDetails: { amount: 500, txnId: fields.txnid, source: "Android_SDK" },
        isSITxn: true,
      })}|`),
      error => error.code === "PAYU_HASH_INVALID" && error.reasonCode === "GET_CHECKOUT_DETAILS_INPUT_INVALID",
      "checkout details reject a subscription flag for a wallet top-up",
    )
    assert.throws(
      () => generate("get_checkout_details", `testkey|get_checkout_details|${JSON.stringify({ requestId: "bad", transactionDetails: { amount: 500, txnId: "OTHERORDER" } })}|`),
      error => error.code === "PAYU_HASH_INVALID",
      "checkout details reject another transaction ID",
    )
    assert.throws(
      () => generate("get_checkout_details", `testkey|get_checkout_details|${JSON.stringify({ requestId: "bad", transactionDetails: { amount: 500 }, unexpected: "payload" })}|`),
      error => error.code === "PAYU_HASH_INVALID",
      "checkout details reject unrecognized client payload fields",
    )
    assert.throws(
      () => generate("get_sdk_configuration", "testkey|get_sdk_configuration|POST|", { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID" && error.reasonCode === "SDK_CONFIGURATION_INPUT_INVALID",
      "SDK configuration accepts only the SDK's fixed GET operation",
    )
    assert.throws(
      () => generate("get_all_offer_details", `${JSON.stringify({ amount: 1, userToken: "dealer1" })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID" && error.reasonCode === "OFFER_DETAILS_INPUT_INVALID" &&
        !error.inputDiagnostics.amountMatchesSession && error.inputDiagnostics.userTokenMatchesSession,
      "offer lookup rejects a client-selected amount",
    )
    assert.throws(
      () => generate("get_all_offer_details", `${JSON.stringify({ amount: 500, userToken: "dealer2" })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID" &&
        error.inputDiagnostics.amountMatchesSession && !error.inputDiagnostics.userTokenMatchesSession,
      "offer lookup rejects a different dealer token",
    )
    assert.throws(
      () => generate("get_all_offer_details", `${JSON.stringify({ amount: 500, userToken: null })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID" &&
        error.inputDiagnostics.emptyFields.includes("userToken") &&
        error.inputDiagnostics.amountMatchesSession &&
        error.inputDiagnostics.userTokenMatchesSession === false,
      "an explicitly present null userToken is rejected even though the SDK omits a null token",
    )
    assert.throws(
      () => generate("get_all_offer_details", `${JSON.stringify({ amount: 500, offerKeys: ["synthetic-key"] })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID" &&
        error.inputDiagnostics.fieldPresence.userToken === false &&
        error.inputDiagnostics.missingFields.includes("userToken") &&
        error.inputDiagnostics.userTokenMatchesSession === null &&
        error.inputDiagnostics.amountMatchesSession &&
        error.inputDiagnostics.signingEnvelopeValid,
      "the token-optional exception is limited to the exact amount-only SDK request shape",
    )
    assert.throws(
      () => generate("get_all_offer_details", `${JSON.stringify({ amount: 500, userToken: "dealer1", arbitrary: "value" })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID",
      "offer lookup rejects unrecognized client payload fields",
    )
    assert.throws(
      () => generate("quickPayEvent", `${JSON.stringify({ amount: 1, userToken: "dealer1", phone: fields.phone, requestId: `${fields.txnid}${Date.now()}`, requestType: "quickpay", userCredential: "testkey:dealer1" })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID" && error.reasonCode === "QUICKPAY_INPUT_INVALID",
      "quickPayEvent rejects a client-selected amount",
    )
    assert.throws(
      () => generate("quickPayEvent", `${JSON.stringify({ amount: 500, userToken: "dealer2", phone: fields.phone, requestId: `${fields.txnid}${Date.now()}`, requestType: "quickpay", userCredential: "testkey:dealer2" })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID",
      "quickPayEvent rejects a different dealer token and credential",
    )
    assert.throws(
      () => generate("quickPayEvent", `${JSON.stringify({ amount: 500, userToken: "dealer1", phone: fields.phone, requestId: "OTHERORDER1234567890123", requestType: "quickpay", userCredential: "testkey:dealer1" })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID",
      "quickPayEvent rejects another transaction's request ID",
    )
    assert.throws(
      () => generate("quickPayEvent", `${JSON.stringify({ amount: 500, userToken: "vault-session-token", phone: "not-a-phone", requestId: `${fields.txnid}${Date.now()}`, requestType: "quickpay", userCredential: "testkey:dealer1" })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID",
      "quickPayEvent rejects a malformed SDK Vault phone",
    )
    assert.throws(
      () => generate("quickPayEvent", `${JSON.stringify({ amount: 500, userToken: "vault-session-token", phone: "", requestId: `${fields.txnid}${Date.now()}`, requestType: "quickpay", userCredential: "testkey:dealer1" })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID",
      "quickPayEvent rejects an incomplete SDK Vault identity pair",
    )
    assert.throws(
      () => generate("quickPayEvent", `${JSON.stringify({
        amount: 500, userToken: "dealer1", phone: fields.phone, requestId: `${fields.txnid}${Date.now()}`,
        requestType: "quickpay", userCredential: "testkey:dealer1", deviceId: "invalid/device",
      })}|${v2SigningDate}|`, { hashType: null }),
      error => error.code === "PAYU_HASH_INVALID",
      "quickPayEvent rejects malformed non-empty device IDs",
    )
    assert.throws(
      () => generate("lookup_api_hash", "testkey|lookup_api_hash|client-controlled"),
      error => error.code === "PAYU_HASH_INVALID",
      "client-provided MCP lookup payloads cannot be signed",
    )
    assert.throws(
      () => generate("payment_source", paymentSourceHashString.replace("WTOPHASH", "OTHERORDER")),
      error => error.code === "PAYU_HASH_INVALID",
      "payment hash fields must match the stored order",
    )
    assert.throws(
      () => payu.generateCheckoutProDynamicHash({
        hashName: "payment_related_details_for_mobile_sdk",
        hashString: "testkey|payment_related_details_for_mobile_sdk|testkey:dealer2|",
        payment: pending,
        dealerId: "dealer1",
      }),
      error => error.code === "PAYU_HASH_INVALID",
      "mobile payment details are bound to the authenticated dealer",
    )
    assert.throws(
      () => generate("vas_for_mobile_sdk", "testkey|vas_for_mobile_sdk|merchant-selected|"),
      error => error.code === "PAYU_HASH_INVALID",
      "VAS command parameters are fixed to PayU's default session value",
    )
    assert.throws(
      () => generate("validateVPA", "testkey|validateVPA|dealer@upi|", { postSalt: "attacker-controlled" }),
      error => error.code === "PAYU_HASH_INVALID",
      "postSalt must match the server-owned payment session",
    )
    assert.throws(
      () => payu.generateCheckoutProDynamicHash({
        hashName: "payment_source",
        hashString: paymentSourceHashString,
        dealerId: "dealer1",
      }),
      error => error.code === "PAYU_HASH_INVALID",
      "a hash request without a persisted payment session is rejected",
    )
    assert.throws(
      () => generate("unknown-operation", "testkey|unknown-operation|payload|"),
      error => error.code === "PAYU_HASH_UNSUPPORTED",
      "arbitrary operation names cannot use the merchant salt",
    )

    const originalFindOne = Payment.findOne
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
      body: { hashName: "validateVPA", hashString: "testkey|validateVPA|dealer@upi|", hashType: "V1" },
    }, response)
    assert.strictEqual(response.statusCode, 200)
    assert.strictEqual(response.body.hash, crypto.createHash("sha512").update("testkey|validateVPA|dealer@upi|testsalt").digest("hex"))
    assert.ok(!JSON.stringify(response.body).includes("testsalt"), "dynamic hash response does not expose the merchant salt")

    const oldWarn = console.warn
    const warnings = []
    console.warn = (...args) => warnings.push(args)
    const malicious = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    const maliciousPayload = `${JSON.stringify({
      amount: 500,
      userToken: "dealer1",
      phone: "dealer-private@example.test",
      requestId: `${fields.txnid}${Date.now()}`,
      requestType: "quickpay",
      userCredential: "testkey:dealer1",
    })}|${v2SigningDate}|`
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer1",
      body: { hashName: "quickPayEvent", hashString: maliciousPayload, hashType: null, postSalt: "sensitive-post-salt" },
    }, malicious)
    assert.strictEqual(malicious.statusCode, 400, "malicious callback parameters are rejected")
    assert.deepStrictEqual(Object.keys(warnings[0][1]).sort(), ["code", "hashName", "hashType", "reasonCode"])
    assert.strictEqual(warnings[0][1].code, "PAYU_HASH_INVALID")
    assert.strictEqual(warnings[0][1].hashName, "quickPayEvent")
    assert.strictEqual(warnings[0][1].hashType, null)
    assert.strictEqual(warnings[0][1].reasonCode, "POST_SALT_MISMATCH")
    assert.strictEqual(malicious.body.reasonCode, "POST_SALT_MISMATCH", "client-visible diagnostic reason is a sanitized enum")
    assert.ok(!JSON.stringify(warnings).includes(maliciousPayload), "diagnostics never include raw hashString")
    assert.ok(!JSON.stringify(warnings).includes("sensitive-post-salt"), "diagnostics never include postSalt")

    const privateHashName = "dealer-private@example.test"
    const unknownName = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer1",
      body: { hashName: privateHashName, hashString: "untrusted", hashType: null },
    }, unknownName)

    const privatePayloadValue = "do-not-log-customer@example.test"
    const diagnosticHashString = `${JSON.stringify({
      amount: 501,
      userToken: "dealer1",
      phone: fields.phone,
      requestId: `${fields.txnid}${Date.now()}`,
      requestType: "quickpay",
      deviceId: "",
      userCredential: "testkey:dealer1",
      privateExtra: privatePayloadValue,
    })}|${v2SigningDate}|`
    const diagnosticResponse = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer1",
      body: { hashName: "quickPayEvent", hashString: diagnosticHashString, hashType: null },
    }, diagnosticResponse)
    const emptyOfferPhone = "   "
    const offerDiagnosticHashString = `${JSON.stringify({
      amount: 500,
      userToken: "dealer1",
      userDetail: { loggedInPhoneNumber: emptyOfferPhone, isConsented: false },
    })}|${v2SigningDate}|`
    const offerDiagnosticResponse = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer1",
      body: { hashName: "get_all_offer_details", hashString: offerDiagnosticHashString, hashType: null },
    }, offerDiagnosticResponse)
    const nonAmountOnlyTokenlessOfferHashString = `${JSON.stringify({
      amount: 500,
      offerKeys: ["synthetic-key"],
    })}|${v2SigningDate}|`
    const tokenlessOfferDiagnosticResponse = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer1",
      body: { hashName: "get_all_offer_details", hashString: nonAmountOnlyTokenlessOfferHashString, hashType: null },
    }, tokenlessOfferDiagnosticResponse)
    console.warn = oldWarn
    assert.strictEqual(unknownName.statusCode, 400)
    assert.strictEqual(warnings[1][1].hashName, "unknown", "unrecognized names are not logged verbatim")
    assert.strictEqual(warnings[1][1].reasonCode, "HASH_NAME_UNSUPPORTED")
    assert.ok(!JSON.stringify(warnings).includes(privateHashName), "diagnostics never expose an unrecognized hash name")
    assert.strictEqual(diagnosticResponse.statusCode, 400)
    assert.deepStrictEqual(warnings[2][1].inputDiagnostics.fieldTypes, {
      payload: "object",
      amount: "number",
      userToken: "string",
      phone: "string",
      requestId: "string",
      requestType: "string",
      deviceId: "string",
      userCredential: "string",
    }, "rejection diagnostics include only allowlisted field names and types")
    assert.deepStrictEqual(warnings[2][1].inputDiagnostics.missingFields, [])
    assert.strictEqual(warnings[2][1].inputDiagnostics.unrecognizedFieldCount, 1)
    assert.deepStrictEqual(warnings[2][1].inputDiagnostics.mismatchReasons, ["unrecognized_fields", "amount_mismatch"])
    assert.ok(!JSON.stringify(warnings).includes(privatePayloadValue), "diagnostics never expose callback values")
    assert.ok(!JSON.stringify(warnings).includes(diagnosticHashString), "diagnostics never expose signed strings")
    assert.strictEqual(offerDiagnosticResponse.statusCode, 400)
    assert.deepStrictEqual(warnings[3][1].inputDiagnostics.fieldPresence, {
      amount: true,
      userToken: true,
      userDetail: true,
      offerKeys: false,
      skuId: false,
      skuAmount: false,
      skus: false,
      skusDetail: false,
      "userDetail.loggedInPhoneNumber": true,
      "userDetail.isConsented": true,
    })
    assert.deepStrictEqual(warnings[3][1].inputDiagnostics.fieldTypes, {
      payload: "object",
      amount: "number",
      userToken: "string",
      userDetail: "object",
      "userDetail.loggedInPhoneNumber": "string",
      "userDetail.isConsented": "boolean",
    })
    assert.deepStrictEqual(warnings[3][1].inputDiagnostics.missingFields, [])
    assert.strictEqual(warnings[3][1].inputDiagnostics.unrecognizedFieldCount, 0)
    assert.deepStrictEqual(warnings[3][1].inputDiagnostics.emptyFields, ["userDetail.loggedInPhoneNumber"])
    assert.strictEqual(warnings[3][1].inputDiagnostics.amountMatchesSession, true)
    assert.strictEqual(warnings[3][1].inputDiagnostics.userTokenMatchesSession, true)
    assert.strictEqual(warnings[3][1].inputDiagnostics.userCredentialMatchesSession, null)
    assert.strictEqual(warnings[3][1].inputDiagnostics.signingEnvelopeValid, true)
    assert.strictEqual(offerDiagnosticResponse.body.inputDiagnostics.signingEnvelopeValid, true)
    assert.ok(!JSON.stringify(warnings).includes(offerDiagnosticHashString), "offer diagnostics never expose the signed request envelope")
    assert.ok(!JSON.stringify(warnings).includes(emptyOfferPhone), "offer diagnostics never expose Vault phone values")
    assert.strictEqual(tokenlessOfferDiagnosticResponse.statusCode, 400)
    assert.deepStrictEqual(warnings[4][1].inputDiagnostics.missingFields, ["userToken"])
    assert.strictEqual(warnings[4][1].inputDiagnostics.fieldPresence.userToken, false)
    assert.strictEqual(warnings[4][1].inputDiagnostics.userTokenMatchesSession, null)
    assert.deepStrictEqual(warnings[4][1].inputDiagnostics.mismatchReasons, ["user_token_missing"])
    assert.ok(!JSON.stringify(warnings).includes(nonAmountOnlyTokenlessOfferHashString), "tokenless offer diagnostics never expose the signed request envelope")

    for (const [hashName, hashString] of [
      ["payment_source", paymentSourceHashString],
      ["payment_related_details_for_mobile_sdk", "testkey|payment_related_details_for_mobile_sdk|testkey:dealer1|"],
      ["vas_for_mobile_sdk", "testkey|vas_for_mobile_sdk|default|"],
      ["get_checkout_details", checkoutDetailsHashString],
      ["get_sdk_configuration", sdkConfigurationHashString],
      ["get_all_offer_details", allOffersSigningString],
      ["quickPayEvent", quickPaySigningString],
    ]) {
      const callbackResponse = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this },
        json(body) { this.body = body; return this },
      }
      await generateWalletTopupCheckoutProHash({
        params: { orderId: "WTOPHASH" }, dealer_id: "dealer1",
        body: { hashName, hashString, hashType: null },
      }, callbackResponse)
      assert.strictEqual(callbackResponse.statusCode, 200, `${hashName} callback is accepted for the owning pending session`)
      assert.ok(/^[0-9a-f]{128}$/.test(callbackResponse.body.hash), `${hashName} callback returns a SHA-512 hash`)
    }

    const foreignOwner = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      json(body) { this.body = body; return this },
    }
    await generateWalletTopupCheckoutProHash({
      params: { orderId: "WTOPHASH" }, dealer_id: "dealer2",
      body: { hashName: "validateVPA", hashString: "testkey|validateVPA|dealer@upi|" },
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
      body: { hashName: "validateVPA", hashString: "testkey|validateVPA|dealer@upi|" },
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
