/**
 * PayU client: booking Dynamic UPI QR (DBQR, S2S) and dealer wallet top-up
 * (hosted checkout).
 *
 * Flow for one payment attempt:
 *   POST {secure}/_payment                    pg=DBQR, bankcode=UPIDBQR, txn_s2s_flow=4
 *                                             → result.qrString (upi://pay?...)
 *   POST {info}/merchant/postservice.php      command=verify_payment  (authoritative status)
 *   POST {info}/merchant/postservice.php      command=cancel_qr_payment (retire a live QR)
 *
 * PayU returns the UPI intent string, not an image; it is rendered to a PNG
 * data URI here so the dealer app keeps receiving `qr_code` as before.
 *
 * Env: PAYU_KEY, PAYU_SALT, PAYU_ENV ("production" | anything else = test),
 *      PAYU_QR_EXPIRY_MINUTES (default 30),
 *      PAYU_CALLBACK_BASE_URL (default https://api.mrbikedoctor.com).
 */
const axios = require("axios")
const crypto = require("crypto")
const net = require("net")
const QRCode = require("qrcode")
const payuRequestGate = require("./payuMerchantRequestGate")

const PAYU_GATEWAY = "PAYU"
const PAYU_RESOURCE_DBQR = "PAYU_DBQR"
const verifyInFlight = new Map()
let verifyRequestCount = 0

const isProduction = () => String(process.env.PAYU_ENV || "").toLowerCase() === "production"

const getPaymentUrl = () =>
  isProduction() ? "https://secure.payu.in/_payment" : "https://test.payu.in/_payment"

const getPostServiceUrl = () =>
  isProduction()
    ? "https://info.payu.in/merchant/postservice.php?form=2"
    : "https://test.payu.in/merchant/postservice.php?form=2"

// Returns the merchant credentials, or null when PayU is not set up.
const getPayuConfig = () => {
  const key = String(process.env.PAYU_KEY || "").trim()
  const salt = String(process.env.PAYU_SALT || "").trim()
  if (!key || !salt) return null
  return { key, salt }
}

// Gateway callbacks are never derived from BACKEND_URL: that value has
// pointed at the retired .com host, which would send PayU callbacks nowhere.
const getCallbackBaseUrl = () =>
  (process.env.PAYU_CALLBACK_BASE_URL || "https://api.mrbikedoctor.com").replace(/\/+$/, "")

const getQrExpiryMinutes = () => {
  const configured = Number.parseInt(process.env.PAYU_QR_EXPIRY_MINUTES, 10)
  return Number.isFinite(configured) && configured > 0 ? configured : 30
}

const sha512 = (value) => crypto.createHash("sha512").update(value).digest("hex")

// PayU hashes the amount exactly as it was posted, so it is formatted once.
const formatAmount = (amount) => Number(amount).toFixed(2)

const paymentRequestHashString = ({ key }, p) =>
  [
    key,
    p.txnid,
    p.amount,
    p.productinfo,
    p.firstname,
    p.email,
    p.udf1 || "",
    p.udf2 || "",
    p.udf3 || "",
    p.udf4 || "",
    p.udf5 || "",
    "", "", "", "", "",
  ].join("|") + "|"

// sha512(key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||SALT)
const paymentRequestHash = (config, p) =>
  sha512(`${paymentRequestHashString(config, p)}${config.salt}`)

// CheckoutPro keeps merchant-salt hashing on the server. These static hashes
// are returned with one pending wallet order; the dynamic callback below is
// separately authenticated and scoped to that same order.
const buildCheckoutProParams = ({ fields, userId, production }) => {
  const config = getPayuConfig()
  if (!config) throw qrError("PayU is not configured", "PAYU_NOT_CONFIGURED")

  const userCredential = `${config.key}:${String(userId)}`
  const phoneDigits = String(fields.phone || "").replace(/\D/g, "")
  const phone = phoneDigits.slice(-10) || "9999999999"
  const additionalParam = {
    udf1: String(fields.udf1 || ""),
    udf2: String(fields.udf2 || ""),
    payment: paymentRequestHash(config, fields),
    payment_related_details_for_mobile_sdk: sha512(
      `${config.key}|payment_related_details_for_mobile_sdk|${userCredential}|${config.salt}`,
    ),
    vas_for_mobile_sdk: sha512(
      `${config.key}|vas_for_mobile_sdk|default|${config.salt}`,
    ),
  }

  return {
    key: config.key,
    transactionId: fields.txnid,
    amount: fields.amount,
    productInfo: fields.productinfo,
    firstName: fields.firstname,
    email: fields.email,
    phone,
    android_surl: fields.surl,
    android_furl: fields.furl,
    ios_surl: fields.surl,
    ios_furl: fields.furl,
    environment: production ? "0" : "1",
    userCredential,
    userToken: String(userId),
    additionalParam,
  }
}

