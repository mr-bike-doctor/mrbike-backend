const crypto = require("crypto");
const path = require("path");
const axios = require("axios");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const AuthOtpChallenge = require("../models/authOtpChallenge");
const { getNormalizedPhone } = require("./otpRateLimiter");

const RESEND_COOLDOWN_MS = 30 * 1000;
const VERIFY_LOCK_MS = 60 * 1000;
const SEND_LOCK_MS = 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;

class OtpServiceError extends Error {
  constructor(message, code, statusCode = 503) {
    super(message);
    this.name = "OtpServiceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function getCryptoKey() {
  if (!process.env.JWT_SECRET) {
    throw new OtpServiceError("OTP service is not configured", "OTP_CONFIGURATION", 503);
  }
  return crypto.createHmac("sha256", process.env.JWT_SECRET).update("mrbike:diotp-challenge:v1").digest();
}

function getBaseUrl() {
  return (process.env.DIOTP_BASE_URL || "https://api-diotp.diorbit.com/v1").replace(/\/+$/, "");
}

function normalizeDiOtpPhone(phone) {
  const normalized = getNormalizedPhone(phone);
  const digits = normalized.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) {
    return { to: digits.slice(2), countryCode: 91 };
  }
  if (digits.length === 10) {
    return { to: digits, countryCode: 91 };
  }
  throw new OtpServiceError("A valid Indian mobile number is required", "OTP_INVALID_PHONE", 400);
}

function identityFor(phone, role, purpose, accountId) {
  if (!accountId) throw new OtpServiceError("OTP account context is unavailable", "OTP_CHALLENGE_UNAVAILABLE", 400);
  const normalized = getNormalizedPhone(phone);
  const phoneHash = crypto.createHmac("sha256", getCryptoKey()).update(`phone:${normalized}`).digest("hex");
  return { phoneHash, role, accountId: String(accountId), purpose };
}

function encryptRequestId(requestId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getCryptoKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(requestId, "utf8"), cipher.final()]);
  return {
    requestIdCiphertext: ciphertext.toString("base64"),
    requestIdIv: iv.toString("base64"),
    requestIdTag: cipher.getAuthTag().toString("base64"),
  };
}

