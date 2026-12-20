const assert = require("assert");
const Module = require("module");
const path = require("path");

const userControllerPath = path.resolve(__dirname, "../controller/userAuthController.js");
const dealerControllerPath = path.resolve(__dirname, "../controller/dealerAuth.js");
const originalLoad = Module._load;
const sent = [];
const verified = [];
const customerRows = new Map();
const dealerRows = new Map();
let verificationResult = true;
let sendResult = { reused: false };
let limiterFinalized = 0;
let limiterReleased = 0;
let limiterReservation = { allowed: true };

class FakeCustomer {
  constructor(values) {
    Object.assign(this, values);
    this._id = this._id || "customer-test-id";
    this.isNew = true;
  }
  async save() {
    customerRows.set(this.phone, this);
    this.isNew = false;
    return this;
  }
  static async findOne(filter) {
    return customerRows.get(filter.phone) || null;
  }
}

class FakeDealer {
  constructor(values) {
    Object.assign(this, values);
    this._id = this._id || "partner-test-id";
    this.isNew = true;
  }
  async save() {
    dealerRows.set(this.phone, this);
    this.isNew = false;
    return this;
  }
  static async findOne(filter) {
    return dealerRows.get(filter.phone) || null;
  }
  static async updateOne() {
    return { acknowledged: true };
  }
}

const fakeLimiter = {
  async reserveOtpRequest() { return limiterReservation; },
  async finalizeSuccessfulOtpRequest() { limiterFinalized += 1; },
  async releaseOtpReservation() { limiterReleased += 1; },
  getOtpLockRetryDetails(lockedUntil) {
    const retryAfterSeconds = Math.max(0, Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 1000));
    const retryAfterMinutes = Math.ceil(retryAfterSeconds / 60);
    return {
      message: `OTP request limit reached. Please try again in ${retryAfterMinutes} minutes.`,
      lockedUntil,
      retryAfterSeconds,
    };
  },
  getNormalizedPhone(phone) { return String(phone).trim().startsWith("+") ? String(phone).trim() : `+91${String(phone).trim()}`; },
};

function respond() {
  return {
    statusCode: 200,
    body: null,
    cookies: [],
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    cookie(...args) { this.cookies.push(args); return this; },
    json(body) { this.body = body; return this; },
  };
}

