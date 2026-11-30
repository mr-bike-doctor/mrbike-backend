/**
 * helper/payuPendingSweep.js — re-verification of stale PENDING PayU rows.
 * Models and verifiers are stubbed; nothing touches PayU or a database.
 */
const assert = require("assert")
const Payment = require("../models/Payment")

process.env.PAYU_KEY = "testkey"
process.env.PAYU_SALT = "testsalt"
process.env.PAYU_ENV = "test"

const PayuMerchantRequestGate = require("../models/PayuMerchantRequestGate")
// No merchant cooldown by default; individual cases override this.
let gateState = null
PayuMerchantRequestGate.findById = () => ({ lean: async () => gateState })

const sweep = require("../helper/payuPendingSweep")
const { sweepStalePayuPayments, staleFilter, STALE_AFTER_MS, RECHECK_EVERY_MS, MAX_AGE_MS, OLD_PENDING_RECHECK_EVERY_MS, BATCH_SIZE } = sweep

const query = (value) => {
  const q = { sort: () => q, limit: (n) => { q.limitValue = n; return q }, select: () => q, lean: () => q }
  q.then = (resolve, reject) => Promise.resolve(value).then(resolve, reject)
  return q
}

const run = async () => {
  const now = new Date("2026-11-22T10:00:00Z")

  // ── Filter: only stale, recent, due PayU QR / top-up rows ─────────────────
  {
    const f = staleFilter(now)
    assert.strictEqual(f.order_status, "PENDING")
    assert.strictEqual(f["metadata.gateway"], "PAYU")
    assert.deepStrictEqual(f.payment_type, { $in: ["UPI_QR", "WALLET_TOPUP"] })
    assert.strictEqual(f.createdAt.$lte.getTime(), now.getTime() - STALE_AFTER_MS, "fresh rows left to local status reads")
    const ageBuckets = f.$and[0].$or
    assert.strictEqual(ageBuckets[0].$and[0].createdAt.$gt.getTime(), now.getTime() - MAX_AGE_MS)
    assert.strictEqual(ageBuckets[1].$and[0].createdAt.$lte.getTime(), now.getTime() - MAX_AGE_MS, "older unresolved rows remain eligible")
    assert.strictEqual(ageBuckets[0].$and[1].$or[2]["metadata.last_status_check"].$lte.getTime(), now.getTime() - RECHECK_EVERY_MS)
    assert.strictEqual(ageBuckets[1].$and[1].$or[2]["metadata.last_status_check"].$lte.getTime(), now.getTime() - OLD_PENDING_RECHECK_EVERY_MS)
  }

  // ── Routing, claiming and error isolation ─────────────────────────────────
  const docs = {
    qr: { _id: "qr", orderId: "BDQ1", payment_type: "UPI_QR" },
    topup: { _id: "topup", orderId: "WTOP1", payment_type: "WALLET_TOPUP" },
    raced: { _id: "raced", orderId: "BDQ2", payment_type: "UPI_QR" },
    broken: { _id: "broken", orderId: "BDQ3", payment_type: "UPI_QR" },
  }
  let findQuery = null
  Payment.find = (filter) => { findQuery = query(Object.keys(docs).map((_id) => ({ _id }))); findQuery.filter = filter; return findQuery }
  const claims = []
  // "raced" was claimed by another worker first.
  Payment.findOneAndUpdate = async (filter, update) => {
    claims.push({ filter, update })
    return filter._id === "raced" ? null : docs[filter._id]
  }

  const calls = { reconcile: [], verify: [], finalize: [] }
  const deps = {
    reconcilePayuPayment: async (payment, io) => {
      calls.reconcile.push({ id: payment._id, io })
      if (payment._id === "broken") throw new Error("PayU timeout")
      return { state: "PAID", isPaid: true }
    },
    verifyAndRecordWalletTopup: async (payment) => { calls.verify.push(payment._id); return { status: "SUCCESS" } },
    finalizeWalletTopup: async (id) => { calls.finalize.push(id) },
  }
  const io = { marker: true }
  const summary = await sweepStalePayuPayments({ io, now, deps })

  assert.strictEqual(findQuery.limitValue, BATCH_SIZE, "batch is bounded")
  assert.deepStrictEqual(calls.reconcile.map((c) => c.id), ["qr", "broken"], "QR rows use reconcilePayuPayment; raced row skipped")
  assert.ok(calls.reconcile.every((c) => c.io === io), "socket server passed through")
  assert.deepStrictEqual(calls.verify, ["topup"], "top-ups use verifyAndRecordWalletTopup")
  assert.deepStrictEqual(calls.finalize, ["topup"], "a verified top-up is credited through finalizeWalletTopup")
  assert.deepStrictEqual(summary, { checked: 3, paid: 2, errors: 1, rateLimited: false }, "one transient failure does not stop the batch")
  for (const claim of claims) {
    assert.strictEqual(claim.filter.order_status, "PENDING", "claim re-checks the row is still pending")
    assert.strictEqual(claim.update.$set["metadata.last_status_check"], now, "claim moves the recheck clock")
  }

  // ── Top-up that PayU does not report as paid is not credited ──────────────
  {
    calls.finalize = []
    Payment.find = () => query([{ _id: "topup" }])
    Payment.findOneAndUpdate = async () => docs.topup
    await sweepStalePayuPayments({ now, deps: { ...deps, verifyAndRecordWalletTopup: async () => ({ status: "PENDING" }) } })
    assert.deepStrictEqual(calls.finalize, [], "no credit without a verified SUCCESS")
  }

  // ── A missed webhook is recovered by bounded background reconciliation ──
  {
    let remoteReconciliations = 0
    Payment.find = () => query([{ _id: "missed-webhook" }])
    Payment.findOneAndUpdate = async () => ({ _id: "missed-webhook", orderId: "BDQ-MISSED", payment_type: "UPI_QR", order_status: "PENDING" })
    const recovered = await sweepStalePayuPayments({
      now,
      deps: {
        reconcilePayuPayment: async () => { remoteReconciliations += 1; return { state: "PAID", isPaid: true } },
        verifyAndRecordWalletTopup: async () => ({ status: "PENDING" }),
        finalizeWalletTopup: async () => {},
      },
    })
    assert.strictEqual(remoteReconciliations, 1, "sweep reconciles a pending payment with no webhook")
    assert.strictEqual(recovered.paid, 1)
  }

  // ── HTTP 429 interrupts the current batch and keeps remaining rows intact ─
  {
    const candidates = [{ _id: "limited-1" }, { _id: "limited-2" }, { _id: "limited-3" }]
    const requests = []
    Payment.find = () => query(candidates)
    Payment.findOneAndUpdate = async (filter) => ({
      _id: filter._id,
      orderId: `ORDER-${filter._id}`,
      payment_type: "UPI_QR",
      order_status: "PENDING",
    })
    const limited = await sweepStalePayuPayments({
      now,
      deps: {
        reconcilePayuPayment: async (payment) => {
          requests.push(payment.orderId)
          const error = new Error("PayU rate limited")
          error.code = "PAYU_RATE_LIMITED"
          error.status = 429
          error.retryAfterMs = 120000
          throw error
        },
        verifyAndRecordWalletTopup: async () => ({ status: "PENDING" }),
        finalizeWalletTopup: async () => {},
      },
    })
    assert.deepStrictEqual(requests, ["ORDER-limited-1"], "no further PayU request after the first 429")
    assert.deepStrictEqual(limited, { checked: 1, paid: 0, errors: 1, rateLimited: true })
    const previousUnboundedRequestCount = candidates.length
    assert.strictEqual(previousUnboundedRequestCount, 3)
    assert.strictEqual(requests.length, 1)
    console.log(`[PAYU_CONTROLLED_COUNTS] sweep verify requests: before=${previousUnboundedRequestCount}, after=${requests.length}`)
  }

  // ── Shared merchant cooldown active: no row is claimed, PayU untouched ────
  {
    let touched = false
    Payment.find = () => { touched = true; return query([{ _id: "x" }]) }
    Payment.findOneAndUpdate = async () => { touched = true; return null }
    gateState = { cooldownUntil: new Date(Date.now() + 90000) }
    const result = await sweepStalePayuPayments({ now, deps })
    assert.strictEqual(result.skipped, "payu_cooldown")
    assert.ok(result.retryAfterMs > 0 && result.retryAfterMs <= 90000)
    assert.strictEqual(touched, false, "no candidate read or claim during PayU cooldown")
    gateState = { cooldownUntil: new Date(Date.now() - 1000) }
    Payment.find = () => query([])
    assert.deepStrictEqual(await sweepStalePayuPayments({ now, deps }), { checked: 0, paid: 0, errors: 0, rateLimited: false }, "expired cooldown resumes sweeping")
    gateState = null
  }

  // ── Switched off / unconfigured: no work at all ───────────────────────────
  {
    let touched = false
    Payment.find = () => { touched = true; return query([]) }
    process.env.PAYU_PENDING_SWEEP_ENABLED = "false"
    assert.deepStrictEqual(await sweepStalePayuPayments({ now, deps }), { skipped: "disabled" })
    delete process.env.PAYU_PENDING_SWEEP_ENABLED
    const key = process.env.PAYU_KEY
    process.env.PAYU_KEY = ""
    assert.deepStrictEqual(await sweepStalePayuPayments({ now, deps }), { skipped: "payu_not_configured" })
    process.env.PAYU_KEY = key
    assert.strictEqual(touched, false, "no database read when skipped")
  }

  console.log("payuPendingSweep.test.js: all assertions passed")
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
