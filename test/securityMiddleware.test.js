const assert = require("assert");
const validateRequest = require("../middlewares/requestValidation");
const { selectLimiter, limiters, paymentStatus, paymentWrite, paymentWebhook } = require("../middlewares/rateLimits");

function validate({ url = "/test", method = "GET", body = {}, query = {}, params = {} }) {
  let result = { next: false };
  const req = { originalUrl: url, method, body, query, params };
  const res = {
    status(code) { this.statusCode = code; return this; },
    json(payload) { result = { statusCode: this.statusCode, payload }; return this; },
  };
  validateRequest(req, res, () => { result = { next: true }; });
  return result;
}

assert.strictEqual(validate({ url: "/bikedoctor/userAuth/userLogin", method: "POST", body: { phone: "9876543210" } }).next, true);
assert.strictEqual(validate({ query: { page: "1", limit: "100" } }).next, true);
assert.strictEqual(validate({ query: { limit: "101" } }).statusCode, 400);
assert.strictEqual(validate({ params: { bookingId: "not-an-object-id" } }).statusCode, 400);
assert.strictEqual(validate({ body: { email: "invalid" } }).statusCode, 400);
assert.strictEqual(validate({ body: { otp: 1234, amount: "12.50", startDate: "2026-08-03" } }).next, true);
assert.strictEqual(validate({ query: { user_type: "4" } }).next, true);
assert.strictEqual(validate({ body: { user_type: 2 } }).next, true);
assert.strictEqual(validate({ query: { user_type: "customer" } }).next, true);
assert.strictEqual(validate({ query: { user_type: "5" } }).statusCode, 400);
assert.strictEqual(validate({ url: "/bikedoctor/userAuth/otpVerify", method: "POST", body: { phone: "9876543210" } }).statusCode, 400);

assert.strictEqual(selectLimiter({ path: "/bikedoctor/userAuth/otpVerify" }), limiters.otpVerify);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/payment/initiate" }), limiters.payment);
// PayU status polling has its own read budget; creating/cancelling QRs does not.
// Polling runs after participant authentication on its own actor-keyed limiter.
assert.strictEqual(selectLimiter({ path: "/bikedoctor/payu/status/BDQ123", method: "GET" }), null);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/cashfree/status/BDQ123", method: "GET" }), null);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/payu/status/BDQ123", method: "POST" }), limiters.payment);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/payu/generate-qr", method: "POST" }), null);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/payu/cancel/BDQ123", method: "DELETE" }), null);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/payment/createOrderForAdd", method: "POST" }), null);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/payment/wallet-topups/WTOP123/status", method: "GET" }), null);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/payu/webhook", method: "POST" }), null);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/customers/getReferralSummary" }), limiters.referral);
assert.strictEqual(selectLimiter({ path: "/bikedoctor/ticket/create/abc" }), limiters.support);

// Behaviour: payment status and initiation budgets are isolated per
// authenticated actor so shared shop/office IPs do not merge dealer traffic.
(async () => {
  const hit = (limiter, ip, actor, dealerId) =>
    new Promise((resolve) => {
      const req = { ip, auth: actor, dealer_id: dealerId, method: "GET", path: "/bikedoctor/payu/status/BDQ123", app: { get: () => 1 }, headers: {} };
      const res = {
        statusCode: 200,
        setHeader() {},
        set() { return this; },
        getHeader() {},
        status(code) { this.statusCode = code; return this; },
        json() { resolve(this.statusCode); return this; },
        send() { resolve(this.statusCode); return this; },
        on() {},
      };
      limiter(req, res, () => resolve(200));
    });

  for (let i = 1; i <= 450; i += 1) {
    assert.strictEqual(await hit(paymentStatus, "10.0.0.1", { role: "dealer", id: "dealer-1" }), 200, `status poll ${i} allowed`);
  }
  assert.strictEqual(await hit(paymentStatus, "10.0.0.1", { role: "dealer", id: "dealer-2" }), 200,
    "a second dealer behind the same IP has an independent budget");
  for (let i = 451; i <= 500; i += 1) {
    assert.strictEqual(await hit(paymentStatus, "10.0.0.1", { role: "dealer", id: "dealer-1" }), 200,
      `dealer budget request ${i} allowed`);
  }
  assert.strictEqual(await hit(paymentStatus, "10.0.0.1", { role: "dealer", id: "dealer-1" }), 429,
    "the same dealer is throttled after its own budget");
  for (let i = 1; i <= 60; i += 1) {
    assert.strictEqual(await hit(paymentWrite, "10.0.0.2", null, "dealer-1"), 200, `dealer payment write ${i} allowed`);
  }
  assert.strictEqual(await hit(paymentWrite, "10.0.0.2", null, "dealer-2"), 200,
    "another dealer behind the same IP has an independent payment-write budget");
  assert.strictEqual(await hit(paymentWrite, "10.0.0.2", null, "dealer-1"), 429,
    "payment writes are still bounded per dealer");

  console.log("Security middleware tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
