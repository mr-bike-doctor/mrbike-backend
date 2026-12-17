const assert = require("assert");
const Module = require("module");
const path = require("path");

const helperPath = path.resolve(__dirname, "../helper/diotp.js");
const challengePath = path.resolve(__dirname, "../models/authOtpChallenge.js");
const originalLoad = Module._load;
const savedEnv = {
  DIOTP_API_KEY: process.env.DIOTP_API_KEY,
  DIOTP_BASE_URL: process.env.DIOTP_BASE_URL,
  JWT_SECRET: process.env.JWT_SECRET,
};

const state = { documents: [], requests: [], verifyBehavior: "success", sendBehavior: "success", verifyGate: null };

function matchesValue(actual, expected) {
  if (expected && typeof expected === "object" && !(expected instanceof Date)) {
    return Object.entries(expected).every(([operator, value]) => {
      if (operator === "$exists") return value ? actual !== undefined : actual === undefined;
      if (operator === "$lte") return actual != null && new Date(actual) <= new Date(value);
      if (operator === "$lt") return actual != null && Number(actual) < Number(value);
      if (operator === "$gt") return actual != null && new Date(actual) > new Date(value);
      if (operator === "$ne") return actual !== value;
      return false;
    });
  }
  if (expected === null) return actual == null;
  return actual === expected;
}

function matches(document, query) {
  return Object.entries(query || {}).every(([key, expected]) => {
    if (key === "$and") return expected.every((part) => matches(document, part));
    if (key === "$or") return expected.some((part) => matches(document, part));
    return matchesValue(document[key], expected);
  });
}

function applyUpdate(document, update, inserting = false) {
  if (inserting) Object.assign(document, update.$setOnInsert || {});
  Object.assign(document, update.$set || {});
  for (const field of Object.keys(update.$unset || {})) delete document[field];
  for (const [field, increment] of Object.entries(update.$inc || {})) document[field] = (document[field] || 0) + increment;
  document.updatedAt = new Date();
}

const FakeChallenge = {
  async findOne(query) {
    return state.documents.find((document) => matches(document, query)) || null;
  },
  async findOneAndUpdate(query, update, options = {}) {
    let document = state.documents.find((candidate) => matches(candidate, query));
    let inserting = false;
    if (!document && options.upsert) {
      const duplicateIdentity = state.documents.some((candidate) =>
        candidate.phoneHash === query.phoneHash && candidate.role === query.role
          && candidate.accountId === query.accountId && candidate.purpose === query.purpose,
      );
      if (duplicateIdentity) {
        const error = new Error("duplicate key");
        error.code = 11000;
        throw error;
      }
      document = { _id: `challenge-${state.documents.length + 1}`, createdAt: new Date() };
      state.documents.push(document);
      inserting = true;
    }
    if (!document) return null;
    applyUpdate(document, update, inserting);
    if (document.attempts === undefined) document.attempts = 0;
    return document;
  },
  async updateOne(query, update) {
    const document = state.documents.find((candidate) => matches(candidate, query));
    if (!document) return { matchedCount: 0 };
    applyUpdate(document, update);
    return { matchedCount: 1 };
  },
};

const mockedAxios = async (config) => {
  state.requests.push(config);
  if (config.url.endsWith("/otp/send")) {
    if (state.sendBehavior === "timeout") throw new Error("mock timeout");
    return {
      status: 200,
      data: {
        request_id: "diotp-request-123",
        channel: "sms",
        expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      },
    };
  }
  if (state.verifyGate) await state.verifyGate;
  if (state.verifyBehavior === "invalid") {
    const error = new Error("invalid");
    error.response = { status: 400, data: { error: { code: "invalid_code", message: "not included in logs" } } };
    throw error;
  }
  if (state.verifyBehavior === "provider-error") {
    const error = new Error("provider failure");
    error.response = { status: 503, data: { error: { code: "sending_unavailable" } } };
    throw error;
  }
  return { status: 200, data: { request_id: "diotp-request-123", verified: true, verified_at: new Date().toISOString() } };
};