function decryptRequestId(challenge) {
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      getCryptoKey(),
      Buffer.from(challenge.requestIdIv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(challenge.requestIdTag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(challenge.requestIdCiphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch (_error) {
    throw new OtpServiceError("OTP challenge is unavailable. Request a new code.", "OTP_CHALLENGE_UNAVAILABLE", 400);
  }
}

function clientIdempotencyHash(identity, clientKey) {
  if (typeof clientKey !== "string" || !clientKey || clientKey.length > 128) return null;
  return crypto.createHmac("sha256", getCryptoKey())
    .update(`client-send:${identity.phoneHash}:${identity.role}:${identity.accountId}:${identity.purpose}:${clientKey}`)
    .digest("hex");
}

function safeProviderError(error, endpoint) {
  const status = Number(error?.response?.status || error?.status || 0);
  const providerCode = error?.response?.data?.error?.code;
  const statusCode = status === 429 && providerCode !== "too_many_attempts"
    ? 429
    : endpoint === "/otp/verify" && status === 400 && providerCode === "invalid_code"
      ? 400
      : 503;
  const code = endpoint === "/otp/verify" && status === 400 && providerCode === "invalid_code"
    ? "OTP_INVALID_CODE"
    : status === 410 || providerCode === "expired"
      ? "OTP_EXPIRED"
    : providerCode === "already_verified"
      ? "OTP_ALREADY_USED"
      : (status === 429 || status === 400) && providerCode === "too_many_attempts"
        ? "OTP_ATTEMPTS_EXHAUSTED"
        : "OTP_PROVIDER_UNAVAILABLE";
  return new OtpServiceError(
    code === "OTP_INVALID_CODE" ? "Incorrect OTP" : statusCode === 429 ? "OTP request limit reached. Please try again later." : "OTP service is temporarily unavailable",
    code,
    statusCode,
  );
}

async function requestDiOtp(method, endpoint, body, idempotencyKey) {
  const apiKey = process.env.DIOTP_API_KEY;
  if (!apiKey) throw new OtpServiceError("OTP service is not configured", "OTP_CONFIGURATION", 503);

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

  try {
    return await axios({
      method,
      url: `${getBaseUrl()}${endpoint}`,
      headers,
      data: body,
      timeout: 10000,
    });
  } catch (error) {
    throw safeProviderError(error, endpoint);
  }
}

async function claimSend(identity, requestIdempotencyHash, now) {
  const current = await AuthOtpChallenge.findOne(identity);
  if (current) {
    if (current.sendLockUntil && new Date(current.sendLockUntil) > now) {
      throw new OtpServiceError("OTP request is already being processed", "OTP_SEND_IN_PROGRESS", 429);
    }

    if (current.status === "pending" && current.requestIdCiphertext) {
      const sameClientRequest = requestIdempotencyHash
        ? current.clientIdempotencyHash === requestIdempotencyHash
        : !current.clientIdempotencyHash && current.lastSentAt
          && now.getTime() - new Date(current.lastSentAt).getTime() < RESEND_COOLDOWN_MS;
      if (sameClientRequest) return { challenge: current, reused: true };
    }

    const recentAt = current.lastSentAt || (current.status === "sending" ? current.updatedAt : null);
    if (current.status === "pending" && recentAt && now.getTime() - new Date(recentAt).getTime() < RESEND_COOLDOWN_MS) {
      throw new OtpServiceError("Please wait before requesting another OTP", "OTP_RESEND_COOLDOWN", 429);
    }

    const lockToken = crypto.randomUUID();
    const retryAmbiguousSend = current.status === "send_unknown" || current.status === "sending";
    const providerIdempotencyKey = retryAmbiguousSend && current.providerIdempotencyKey
      ? current.providerIdempotencyKey
      : crypto.randomUUID();
    const claimQuery = {
      _id: current._id,
      status: current.status,
      $or: [{ sendLockUntil: null }, { sendLockUntil: { $exists: false } }, { sendLockUntil: { $lte: now } }],
    };
    if (!retryAmbiguousSend) {
      claimQuery.$and = [{
        $or: [
          { lastSentAt: null },
          { lastSentAt: { $exists: false } },
          { lastSentAt: { $lte: new Date(now.getTime() - RESEND_COOLDOWN_MS) } },
        ],
      }];
    }
    const updated = await AuthOtpChallenge.findOneAndUpdate(
      claimQuery,
      {
        $set: {
          status: "sending",
          providerIdempotencyKey,
          clientIdempotencyHash: requestIdempotencyHash,
          sendLockToken: lockToken,
          sendLockUntil: new Date(now.getTime() + SEND_LOCK_MS),
          attempts: 0,
          purgeAt: new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000),
        },
        $unset: {
          requestIdCiphertext: 1,
          requestIdIv: 1,
          requestIdTag: 1,
          verifyLockToken: 1,
          verifyLockUntil: 1,
          expiresAt: 1,
          consumedAt: 1,
        },
      },
      { new: true },
    );
    if (!updated) throw new OtpServiceError("Please wait before requesting another OTP", "OTP_RESEND_COOLDOWN", 429);
    return { challenge: updated, lockToken, providerIdempotencyKey, reused: false };
  }

  const lockToken = crypto.randomUUID();
  const providerIdempotencyKey = crypto.randomUUID();
  try {
    const created = await AuthOtpChallenge.findOneAndUpdate(
      { ...identity, status: { $exists: false } },
      {
        $setOnInsert: identity,
        $set: {
          status: "sending",
          providerIdempotencyKey,
          clientIdempotencyHash: requestIdempotencyHash,
          sendLockToken: lockToken,
          sendLockUntil: new Date(now.getTime() + SEND_LOCK_MS),
          attempts: 0,
          purgeAt: new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000),
        },
        $unset: { requestIdCiphertext: 1, requestIdIv: 1, requestIdTag: 1, expiresAt: 1, consumedAt: 1 },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
    return { challenge: created, lockToken, providerIdempotencyKey, reused: false };
  } catch (error) {
    if (error?.code === 11000) {
      throw new OtpServiceError("OTP request is already being processed", "OTP_SEND_IN_PROGRESS", 429);
    }
    throw error;
  }
}

async function sendOtp({ phone, role, purpose, accountId, idempotencyKey }) {
  const { to, countryCode } = normalizeDiOtpPhone(phone);
  const identity = identityFor(phone, role, purpose, accountId);
  const now = new Date();
  const requestIdempotencyHash = clientIdempotencyHash(identity, idempotencyKey);
  const claimed = await claimSend(identity, requestIdempotencyHash, now);
  if (claimed.reused) return { reused: true };

  try {
    const response = await requestDiOtp("POST", "/otp/send", {
      to,
      country_code: countryCode,
      channel: "sms",
      purpose,
      digits: 4,
    }, claimed.providerIdempotencyKey);
    const requestId = response?.data?.request_id;
    const expiresAt = new Date(response?.data?.expires_at);
    if (typeof requestId !== "string" || !requestId || Number.isNaN(expiresAt.getTime())) {
      await AuthOtpChallenge.updateOne(
        { _id: claimed.challenge._id, sendLockToken: claimed.lockToken },
        { $set: { status: "send_unknown" }, $unset: { sendLockToken: 1, sendLockUntil: 1 } },
      );
      throw new OtpServiceError("OTP service returned an invalid response", "OTP_PROVIDER_RESPONSE", 503);
    }
    const encryptedRequestId = encryptRequestId(requestId);
    const updated = await AuthOtpChallenge.findOneAndUpdate(
      { _id: claimed.challenge._id, sendLockToken: claimed.lockToken, status: "sending" },
      {
        $set: {
          ...encryptedRequestId,
          status: "pending",
          lastSentAt: now,
          expiresAt,
          attempts: 0,
          purgeAt: new Date(expiresAt.getTime() + 30 * 24 * 60 * 60 * 1000),
        },
        $unset: { sendLockToken: 1, sendLockUntil: 1 },
      },
      { new: true },
    );
    if (!updated) throw new OtpServiceError("OTP challenge could not be saved", "OTP_CHALLENGE_SAVE", 503);
    return { reused: false };
  } catch (error) {
    await AuthOtpChallenge.updateOne(
      { _id: claimed.challenge._id, sendLockToken: claimed.lockToken, status: "sending" },
      {
        $set: { status: error?.code === "OTP_PROVIDER_UNAVAILABLE" ? "send_unknown" : "send_failed" },
        $unset: { sendLockToken: 1, sendLockUntil: 1 },
      },
    ).catch(() => {});
    if (error instanceof OtpServiceError) throw error;
    throw new OtpServiceError("OTP service is temporarily unavailable", "OTP_PROVIDER_UNAVAILABLE", 503);
  }
}

async function claimVerification(identity, now) {
  const token = crypto.randomUUID();
  const challenge = await AuthOtpChallenge.findOneAndUpdate(
    {
      ...identity,
      status: "pending",
      expiresAt: { $gt: now },
      attempts: { $lt: MAX_VERIFY_ATTEMPTS },
      $or: [{ verifyLockUntil: null }, { verifyLockUntil: { $exists: false } }, { verifyLockUntil: { $lte: now } }],
    },
    {
      $inc: { attempts: 1 },
      $set: { verifyLockToken: token, verifyLockUntil: new Date(now.getTime() + VERIFY_LOCK_MS) },
    },
    { new: true },
  );
  if (challenge) return { challenge, token };

  const current = await AuthOtpChallenge.findOne(identity);
  if (!current || current.status === "consumed" || current.status !== "pending") return null;
  if (current.expiresAt && new Date(current.expiresAt) <= now) {
    await AuthOtpChallenge.updateOne({ _id: current._id, status: "pending" }, { $set: { status: "expired" } });
    return null;
  }
  if (current.attempts >= MAX_VERIFY_ATTEMPTS) {
    await AuthOtpChallenge.updateOne({ _id: current._id, status: "pending" }, { $set: { status: "locked" } });
    return null;
  }
  return null;
}

async function verifyOtp({ phone, role, purpose, accountId, otp }) {
  if (!/^\d{4}$/.test(String(otp))) return { verified: false };
  const identity = identityFor(phone, role, purpose, accountId);
  const claimed = await claimVerification(identity, new Date());
  if (!claimed) return { verified: false };

  const requestId = decryptRequestId(claimed.challenge);
  try {
    const response = await requestDiOtp("POST", "/otp/verify", {
      request_id: requestId,
      code: String(otp),
    });
    const verified = response?.status === 200
      && response?.data?.verified === true
      && response?.data?.request_id === requestId;
    if (!verified) {
      await AuthOtpChallenge.updateOne(
        { _id: claimed.challenge._id, status: "pending", verifyLockToken: claimed.token },
        {
          $set: { status: claimed.challenge.attempts >= MAX_VERIFY_ATTEMPTS ? "locked" : "pending" },
          $unset: { verifyLockToken: 1, verifyLockUntil: 1 },
        },
      );
      return { verified: false };
    }
    const consumed = await AuthOtpChallenge.findOneAndUpdate(
      { _id: claimed.challenge._id, status: "pending", verifyLockToken: claimed.token },
      {
        $set: { status: "consumed", consumedAt: new Date() },
        $unset: { verifyLockToken: 1, verifyLockUntil: 1 },
      },
      { new: true },
    );
    return { verified: Boolean(consumed) };
  } catch (error) {
    if (error?.code === "OTP_INVALID_CODE" || error?.code === "OTP_EXPIRED" || error?.code === "OTP_ATTEMPTS_EXHAUSTED" || error?.code === "OTP_ALREADY_USED") {
      const nextStatus = error.code === "OTP_EXPIRED"
        ? "expired"
        : error.code === "OTP_ALREADY_USED"
          ? "consumed"
          : error.code === "OTP_ATTEMPTS_EXHAUSTED" || claimed.challenge.attempts >= MAX_VERIFY_ATTEMPTS
          ? "locked"
          : "pending";
      await AuthOtpChallenge.updateOne(
        { _id: claimed.challenge._id, status: "pending", verifyLockToken: claimed.token },
        { $set: { status: nextStatus }, $unset: { verifyLockToken: 1, verifyLockUntil: 1 } },
      );
      return { verified: false };
    }
    // Unknown provider outcomes fail closed and require a fresh challenge.
    await AuthOtpChallenge.updateOne(
      { _id: claimed.challenge._id, status: "pending", verifyLockToken: claimed.token },
      { $set: { status: "expired" }, $unset: { verifyLockToken: 1, verifyLockUntil: 1 } },
    );
    throw error instanceof OtpServiceError
      ? error
      : new OtpServiceError("OTP service is temporarily unavailable", "OTP_PROVIDER_UNAVAILABLE", 503);
  }
}

module.exports = {
  sendOtp,
  verifyOtp,
  OtpServiceError,
  MAX_VERIFY_ATTEMPTS,
  RESEND_COOLDOWN_MS,
};
