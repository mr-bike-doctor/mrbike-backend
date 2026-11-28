/**
 * helper/payuPendingSweep.js — re-verification of stale PENDING PayU rows.
 * Models and verifiers are stubbed; nothing touches PayU or a database.
 */
const assert = require("assert")
const Payment = require("../models/Payment")

process.env.PAYU_KEY = "testkey"
process.env.PAYU_SALT = "testsalt"
process.env.PAYU_ENV = "test"

const sweep = require("../helper/payuPendingSweep")
const { sweepStalePayuPayments, staleFilter, STALE_AFTER_MS, RECHECK_EVERY_MS, MAX_AGE_MS, BATCH_SIZE } = sweep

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
    assert.strictEqual(f.createdAt.$lte.getTime(), now.getTime() - STALE_AFTER_MS, "fresh rows left to the live poll")
    assert.strictEqual(f.createdAt.$gte.getTime(), now.getTime() - MAX_AGE_MS, "bounded look-back")
    const due = f.$or.find((clause) => clause["metadata.last_status_check"]?.$lte)
    assert.strictEqual(due["metadata.last_status_check"].$lte.getTime(), now.getTime() - RECHECK_EVERY_MS)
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
  assert.deepStrictEqual(summary, { checked: 3, paid: 2, errors: 1 }, "one failure does not stop the batch")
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