const CHECKOUT_PRO_DYNAMIC_HASH_NAMES = new Set([
  "getBinInfo",
  "get_eligible_payment_options",
  "validateVPA",
  "get_checkout_details",
  // Official docs use the spaced alias; Android CheckoutPro 3.3.3 emits
  // lookup_api_hash from PayUCheckoutProConstants.CP_LOOKUP_API_HASH.
  "lookup api hash",
  "lookup_api_hash",
  "checkBalanceApiHash",
  "check_balance",
  // Names emitted directly by the installed Android CheckoutPro SDK when a
  // static hash is absent and it calls the merchant generateHash callback.
  "payment_source",
  "payment_related_details_for_mobile_sdk",
  "vas_for_mobile_sdk",
])

const checkoutProHashError = (message = "Invalid CheckoutPro hash request") =>
  qrError(message, "PAYU_HASH_INVALID")

const isPlainObject = value => value != null && typeof value === "object" && !Array.isArray(value)

const getCheckoutProHashSession = ({ payment, dealerId }, key) => {
  const fields = payment?.metadata?.payu_checkout_fields
  const storedDealerId = payment?.dealer_id == null ? "" : String(payment.dealer_id)
  const requestedDealerId = dealerId == null ? "" : String(dealerId)
  const amount = Number(payment?.orderAmount)
  if (
    !fields ||
    !isPlainObject(fields) ||
    !requestedDealerId ||
    storedDealerId !== requestedDealerId ||
    payment?.payment_type !== "WALLET_TOPUP" ||
    payment?.order_status !== "PENDING" ||
    payment?.metadata?.gateway !== PAYU_GATEWAY ||
    String(payment?.orderId || "") === "" ||
    String(fields.key || "") !== key ||
    String(fields.txnid || "") !== String(payment?.orderId || "") ||
    !Number.isFinite(amount) ||
    !Number.isFinite(Number(fields.amount)) ||
    Number(fields.amount).toFixed(2) !== amount.toFixed(2) ||
    String(fields.productinfo || "") !== "Wallet Topup" ||
    String(fields.udf1 || "") !== requestedDealerId
  ) {
    throw checkoutProHashError("Invalid CheckoutPro payment session")
  }
  return { fields, dealerId: requestedDealerId, payment }
}

const parseCommandHashString = (hashString, key, command) => {
  const prefix = `${key}|${command}|`
  if (!hashString.startsWith(prefix) || !hashString.endsWith("|")) return null
  return hashString.slice(prefix.length, -1)
}

const isValidVpa = value =>
  typeof value === "string" && /^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,64}$/.test(value)

