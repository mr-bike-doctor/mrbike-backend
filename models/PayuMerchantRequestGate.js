const mongoose = require("mongoose")

const payuMerchantRequestGateSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    nextRequestAt: { type: Date, default: null },
    cooldownUntil: { type: Date, default: null },
    consecutiveRateLimits: { type: Number, default: 0 },
    lastRateLimitedAt: { type: Date, default: null },
  },
  { versionKey: false, collection: "payu_merchant_request_gates" },
)

module.exports = mongoose.model("PayuMerchantRequestGate", payuMerchantRequestGateSchema)
