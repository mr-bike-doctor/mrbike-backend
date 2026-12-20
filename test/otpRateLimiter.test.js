const assert = require("assert");
const Module = require("module");
const path = require("path");

const helperPath = path.resolve(__dirname, "../helper/otpRateLimiter.js");
const originalLoad = Module._load;
const documents = new Map();

function matchesValue(actual, expected) {
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime();
  if (expected && typeof expected === "object") {
    return Object.entries(expected).every(([operator, value]) => {
      if (operator === "$ne") return actual !== value;
      if (operator === "$lte") return actual != null && new Date(actual) <= new Date(value);
      if (operator === "$gt") return actual != null && Number(actual) > Number(value);
      return false;
    });
  }
  if (expected === null) return actual == null;
  return actual === expected;
}

function matches(document, filter = {}) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((part) => matches(document, part));
    if (key === "$expr") return document.requestCount + document.pendingCount < 3;
    return matchesValue(document[key], expected);
  });
}

const FakeOtpRequestLimit = {
  async updateOne(filter, update) {
    let document = documents.get(filter.phone);
    if (!document && update.$setOnInsert) {
      document = { ...update.$setOnInsert };
      documents.set(filter.phone, document);
      return { upsertedCount: 1 };
    }
    if (!document || !matches(document, filter)) return { matchedCount: 0 };
    if (Array.isArray(update)) throw new Error("Unexpected pipeline update in otp rate limiter test");
    Object.assign(document, update.$set || {});
    for (const [field, value] of Object.entries(update.$inc || {})) document[field] += value;
    return { matchedCount: 1 };
  },
  findOne(filter) {
    const document = documents.get(filter.phone);
    return document ? { lean: async () => ({ ...document }) } : { lean: async () => null };
  },
  async findOneAndUpdate(filter, update) {
    const document = documents.get(filter.phone);
    if (!document || !matches(document, filter)) return null;
    if (Array.isArray(update)) {
      const counters = update[0].$set;
      document.pendingCount = document.pendingCount - 1;
      document.requestCount += 1;
      if (document.requestCount >= 3) {
        document.lockedUntil = update[1].$set.lockedUntil.$cond[1];
        document.lockedAt = update[1].$set.lockedAt.$cond[1];
      }
      assert.ok(counters.pendingCount && counters.requestCount, "finalization updates both reservation counters");
    } else {
      for (const [field, value] of Object.entries(update.$inc || {})) document[field] += value;
      Object.assign(document, update.$set || {});
    }
    return { ...document };
  },
};

Module._load = function (request, parent, isMain) {
  if (parent?.filename === helperPath && request === "../models/otpRequestLimit") return FakeOtpRequestLimit;
  if (parent?.filename === helperPath && request === "./playStoreTestAccounts") {
    return { normalizePhone: (phone) => String(phone).startsWith("+") ? String(phone) : `+91${phone}` };
  }
  return originalLoad.call(this, request, parent, isMain);
};

async function run() {
  delete require.cache[helperPath];
  const limiter = require(helperPath);
  assert.strictEqual(limiter.OTP_SEND_LIMIT, 3);
  assert.strictEqual(limiter.OTP_LOCK_WINDOW_MS, 30 * 60 * 1000);

  const phone = "+919876543210";
  const reservations = await Promise.all(Array.from({ length: 5 }, () => limiter.reserveOtpRequest(phone)));
  assert.strictEqual(reservations.filter((reservation) => reservation.allowed).length, 3, "pending requests cannot exceed the three-request limit");
  const document = documents.get(phone);
  assert.strictEqual(document.pendingCount, 3);

  await Promise.all(Array.from({ length: 3 }, () => limiter.finalizeSuccessfulOtpRequest(phone)));
  const locked = documents.get(phone);
  assert.strictEqual(locked.requestCount, 3);
  assert.strictEqual(locked.pendingCount, 0);
  assert.strictEqual(locked.lockedUntil.getTime() - locked.lockedAt.getTime(), 30 * 60 * 1000);

  const retryDetails = limiter.getOtpLockRetryDetails(new Date(Date.now() + 121000));
  assert.match(retryDetails.message, /try again in 3 minutes/);
  assert.ok(retryDetails.retryAfterSeconds >= 120 && retryDetails.retryAfterSeconds <= 121);

  documents.clear();
  const migrationPhone = "+919876543211";
  const originalLockedAt = new Date(Date.now() - 10 * 60 * 1000);
  documents.set(migrationPhone, {
    phone: migrationPhone,
    requestCount: 3,
    pendingCount: 0,
    lockedAt: originalLockedAt,
    lockedUntil: new Date(originalLockedAt.getTime() + 6 * 60 * 60 * 1000),
  });
  const migrated = await limiter.reserveOtpRequest(migrationPhone);
  assert.strictEqual(migrated.allowed, false, "an active legacy lock remains active before its capped expiry");
  assert.strictEqual(migrated.lockedUntil.getTime(), originalLockedAt.getTime() + 30 * 60 * 1000, "legacy expiry is capped from the original lockedAt");

  documents.clear();
  const missingLockedAtPhone = "+919876543213";
  const inferredLockedAt = new Date(Date.now() - 10 * 60 * 1000);
  const legacyLockedUntil = new Date(inferredLockedAt.getTime() + 6 * 60 * 60 * 1000);
  documents.set(missingLockedAtPhone, {
    phone: missingLockedAtPhone,
    requestCount: 3,
    pendingCount: 0,
    lockedUntil: legacyLockedUntil,
  });
  const migratedWithoutLockedAt = await limiter.reserveOtpRequest(missingLockedAtPhone);
  assert.strictEqual(migratedWithoutLockedAt.allowed, false);
  assert.strictEqual(migratedWithoutLockedAt.lockedUntil.getTime(), inferredLockedAt.getTime() + 30 * 60 * 1000, "missing legacy lockedAt is reconstructed from the former six-hour expiry");
  assert.strictEqual(documents.get(missingLockedAtPhone).lockedAt.getTime(), inferredLockedAt.getTime());

  documents.clear();
  const expiredPhone = "+919876543212";
  const expiredLockedAt = new Date(Date.now() - 31 * 60 * 1000);
  documents.set(expiredPhone, {
    phone: expiredPhone,
    requestCount: 3,
    pendingCount: 0,
    lockedAt: expiredLockedAt,
    lockedUntil: new Date(expiredLockedAt.getTime() + 6 * 60 * 60 * 1000),
  });
  const afterExpiry = await limiter.reserveOtpRequest(expiredPhone);
  assert.strictEqual(afterExpiry.allowed, true, "a legacy lock is automatically cleared after its 30-minute cap");
  assert.strictEqual(documents.get(expiredPhone).requestCount, 0);
  assert.strictEqual(documents.get(expiredPhone).pendingCount, 1);

  console.log("otpRateLimiter tests passed (three-request cap, concurrency, 30-minute lock, legacy migration, countdown)");
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    delete require.cache[helperPath];
  });