const matchesCheckoutProHashSession = ({ hashName, hashString, session, key }) => {
  const { fields, dealerId, payment } = session
  const userCredential = `${key}:${dealerId}`
  const serverOwnedDynamicInputs = payment?.metadata?.payu_checkout_dynamic_hash_inputs;
  if (isPlainObject(serverOwnedDynamicInputs) && serverOwnedDynamicInputs[hashName]) {
    return serverOwnedDynamicInputs[hashName] === hashString
  }

  if (hashName === "payment_source") {
    return hashString === paymentRequestHashString({ key }, fields)
  }
  if (hashName === "payment_related_details_for_mobile_sdk") {
    return hashString === `${key}|payment_related_details_for_mobile_sdk|${userCredential}|`
  }
  if (hashName === "vas_for_mobile_sdk") {
    return hashString === `${key}|vas_for_mobile_sdk|default|`
  }

  const var1 = parseCommandHashString(hashString, key, hashName)
  if (var1 == null) return false
  if (hashName === "getBinInfo") {
    return /^(?:default|[0-9]{6})$/.test(var1)
  }
  if (hashName === "validateVPA") return isValidVpa(var1)

  if (hashName === "get_eligible_payment_options") {
    let params
    try {
      params = JSON.parse(var1)
    } catch (_) {
      return false
    }
    const phoneDigits = String(fields.phone || "").replace(/\D/g, "")
    const expected = {
      amount: String(fields.amount),
      txnid: String(fields.txnid),
      mobile_number: phoneDigits.slice(-10) || "9999999999",
      first_name: String(fields.firstname || ""),
      bankCode: "OLAM",
      email: String(fields.email || ""),
      last_name: "",
    }
    return isPlainObject(params) &&
      Object.keys(params).length === Object.keys(expected).length &&
      Object.entries(expected).every(([name, value]) => params[name] === value)
  }

  // Checkout details, balance checks, and MCP lookup have no input in this
  // top-up flow unless the server persisted that exact string above.
  return false
}

const calculateCheckoutProDynamicHash = ({ hashName, hashString, hashType, postSalt, salt }) => {
  if (hashType === "V2") {
    return crypto.createHmac("sha256", salt).update(hashString).digest("hex")
  }
  if (hashName === "lookup api hash" || hashName === "lookup_api_hash") {
    return crypto.createHmac("sha1", salt).update(hashString).digest("hex")
  }
  // CheckoutPro's callback string already includes its final pipe delimiter
  // where required; PayU specifies direct concatenation of salt and postSalt.
  return sha512(`${hashString}${salt}${postSalt || ""}`)
}

const generateCheckoutProDynamicHash = ({ hashName, hashString, hashType, postSalt, payment, dealerId }) => {
  const config = getPayuConfig()
  if (!config) throw qrError("PayU is not configured", "PAYU_NOT_CONFIGURED")
  if (!CHECKOUT_PRO_DYNAMIC_HASH_NAMES.has(hashName)) {
    throw qrError("Unsupported CheckoutPro hash request", "PAYU_HASH_UNSUPPORTED")
  }
  if (typeof hashString !== "string" || !hashString.length || hashString.length > 4096) {
    throw qrError("Invalid CheckoutPro hash request", "PAYU_HASH_INVALID")
  }
  // PayU can explicitly label the standard SHA-512 path as V1. Treating V1
  // as an unsupported type rejects normal CheckoutPro callbacks even though
  // its signing formula is the same as an omitted hashType.
  if (hashType != null && hashType !== "V1" && hashType !== "V2") {
    throw qrError("Unsupported CheckoutPro hash type", "PAYU_HASH_INVALID")
  }
  if (postSalt != null && (typeof postSalt !== "string" || postSalt.length > 256)) {
    throw qrError("Invalid CheckoutPro post-salt", "PAYU_HASH_INVALID")
  }

  const session = getCheckoutProHashSession({ payment, dealerId }, config.key)
  const expectedPostSalt = payment.metadata?.payu_checkout_post_salt
  if (postSalt != null && postSalt !== "" && postSalt !== String(expectedPostSalt || "")) {
    throw checkoutProHashError("CheckoutPro post-salt does not match payment session")
  }
  if (expectedPostSalt && postSalt !== expectedPostSalt) {
    throw checkoutProHashError("CheckoutPro post-salt does not match payment session")
  }
  if (!matchesCheckoutProHashSession({ hashName, hashString, session, key: config.key })) {
    throw checkoutProHashError("CheckoutPro hash does not match payment session")
  }
  return calculateCheckoutProDynamicHash({ hashName, hashString, hashType, postSalt, salt: config.salt })
}

// sha512(key|command|var1|salt)
const commandHash = ({ key, salt }, command, var1) => sha512(`${key}|${command}|${var1}|${salt}`)

// Reverse hash PayU sends on the callback:
// [additional_charges|]salt|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key
const expectedResponseHash = ({ key, salt }, body) => {
  const parts = [
    salt,
    body.status || "",
    "", "", "", "", "",
    body.udf5 || "",
    body.udf4 || "",
    body.udf3 || "",
    body.udf2 || "",
    body.udf1 || "",
    body.email || "",
    body.firstname || "",
    body.productinfo || "",
    body.amount || "",
    body.txnid || "",
    key,
  ]
  if (body.additional_charges || body.additionalCharges) {
    parts.unshift(body.additional_charges || body.additionalCharges)
  }
  return sha512(parts.join("|"))
}

