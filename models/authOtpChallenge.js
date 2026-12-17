const mongoose = require("mongoose");

const authOtpChallengeSchema = new mongoose.Schema(
  {
    phoneHash: { type: String, required: true },
    role: { type: String, required: true, enum: ["customer", "partner"] },
    accountId: { type: String, required: true },
    purpose: { type: String, required: true },
    status: {
      type: String,
      required: true,
      enum: ["sending", "pending", "send_failed", "send_unknown", "consumed", "locked", "expired"],
      default: "sending",
    },
    // DiOTP request ids are encrypted at rest; the OTP itself is never stored.
    requestIdCiphertext: { type: String, default: null },
    requestIdIv: { type: String, default: null },
    requestIdTag: { type: String, default: null },
    // This UUID is not a credential; keeping it lets ambiguous transport
    // retries reuse DiOTP's idempotency key without charging twice.
    providerIdempotencyKey: { type: String, default: null },
    clientIdempotencyHash: { type: String, default: null },
    sendLockToken: { type: String, default: null },
    sendLockUntil: { type: Date, default: null },
    verifyLockToken: { type: String, default: null },
    verifyLockUntil: { type: Date, default: null },
    lastSentAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    purgeAt: { type: Date, required: true },
    attempts: { type: Number, default: 0, min: 0 },
    consumedAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);

authOtpChallengeSchema.index({ phoneHash: 1, role: 1, accountId: 1, purpose: 1 }, { unique: true });
authOtpChallengeSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("AuthOtpChallenge", authOtpChallengeSchema);