Module._load = function (request, parent, isMain) {
  if (parent?.filename === helperPath && request === "../models/authOtpChallenge") return FakeChallenge;
  if (parent?.filename === helperPath && request === "axios") return mockedAxios;
  if (parent?.filename === helperPath && request === "./otpRateLimiter") {
    return { getNormalizedPhone: (phone) => String(phone).trim().startsWith("+") ? String(phone).trim() : `+91${String(phone).trim()}` };
  }
  return originalLoad.call(this, request, parent, isMain);
};

function reset() {
  state.documents = [];
  state.requests = [];
  state.verifyBehavior = "success";
  state.sendBehavior = "success";
  state.verifyGate = null;
}

async function run() {
  process.env.DIOTP_API_KEY = "mock-diotp-api-key";
  process.env.DIOTP_BASE_URL = "https://api-diotp.diorbit.com/v1/";
  process.env.JWT_SECRET = "mock-jwt-secret-for-otp-tests";
  delete require.cache[helperPath];
  const { sendOtp, verifyOtp } = require(helperPath);

  reset();
  const sent = await sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-1", purpose: "login" });
  assert.deepStrictEqual(sent, { reused: false });
  const sendRequest = state.requests[0];
  assert.strictEqual(sendRequest.url, "https://api-diotp.diorbit.com/v1/otp/send");
  assert.strictEqual(sendRequest.headers.Authorization, "Bearer mock-diotp-api-key");
  assert.strictEqual(sendRequest.headers["Content-Type"], "application/json");
  assert.match(sendRequest.headers["Idempotency-Key"], /^[0-9a-f-]{36}$/i);
  assert.deepStrictEqual(sendRequest.data, {
    to: "9876543210",
    country_code: 91,
    channel: "sms",
    purpose: "login",
    digits: 4,
  });
  assert.strictEqual(state.documents[0].status, "pending");
  assert.strictEqual(state.documents[0].accountId, "customer-1");
  assert.strictEqual(state.documents[0].requestIdCiphertext.includes("diotp-request-123"), false);

  const idempotentRetry = await sendOtp({ phone: "+919876543210", role: "customer", accountId: "customer-1", purpose: "login" });
  assert.deepStrictEqual(idempotentRetry, { reused: true });
  assert.strictEqual(state.requests.length, 1, "same action must not send a duplicate SMS");

  const verified = await verifyOtp({ phone: "9876543210", role: "customer", accountId: "customer-1", purpose: "login", otp: "0123" });
  assert.deepStrictEqual(verified, { verified: true });
  const verifyRequest = state.requests[1];
  assert.strictEqual(verifyRequest.url, "https://api-diotp.diorbit.com/v1/otp/verify");
  assert.deepStrictEqual(verifyRequest.data, { request_id: "diotp-request-123", code: "0123" });
  assert.strictEqual(state.documents[0].status, "consumed");
  assert.deepStrictEqual(
    await verifyOtp({ phone: "9876543210", role: "customer", accountId: "customer-1", purpose: "login", otp: "0123" }),
    { verified: false },
    "consumed codes must not be replayable",
  );
  assert.strictEqual(state.requests.length, 2);

  reset();
  const concurrentSends = await Promise.allSettled([
    sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-concurrent", purpose: "login" }),
    sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-concurrent", purpose: "login" }),
  ]);
  assert.strictEqual(concurrentSends.filter((result) => result.status === "fulfilled").length, 1);
  assert.strictEqual(state.requests.filter((request) => request.url.endsWith("/otp/send")).length, 1, "concurrent initial sends must claim one challenge");

  reset();
  await sendOtp({ phone: "9876543210", role: "partner", accountId: "partner-1", purpose: "login" });
  state.verifyBehavior = "invalid";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await verifyOtp({ phone: "9876543210", role: "partner", accountId: "partner-1", purpose: "login", otp: "1111" });
    assert.deepStrictEqual(result, { verified: false });
  }
  assert.strictEqual(state.documents[0].status, "locked");
  const callsBeforeLimitCheck = state.requests.length;
  assert.deepStrictEqual(
    await verifyOtp({ phone: "9876543210", role: "partner", accountId: "partner-1", purpose: "login", otp: "1111" }),
    { verified: false },
  );
  assert.strictEqual(state.requests.length, callsBeforeLimitCheck, "locked challenges must not call DiOTP again");

  reset();
  await sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-2", purpose: "login" });
  state.verifyBehavior = "provider-error";
  await assert.rejects(
    verifyOtp({ phone: "9876543210", role: "customer", accountId: "customer-2", purpose: "login", otp: "1234" }),
    (error) => error.code === "OTP_PROVIDER_UNAVAILABLE" && !error.message.includes("provider failure"),
  );
  assert.strictEqual(state.documents[0].status, "expired", "unknown verification outcomes fail closed");

  reset();
  await sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-3", purpose: "login" });
  state.documents[0].expiresAt = new Date(Date.now() - 1000);
  const expiredCalls = state.requests.length;
  assert.deepStrictEqual(
    await verifyOtp({ phone: "9876543210", role: "customer", accountId: "customer-3", purpose: "login", otp: "0001" }),
    { verified: false },
  );
  assert.strictEqual(state.documents[0].status, "expired");
  assert.strictEqual(state.requests.length, expiredCalls, "locally expired challenges must not reach DiOTP");

  reset();
  await sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-4", purpose: "login" });
  const isolated = await verifyOtp({ phone: "9876543210", role: "partner", accountId: "customer-4", purpose: "login", otp: "0001" });
  assert.deepStrictEqual(isolated, { verified: false }, "role must be part of challenge ownership");
  assert.deepStrictEqual(
    await verifyOtp({ phone: "9876543210", role: "customer", accountId: "other-customer", purpose: "login", otp: "0001" }),
    { verified: false },
    "account id must be part of challenge ownership",
  );
  assert.deepStrictEqual(
    await verifyOtp({ phone: "9876543210", role: "customer", accountId: "customer-4", purpose: "signup", otp: "0001" }),
    { verified: false },
    "purpose must be part of challenge ownership",
  );
  assert.strictEqual(state.requests.length, 1);

  reset();
  state.sendBehavior = "timeout";
  await assert.rejects(
    sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-5", purpose: "login" }),
    (error) => error.code === "OTP_PROVIDER_UNAVAILABLE",
  );
  const firstSendKey = state.requests[0].headers["Idempotency-Key"];
  state.sendBehavior = "success";
  await sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-5", purpose: "login" });
  assert.strictEqual(state.requests[1].headers["Idempotency-Key"], firstSendKey, "ambiguous network retry must reuse DiOTP idempotency key");

  reset();
  await sendOtp({ phone: "9876543210", role: "customer", accountId: "customer-6", purpose: "login" });
  let releaseVerification;
  state.verifyGate = new Promise((resolve) => { releaseVerification = resolve; });
  const verificationInput = { phone: "9876543210", role: "customer", accountId: "customer-6", purpose: "login", otp: "0042" };
  const firstVerification = verifyOtp(verificationInput);
  await new Promise((resolve) => setImmediate(resolve));
  const concurrentVerification = await verifyOtp(verificationInput);
  assert.deepStrictEqual(concurrentVerification, { verified: false }, "concurrent verification must not call provider twice");
  releaseVerification();
  assert.deepStrictEqual(await firstVerification, { verified: true });
  assert.strictEqual(state.requests.length, 2, "only one provider verify call is allowed for a challenge");

  console.log("diotpAuth tests passed (mocked; no provider requests sent)");
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    delete require.cache[helperPath];
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