const verifyResponseHash = (config, body) => {
  const received = String(body?.hash || "").toLowerCase()
  if (!/^[0-9a-f]{128}$/.test(received)) return false
  const expected = expectedResponseHash(config, body)
  return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(received, "hex"))
}

// One txnid per (booking, attempt). Deterministic so a retried request for
// the same attempt reuses the same id instead of minting a second payable.
// PayU caps txnid at 25 characters, so the booking id is hashed down.
const buildTxnId = (bookingId, attempt) =>
  `BDQ${crypto.createHash("sha256").update(`${bookingId}:${attempt}`).digest("hex").slice(0, 20).toUpperCase()}`

// PayU verify_payment `status` → local verdict. Anything not clearly
// terminal is treated as still payable.
const DEAD_STATUSES = ["failure", "failed", "cancelled", "usercancelled", "dropped", "bounced"]
const mapPayuStatus = (status) => {
  const value = String(status || "").toLowerCase()
  if (value === "success") return "SUCCESS"
  if (value === "not found") return "NOT_FOUND"
  if (DEAD_STATUSES.includes(value)) return "FAILED"
  return "PENDING"
}

const form = (fields) => new URLSearchParams(fields).toString()

const retryAfterMs = (headers = {}, now = Date.now()) => {
  const raw = typeof headers?.get === "function"
    ? headers.get("retry-after")
    : Object.entries(headers || {}).find(([key]) => key.toLowerCase() === "retry-after")?.[1]
  if (raw == null) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000)
  const date = Date.parse(String(raw))
  return Number.isFinite(date) && date > now ? date - now : null
}

const postForm = async (url, fields) => {
  // One Mongo-backed gate is shared by every backend process, PayU command,
  // webhook-triggered verification, and the pending-payment sweep.
  await payuRequestGate.acquirePayuRequestSlot()
  try {
    if (fields?.command === "verify_payment") {
      verifyRequestCount += 1
      if (process.env.NODE_ENV !== "production") {
        console.info("[EXTERNAL_API_METRIC]", JSON.stringify({ provider: "payu", operation: "verify_payment", count: verifyRequestCount }))
      }
    }
    const response = await axios.post(url, form(fields), {
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      timeout: 20000,
    })
    await payuRequestGate.notePayuRequestSuccess().catch((gateError) => {
      console.error("[PAYU] Could not reset merchant rate-limit counter", gateError.message)
    })
    return response
  } catch (error) {
    if (error?.response?.status === 429 || error?.status === 429 || error?.code === "PAYU_RATE_LIMITED") {
      const headerDelay = retryAfterMs(error.response?.headers) || Number(error.retryAfterMs) || 0
      let cooldownDelay = headerDelay
      if (error?.response?.status === 429) {
        try {
          cooldownDelay = await payuRequestGate.notePayuRateLimit(headerDelay)
        } catch (gateError) {
          // Keep this request classified as rate limited even if Mongo is
          // temporarily unavailable; other workers will fail closed at the
          // request gate if they cannot reserve a slot.
          console.error("[PAYU] Could not persist merchant cooldown", gateError.message)
        }
      }
      error.retryAfterMs = Math.max(headerDelay, Number(cooldownDelay) || 0, 60 * 1000)
      error.code = "PAYU_RATE_LIMITED"
      error.status = 429
    }
    throw error
  }
}

const upstreamMessage = (error) =>
  error.response?.data?.error ||
  error.response?.data?.message ||
  error.response?.data?.metaData?.message ||
  error.message

const qrError = (message, code = "PAYU_QR_UNAVAILABLE") => {
  const error = new Error(message)
  error.code = code
  return error
}