Module._load = function (request, parent, isMain) {
  if (parent?.filename === userControllerPath) {
    if (request === "../models/customer_model") return FakeCustomer;
    if (request === "../helper/validation") return { generateUserToken: () => "customer-test-jwt" };
    if (request === "../utils/referralCodeGenerator") return { generateUniqueReferralCode: async () => "TESTREF" };
    if (request === "../helper/otpRateLimiter") return fakeLimiter;
    if (request === "../helper/diotp") return {
      async sendOtp(input) { sent.push(input); return sendResult; },
      async verifyOtp(input) { verified.push(input); return { verified: verificationResult }; },
    };
  }
  if (parent?.filename === dealerControllerPath) {
    if (request === "../helper/validation") return { generateUserToken: () => "partner-test-jwt" };
    if (request === "../models/dealerModel") return FakeDealer;
    if (request === "../models/admin_model") return {};
    if (request === "../helper/dealerStatus") return { getDealerStatus: () => "pending" };
    if (request === "../helper/dealerServiceRadius") return {
      DEFAULT_SERVICE_RADIUS_KM: 20,
      MIN_SERVICE_RADIUS_KM: 1,
      MAX_SERVICE_RADIUS_KM: 100,
      getDealerServiceRadiusKm: () => 20,
      parseServiceRadiusKm: (value) => Number(value),
    };
    if (request === "../helper/dealerDocumentStatus") return { buildVerificationStatus: () => ({ overallStatus: "pending", documents: [] }) };
    if (request === "../helper/pushNotification") return { sendBookingNotification: async () => {} };
    if (request === "../helper/dealerActivityLog") return { logDealerActivity: async () => {} };
    if (request === "../models/Notification") return {};
    if (request === "../helper/helper") return { sendemails: async () => {} };
    if (request === "../helper/otpRateLimiter") return fakeLimiter;
    if (request === "../helper/diotp") return {
      async sendOtp(input) { sent.push(input); return sendResult; },
      async verifyOtp(input) { verified.push(input); return { verified: verificationResult }; },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

async function run() {
  process.env.JWT_SECRET = "controller-test-secret";
  delete require.cache[userControllerPath];
  delete require.cache[dealerControllerPath];
  const customerAuth = require(userControllerPath);
  const partnerAuth = require(dealerControllerPath);

  const customerSend = respond();
  await customerAuth.userLogin({ body: { phone: "9876543210", device_token: "customer-device" }, headers: {} }, customerSend);
  assert.strictEqual(customerSend.statusCode, 201);
  assert.deepStrictEqual(customerSend.body, {
    success: true,
    message: "OTP sent to your mobile.",
    user: { phone: "9876543210", isVerified: false },
  });
  assert.deepStrictEqual(sent[0], {
    phone: "+919876543210",
    role: "customer",
    accountId: "customer-test-id",
    purpose: "login",
    idempotencyKey: undefined,
  });

  const customerResend = respond();
  await customerAuth.resendOtp({ body: { phone: "9876543210" }, headers: {} }, customerResend);
  assert.strictEqual(customerResend.statusCode, 200);
  assert.deepStrictEqual(customerResend.body, { success: true, message: "OTP sent successfully" });

  verificationResult = true;
  const customerVerify = respond();
  await customerAuth.otpVerify({ body: { phone: "9876543210", otp: "0123" }, headers: {} }, customerVerify);
  assert.strictEqual(customerVerify.statusCode, 200);
  assert.strictEqual(customerVerify.body.token, "customer-test-jwt");
  assert.strictEqual(customerVerify.body.user_id, "customer-test-id");
  assert.strictEqual(verified[0].purpose, "login");
  assert.strictEqual(verified[0].role, "customer");
  assert.strictEqual(verified[0].accountId, "customer-test-id");

  sendResult = { reused: false };
  const partnerSignin = respond();
  await partnerAuth.usersignin({ body: { phone: "9123456780", device_token: "partner-device" }, headers: {} }, partnerSignin);
  assert.strictEqual(partnerSignin.statusCode, 200);
  assert.deepStrictEqual(partnerSignin.body.data, {
    phone: "9123456780",
    isVerify: false,
    isDoc: false,
    isProfile: false,
  });
  assert.strictEqual(sent[sent.length - 1].role, "partner");
  assert.strictEqual(sent[sent.length - 1].purpose, "login");
  assert.strictEqual(sent[sent.length - 1].accountId, "partner-test-id");

  const partner = dealerRows.get("9123456780");
  const partnerVerify = respond();
  await partnerAuth.verifyOTP({ body: { phone: "9123456780", otp: "654321" }, headers: {} }, partnerVerify);
  assert.strictEqual(partnerVerify.statusCode, 200);
  assert.strictEqual(partnerVerify.body.data.dealer_id, partner._id);
  assert.strictEqual(partnerVerify.body.data.token, "partner-test-jwt");
  assert.strictEqual(verified[verified.length - 1].role, "partner");
  assert.strictEqual(verified[verified.length - 1].purpose, "login");
  assert.strictEqual(verified[verified.length - 1].accountId, "partner-test-id");

  verificationResult = false;
  const rejected = respond();
  await partnerAuth.verifyOTP({ body: { phone: "9123456780", otp: "000000" }, headers: {} }, rejected);
  assert.strictEqual(rejected.statusCode, 401);
  assert.deepStrictEqual(rejected.body, { success: false, message: "Incorrect OTP" });

  assert.ok(limiterFinalized >= 3, "customer and partner send calls retain the existing limiter accounting");
  assert.strictEqual(limiterReleased, 0);

  limiterReservation = { allowed: false, lockedUntil: new Date(Date.now() + 180000) };
  const blockedCustomerLogin = respond();
  await customerAuth.userLogin({ body: { phone: "9876543211" }, headers: {} }, blockedCustomerLogin);
  assert.strictEqual(blockedCustomerLogin.statusCode, 429);
  assert.match(blockedCustomerLogin.body.message, /try again in 3 minutes/);
  assert.ok(blockedCustomerLogin.body.retryAfterSeconds >= 179 && blockedCustomerLogin.body.retryAfterSeconds <= 180);
  assert.strictEqual(blockedCustomerLogin.headers["Retry-After"], String(blockedCustomerLogin.body.retryAfterSeconds));

  const blockedCustomerResend = respond();
  await customerAuth.resendOtp({ body: { phone: "9876543210" }, headers: {} }, blockedCustomerResend);
  assert.strictEqual(blockedCustomerResend.statusCode, 429, "customer resend uses the shared countdown response");
  assert.ok(blockedCustomerResend.body.retryAfterSeconds > 0);

  const blockedPartnerLogin = respond();
  await partnerAuth.usersignin({ body: { phone: "9123456781" }, headers: {} }, blockedPartnerLogin);
  assert.strictEqual(blockedPartnerLogin.statusCode, 429, "partner login uses the shared countdown response");
  assert.ok(blockedPartnerLogin.body.retryAfterSeconds > 0);
  console.log("authDiOtpControllers tests passed (customer and partner contracts; mocked provider)");
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    delete require.cache[userControllerPath];
    delete require.cache[dealerControllerPath];
  });