// Free text from PayU is trimmed, capped and stripped of anything that looks
// like an email or a phone/account number before it reaches logs or clients.
const sanitizeText = (value, max = 200) => {
  if (value == null || typeof value === "object") return null
  const text = String(value)
    .replace(/[^\s@]+@[^\s@]+/g, "<email>")
    .replace(/\d{8,}/g, "<number>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
  return text || null
}

/**
 * Diagnostic fields from a PayU _payment body (success or error HTTP status).
 * Never includes the hash, key, customer details or the raw body.
 */
const payuErrorDetails = (body) => {
  let data = body
  if (typeof data === "string") {
    try {
      data = JSON.parse(data)
    } catch {
      return { message: sanitizeText(data, 120) }
    }
  }
  if (!data || typeof data !== "object") return {}
  const meta = data.metaData && typeof data.metaData === "object" ? data.metaData : {}
  // Codes and reference ids are kept verbatim only when they look like ids.
  const code = (value, max) => (value != null && new RegExp(`^[A-Za-z0-9_.:-]{1,${max}}$`).test(String(value)) ? String(value) : null)
  return {
    errorCode: code(data.errorCode ?? meta.errorCode ?? (/^[A-Z]{1,3}\d{2,4}$/i.test(String(data.error || "")) ? data.error : null), 32),
    statusCode: code(meta.statusCode ?? data.statusCode, 32),
    referenceId: code(meta.referenceId ?? data.referenceId, 64),
    message: sanitizeText(meta.message ?? data.message ?? data.error_Message ?? data.errorMessage ?? data.error),
    payuStatus: sanitizeText(data.status, 32),
    txnStatus: sanitizeText(meta.txnStatus, 32),
    unmappedStatus: sanitizeText(meta.unmappedStatus, 32),
  }
}

const isE308 = (details) =>
  [details.errorCode, details.statusCode].some((code) => String(code || "").toUpperCase() === "E308")

const dbqrNotEnabledError = (details) => {
  const error = qrError(
    "PayU DBQR is not enabled for this merchant account (E308). Ask PayU to activate DBQR for the configured MID.",
    "PAYU_DBQR_NOT_ENABLED",
  )
  error.payu = details
  return error
}

/**
 * s2s_client_ip: an IPv4-mapped IPv6 address (::ffff:1.2.3.4, as Node
 * reports IPv4 peers on dual-stack sockets) becomes plain IPv4; genuine IPv6
 * is kept as-is. `type` is a non-identifying label for diagnostics.
 */
const normalizeClientIp = (value) => {
  const raw = String(value || "").trim()
  if (!raw) return { ip: null, type: "missing" }
  const mapped = raw.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i)
  const ip = mapped && net.isIPv4(mapped[1]) ? mapped[1] : raw
  const family = net.isIP(ip)
  if (!family) return { ip: null, type: "invalid" }
  let type = family === 4 ? "ipv4" : "ipv6"
  if (mapped) type = "ipv4_mapped"
  if (family === 4 && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(ip)) type += "_private"
  if (family === 6 && /^(::1$|f[cd]|fe[89ab])/i.test(ip)) type += "_private"
  return { ip, type }
}

/**
 * Create a Dynamic UPI QR. Returns { qrString, qrCode (PNG data URI),
 * paymentId, merchantVpa, expiresAt }.
 */
const createDynamicQr = async ({ txnid, amount, bookingId, dealerId, customer, clientIp, deviceInfo }) => {
  const config = getPayuConfig()
  if (!config) throw qrError("PayU is not configured", "PAYU_NOT_CONFIGURED")

  const backendUrl = getCallbackBaseUrl()
  const expirySeconds = getQrExpiryMinutes() * 60
  const clientIpInfo = normalizeClientIp(clientIp)
  const fields = {
    key: config.key,
    txnid,
    amount: formatAmount(amount),
    productinfo: "Bike Service Booking",
    firstname: (customer.name || "Customer").replace(/[^A-Za-z0-9 ]/g, "").slice(0, 60) || "Customer",
    email: customer.email || "customer@bikedoctor.com",
    phone: customer.phone || "9999999999",
    udf1: String(bookingId),
    udf2: dealerId ? String(dealerId) : "",
    surl: `${backendUrl}/bikedoctor/payu/webhook`,
    furl: `${backendUrl}/bikedoctor/payu/webhook`,
    pg: "DBQR",
    bankcode: "UPIDBQR",
    txn_s2s_flow: "4",
    s2s_client_ip: clientIpInfo.ip || "127.0.0.1",
    s2s_device_info: deviceInfo || "BikeDoctorDealerApp",
    expiry_time: String(expirySeconds),
  }
  fields.hash = paymentRequestHash(config, fields)

  let data
  try {
    const response = await postForm(getPaymentUrl(), fields)
    data = typeof response.data === "string" ? JSON.parse(response.data) : response.data || {}
  } catch (error) {
    const rateLimited = error?.code === "PAYU_RATE_LIMITED" || error?.response?.status === 429 || error?.status === 429
    const details = error.response ? payuErrorDetails(error.response.data) : {}
    const reason = details.message || sanitizeText(upstreamMessage(error)) || "unknown error"
    console.error("[PAYU_QR] Create QR failed", {
      txnid,
      status: error.response?.status,
      ...details,
      message: reason,
      clientIpType: clientIpInfo.type,
      deviceInfoPresent: Boolean(deviceInfo),
    })
    if (!rateLimited && isE308(details)) throw dbqrNotEnabledError(details)
    const codeSuffix = details.errorCode || details.statusCode
    const wrapped = qrError(
      `PayU could not create the UPI QR: ${reason}${codeSuffix ? ` (${codeSuffix})` : ""}${details.referenceId ? ` [ref ${details.referenceId}]` : ""}`,
      rateLimited ? "PAYU_RATE_LIMITED" : "PAYU_QR_UNAVAILABLE",
    )
    wrapped.payu = details
    if (rateLimited) {
      wrapped.status = 429
      wrapped.retryAfterMs = Number(error.retryAfterMs) || 60 * 1000
    }
    throw wrapped
  }

  const qrString = typeof data?.result?.qrString === "string" ? data.result.qrString.trim() : ""
  const txnStatus = String(data?.metaData?.txnStatus || data?.status || "").toLowerCase()
  if (!qrString.startsWith("upi://") || (txnStatus && txnStatus !== "pending")) {
    // Failures come either as metaData.message or as top-level
    // { status: "failed", error: "E308", message: "..." }.
    const details = payuErrorDetails(data)
    const reason = details.message
    const errorCode = details.errorCode || details.statusCode
    console.error("[PAYU_QR] Response carried no usable QR", {
      txnid,
      ...details,
      txnStatus,
      keys: Object.keys(data || {}),
      clientIpType: clientIpInfo.type,
      deviceInfoPresent: Boolean(deviceInfo),
    })
    if (isE308(details)) throw dbqrNotEnabledError(details)
    const notUsable = qrError(
      `PayU did not return a UPI QR${reason ? `: ${reason}` : ""}${errorCode ? ` (${errorCode})` : ""}${details.referenceId ? ` [ref ${details.referenceId}]` : ""}`,
    )
    notUsable.payu = details
    throw notUsable
  }

  // The amount inside the intent must be what we asked for.
  const intentAmount = new URL(qrString.replace(/^upi:\/\//, "https://upi/")).searchParams.get("am")
  if (intentAmount != null && Math.abs(Number(intentAmount) - Number(amount)) > 0.01) {
    throw qrError(`PayU QR amount ₹${intentAmount} does not match booking amount ₹${amount}`)
  }

  const qrCode = await QRCode.toDataURL(qrString, { width: 400, margin: 2, errorCorrectionLevel: "M" })
  return {
    qrString,
    qrCode,
    paymentId: data.result.paymentId != null ? String(data.result.paymentId) : null,
    merchantVpa: data.result.merchantVpa || null,
    expiresAt: new Date(Date.now() + expirySeconds * 1000),
  }
}

/**
 * Fields for a PayU hosted-checkout POST (wallet top-up). The client posts
 * them to `action`; the hash is a request hash and never reveals the salt.
 */
const buildCheckoutRequest = ({ txnid, amount, productinfo, customer, udf1 = "", udf2 = "", surl, furl }) => {
  const config = getPayuConfig()
  if (!config) throw qrError("PayU is not configured", "PAYU_NOT_CONFIGURED")
  const fields = {
    key: config.key,
    txnid,
    amount: formatAmount(amount),
    productinfo,
    firstname: (customer.name || "Dealer").replace(/[^A-Za-z0-9 ]/g, "").slice(0, 60) || "Dealer",
    email: customer.email || "dealer@mrbikedoctor.com",
    phone: customer.phone || "9999999999",
    udf1: String(udf1),
    udf2: String(udf2),
    surl,
    furl,
  }
  fields.hash = paymentRequestHash(config, fields)
  return { action: getPaymentUrl(), fields }
}

/**
 * verify_payment for one txnid. Returns the transaction_details row, or
 * { status: "not found" } when PayU has no record of it.
 */
const verifyPaymentFromGateway = async (txnid) => {
  const config = getPayuConfig()
  if (!config) throw qrError("PayU is not configured", "PAYU_NOT_CONFIGURED")
  const command = "verify_payment"
  const response = await postForm(getPostServiceUrl(), {
    key: config.key,
    command,
    var1: txnid,
    hash: commandHash(config, command, txnid),
  })
  const data = typeof response.data === "string" ? JSON.parse(response.data) : response.data || {}
  const details = data?.transaction_details?.[txnid]
  if (!details || String(details.status || "").toLowerCase() === "not found") {
    return { status: "not found" }
  }
  return details
}

// Coalesce same-process requests as a final guard; payuVerificationService
// provides the shared Mongo lease and cache across backend workers.
const verifyPayment = async (txnid) => {
  const key = String(txnid)
  const pending = verifyInFlight.get(key)
  if (pending) return pending
  const verification = verifyPaymentFromGateway(key)
  verifyInFlight.set(key, verification)
  try {
    return await verification
  } finally {
    if (verifyInFlight.get(key) === verification) verifyInFlight.delete(key)
  }
}

/**
 * cancel_qr_payment. Resolves when the QR is no longer payable (cancelled
 * now, or PayU has no in-progress transaction for it). Throws with
 * code PAYU_ALREADY_PAID if verification shows it was paid.
 */
const cancelQr = async (txnid, { verify = verifyPayment } = {}) => {
  const config = getPayuConfig()
  if (!config) throw qrError("PayU is not configured", "PAYU_NOT_CONFIGURED")
  const command = "cancel_qr_payment"
  const var1 = JSON.stringify({ transactionId: txnid, product_type: "DBQR" })

  let cancelled = false
  try {
    const response = await postForm(getPostServiceUrl(), {
      key: config.key,
      command,
      var1,
      hash: commandHash(config, command, var1),
    })
    const data = typeof response.data === "string" ? JSON.parse(response.data) : response.data || {}
    cancelled = String(data?.status || "").toLowerCase() === "success"
    if (!cancelled) {
      console.warn("[PAYU_QR] Cancel refused, verifying remote state", {
        txnid,
        errorCode: data?.errorCode,
        message: data?.message,
      })
    }
  } catch (error) {
    // Transport failure / 5xx is an outage — never assume the QR is dead.
    if (error.response?.status === 429) throw error
    if (!error.response || error.response.status >= 500) throw error
  }

  // Whatever cancel said, PayU's own verdict decides whether it is safe.
  const details = await verify(txnid)
  const verdict = mapPayuStatus(details.status)
  if (verdict === "SUCCESS") {
    const paid = new Error(`PayU transaction ${txnid} is already paid`)
    paid.code = "PAYU_ALREADY_PAID"
    throw paid
  }
  if (cancelled || verdict !== "PENDING") return
  throw new Error(`PayU did not cancel ${txnid} (status: ${details.status || "unknown"})`)
}

module.exports = {
  PAYU_GATEWAY,
  PAYU_RESOURCE_DBQR,
  getPayuConfig,
  getCallbackBaseUrl,
  buildCheckoutRequest,
  buildCheckoutProParams,
  CHECKOUT_PRO_DYNAMIC_HASH_NAMES,
  generateCheckoutProDynamicHash,
  getQrExpiryMinutes,
  formatAmount,
  buildTxnId,
  mapPayuStatus,
  retryAfterMs,
  postForm,
  paymentRequestHash,
  commandHash,
  expectedResponseHash,
  verifyResponseHash,
  createDynamicQr,
  normalizeClientIp,
  payuErrorDetails,
  verifyPayment,
  cancelQr,
}
