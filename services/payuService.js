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

// CheckoutPro's environment must come from the exact PayU action URL, and the
// action must agree with this server's configured merchant environment. This
// also validates saved checkout URLs before a retry can reuse them.
const getCheckoutProEnvironment = (action) => {
  const rawAction = typeof action === "string" ? action : ""
  let parsed
  try {
    if (!rawAction || rawAction !== rawAction.trim()) throw new Error("invalid URL")
    parsed = new URL(rawAction)
  } catch (_) {
    throw qrError("Unsupported PayU checkout URL", "PAYU_CHECKOUT_URL_INVALID")
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.pathname !== "/_payment" ||
    parsed.search ||
    parsed.hash
  ) {
    throw qrError("Unsupported PayU checkout URL", "PAYU_CHECKOUT_URL_INVALID")
  }

  let production
  if (parsed.hostname === "secure.payu.in") {
    production = true
  } else if (parsed.hostname === "test.payu.in") {
    production = false
  } else {
    throw qrError("Unsupported PayU checkout host", "PAYU_CHECKOUT_URL_INVALID")
  }

  if (production !== isProduction()) {
    throw qrError("PayU checkout URL does not match the configured environment", "PAYU_CHECKOUT_ENVIRONMENT_MISMATCH")
  }

  return production ? "0" : "1"
}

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
  "get_sdk_configuration",
  "get_all_offer_details",
  "quickPayEvent",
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

// Names observed in the resolved Android SDK and its V2 SDK dependency. This
// is only for safe diagnostics; names outside the signing allowlist below are
// still rejected and never logged verbatim.
const CHECKOUT_PRO_SDK_HASH_NAMES = new Set([
  ...CHECKOUT_PRO_DYNAMIC_HASH_NAMES,
  "wealth_tech_payment_source",
  "delete_payment_instrument",
  "check_offer_details",
  "eligibleBinsForEMI",
  "check_isDomestic",
  "getEmiAmountAccordingToInterest",
  "verify_payment",
  "validate_offer_details",
  "calculate_emi_hash",
  "fetch_device_id",
  "send_sign_in_otp",
  "resend_sign_in_otp",
  "verify_sign_in_otp",
  "fetch_IFSC",
  "deleteSavedOptions",
  "binBaseDetails",
  "fetchConvFee",
])

const CHECKOUT_PRO_HASH_REASONS = Object.freeze({
  UNSUPPORTED_NAME: "HASH_NAME_UNSUPPORTED",
  INVALID_HASH_STRING: "HASH_STRING_INVALID",
  UNSUPPORTED_HASH_TYPE: "HASH_TYPE_UNSUPPORTED",
  PAYMENT_SESSION_INVALID: "PAYMENT_SESSION_INVALID",
  POST_SALT_MISMATCH: "POST_SALT_MISMATCH",
  INPUT_MISMATCH: "HASH_INPUT_MISMATCH",
  CHECKOUT_DETAILS_INVALID: "GET_CHECKOUT_DETAILS_INPUT_INVALID",
  SDK_CONFIGURATION_INVALID: "SDK_CONFIGURATION_INPUT_INVALID",
  OFFER_DETAILS_INVALID: "OFFER_DETAILS_INPUT_INVALID",
  QUICK_PAY_INVALID: "QUICKPAY_INPUT_INVALID",
})

const checkoutProHashError = (
  message = "Invalid CheckoutPro hash request",
  reasonCode = CHECKOUT_PRO_HASH_REASONS.INPUT_MISMATCH,
  inputDiagnostics = null,
) => {
  const error = qrError(message, "PAYU_HASH_INVALID")
  error.reasonCode = reasonCode
  if (inputDiagnostics) error.inputDiagnostics = inputDiagnostics
  return error
}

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
    throw checkoutProHashError("Invalid CheckoutPro payment session", CHECKOUT_PRO_HASH_REASONS.PAYMENT_SESSION_INVALID)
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

const hasOnlyKeys = (value, allowed) =>
  isPlainObject(value) && Object.keys(value).every(key => allowed.has(key))

const amountMatchesSession = (value, fields) =>
  (typeof value === "string" || typeof value === "number") &&
  String(value).trim() !== "" &&
  Number.isFinite(Number(value)) &&
  Number(value).toFixed(2) === Number(fields.amount).toFixed(2)

const sessionPhone = fields => {
  const digits = String(fields.phone || "").replace(/\D/g, "")
  return digits.slice(-10) || "9999999999"
}

const matchesSessionPhone = (value, fields) =>
  typeof value === "string" && String(value).replace(/\D/g, "") === sessionPhone(fields)

// CheckoutPro's quickPayEvent is built from PayU Global Vault's locally stored
// identity, not from the merchant's payment phone/userToken. A user may be
// logged in to Vault on this device (or not logged in at all), so validate the
// SDK identity as a pair and keep the transaction's dealer binding in the
// separately server-generated userCredential.
const isValidQuickPayVaultPhone = value =>
  typeof value === "string" &&
  value.length <= 32 &&
  /^\+?[0-9\s().-]+$/.test(value) &&
  value.replace(/\D/g, "").length >= 10 &&
  value.replace(/\D/g, "").length <= 15

const isValidQuickPayVaultToken = value =>
  typeof value === "string" &&
  value.length <= 512 &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/.test(value)

const quickPayVaultIdentityIsValid = (userToken, phone) => {
  if (typeof userToken !== "string" || typeof phone !== "string") return false
  if (userToken === "" || phone === "") return userToken === "" && phone === ""
  return isValidQuickPayVaultToken(userToken) && isValidQuickPayVaultPhone(phone)
}

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

const safeFieldType = value => {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

const addSafeFieldTypes = (types, object, prefix, fieldNames) => {
  if (!isPlainObject(object)) return
  for (const fieldName of fieldNames) {
    if (hasOwn(object, fieldName)) types[`${prefix}${fieldName}`] = safeFieldType(object[fieldName])
  }
}

const countUnrecognizedFields = (object, allowedFields) =>
  isPlainObject(object) ? Object.keys(object).filter(field => !allowedFields.has(field)).length : 0

const checkoutDetailsInputDiagnostics = (var1, session) => {
  let params
  try {
    params = JSON.parse(var1)
  } catch (_) {
    return {
      fieldTypes: { payload: "invalid_json" },
      missingFields: ["requestId", "transactionDetails", "transactionDetails.amount"],
      unrecognizedFieldCount: 0,
      mismatchReasons: ["payload_invalid_json"],
    }
  }

  const allowedRootFields = new Set(["requestId", "transactionDetails", "customerDetails", "useCase", "isSITxn"])
  const allowedTransactionFields = new Set(["amount", "txnId", "txnid", "source"])
  const allowedCustomerFields = new Set(["mobile", "ifscCodes"])
  const allowedUseCaseFields = new Set([
    "getAdditionalCharges", "getTaxSpecification", "checkDownStatus", "getOfferDetails",
    "getExtendedPaymentDetails", "checkCustomerEligibility", "getMerchantDetails",
    "getPaymentDetailsWithExtraFields", "getSdkDetails",
  ])
  const fieldTypes = { payload: safeFieldType(params) }
  const missingFields = []
  const mismatchReasons = []
  let unrecognizedFieldCount = 0
  const addMismatch = reason => {
    if (!mismatchReasons.includes(reason)) mismatchReasons.push(reason)
  }

  if (!isPlainObject(params)) {
    return {
      fieldTypes,
      missingFields: ["requestId", "transactionDetails", "transactionDetails.amount"],
      unrecognizedFieldCount: 0,
      mismatchReasons: ["payload_not_object"],
    }
  }

  addSafeFieldTypes(fieldTypes, params, "", [
    "requestId", "transactionDetails", "customerDetails", "useCase", "isSITxn",
    // Recognized SDK fields are listed for shape diagnostics, but remain
    // rejected for this non-SI wallet session by the strict allowlist above.
    "filters", "si_details", "freeTrial",
  ])
  unrecognizedFieldCount += countUnrecognizedFields(params, allowedRootFields)
  if (countUnrecognizedFields(params, allowedRootFields)) addMismatch("unrecognized_root_fields")

  if (!hasOwn(params, "requestId")) missingFields.push("requestId")
  if (typeof params.requestId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(params.requestId || "")) {
    addMismatch("request_id_invalid")
  }

  const transaction = params.transactionDetails
  if (!hasOwn(params, "transactionDetails")) missingFields.push("transactionDetails")
  if (!isPlainObject(transaction)) {
    addMismatch("transaction_details_not_object")
  } else {
    addSafeFieldTypes(fieldTypes, transaction, "transactionDetails.", [
      "amount", "txnId", "txnid", "source", "pre_authorize", "additional_charges", "percentage_additional_charges",
    ])
    const unexpectedTransactionFields = countUnrecognizedFields(transaction, allowedTransactionFields)
    unrecognizedFieldCount += unexpectedTransactionFields
    if (unexpectedTransactionFields) addMismatch("unrecognized_transaction_fields")

    if (!hasOwn(transaction, "amount")) missingFields.push("transactionDetails.amount")
    if (!amountMatchesSession(transaction.amount, session.fields)) addMismatch("amount_mismatch")
    if (
      (transaction.txnId != null && String(transaction.txnId) !== String(session.fields.txnid)) ||
      (transaction.txnid != null && String(transaction.txnid) !== String(session.fields.txnid)) ||
      (transaction.txnId != null && transaction.txnid != null)
    ) addMismatch("transaction_id_mismatch")
    if (transaction.source != null && transaction.source !== "Android_SDK") addMismatch("source_mismatch")
  }

  if (params.customerDetails != null) {
    const customer = params.customerDetails
    if (!isPlainObject(customer)) {
      addMismatch("customer_details_not_object")
    } else {
      addSafeFieldTypes(fieldTypes, customer, "customerDetails.", ["mobile", "ifscCodes"])
      const unexpectedCustomerFields = countUnrecognizedFields(customer, allowedCustomerFields)
      unrecognizedFieldCount += unexpectedCustomerFields
      if (unexpectedCustomerFields) addMismatch("unrecognized_customer_fields")
      if (customer.mobile != null && !matchesSessionPhone(customer.mobile, session.fields)) addMismatch("customer_phone_mismatch")
      if (customer.ifscCodes != null && (!Array.isArray(customer.ifscCodes) || customer.ifscCodes.length !== 0)) {
        addMismatch("ifsc_codes_shape_mismatch")
      }
    }
  }

  if (params.useCase != null) {
    const useCase = params.useCase
    if (!isPlainObject(useCase)) {
      addMismatch("use_case_not_object")
    } else {
      addSafeFieldTypes(fieldTypes, useCase, "useCase.", [...allowedUseCaseFields])
      const unexpectedUseCaseFields = countUnrecognizedFields(useCase, allowedUseCaseFields)
      unrecognizedFieldCount += unexpectedUseCaseFields
      if (unexpectedUseCaseFields) addMismatch("unrecognized_use_case_fields")
      if (!Object.values(useCase).every(value => typeof value === "boolean")) addMismatch("use_case_value_type_mismatch")
    }
  }

  // PayU CheckoutPro 3.3.3 always serializes this flag. A wallet top-up has
  // no SI parameters, so false is the only accepted value when it is present.
  if (hasOwn(params, "isSITxn") && params.isSITxn !== false) addMismatch("si_transaction_flag_mismatch")

  return { fieldTypes, missingFields, unrecognizedFieldCount, mismatchReasons }
}

const isCheckoutDetailsVar1 = (var1, session) => {
  const diagnostics = checkoutDetailsInputDiagnostics(var1, session)
  return { matches: diagnostics.mismatchReasons.length === 0, diagnostics }
}

const parseV2SigningPayload = hashString => {
  // payu-sdk 7.12.2 V2ApiHelper constructs the operation JSON followed by
  // `|EEE, dd MMM yyyy HH:mm:ss GMT|`; the CheckoutPro RN callback exposes it
  // as hashString while hashType remains unset for these requests.
  if (!hashString.endsWith("|")) return null
  const dateSeparator = hashString.lastIndexOf("|", hashString.length - 2)
  if (dateSeparator <= 0) return null
  const json = hashString.slice(0, dateSeparator)
  const date = hashString.slice(dateSeparator + 1, -1)
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(date)) return null
  const parsedDate = Date.parse(date)
  if (!Number.isFinite(parsedDate) || new Date(parsedDate).toUTCString() !== date) return null
  try {
    const payload = JSON.parse(json)
    return isPlainObject(payload) ? payload : null
  } catch (_) {
    return null
  }
}

const offerDetailsInputDiagnostics = (hashString, session) => {
  const payload = parseV2SigningPayload(hashString)
  const rootFields = ["amount", "userToken", "userDetail", "offerKeys", "skuId", "skuAmount", "skus", "skusDetail"]
  if (!payload) {
    return {
      fieldPresence: {
        ...Object.fromEntries(rootFields.map(field => [field, false])),
        "userDetail.loggedInPhoneNumber": false,
        "userDetail.isConsented": false,
      },
      fieldTypes: { payload: "invalid_v2_envelope" },
      missingFields: ["amount", "userToken"],
      emptyFields: [],
      unrecognizedFieldCount: 0,
      amountMatchesSession: false,
      userTokenMatchesSession: false,
      userCredentialMatchesSession: null,
      signingEnvelopeValid: false,
      mismatchReasons: ["signing_envelope_invalid"],
    }
  }

  // PayU CheckoutPro 3.3.3's get_all_offer_details request is built by
  // payu-sdk 7.12.2 FetchOfferApiRequest. It always serializes the double
  // amount, serializes userToken when non-null, conditionally adds userDetail
  // for a non-blank Global Vault phone, and can add offerKeys/SKU fields.
  // userCredential is not part of this request; it is used for a separate SDK
  // operation (payment_related_details_for_mobile_sdk).
  const allowedFields = new Set(rootFields)
  const fieldPresence = Object.fromEntries(rootFields.map(field => [field, hasOwn(payload, field)]))
  fieldPresence["userDetail.loggedInPhoneNumber"] = false
  fieldPresence["userDetail.isConsented"] = false
  const fieldTypes = { payload: safeFieldType(payload) }
  addSafeFieldTypes(fieldTypes, payload, "", rootFields)
  // CheckoutPro 3.3.3's request builder accepts a nullable userToken and
  // omits it from the serialized JSON when null. The confirmed amount-only
  // shape is therefore valid; other tokenless shapes stay rejected.
  const amountOnlyWithoutUserToken =
    hasOwn(payload, "amount") && !hasOwn(payload, "userToken") && Object.keys(payload).length === 1
  const missingFields = ["amount"].filter(field => !hasOwn(payload, field))
  if (!hasOwn(payload, "userToken") && !amountOnlyWithoutUserToken) missingFields.push("userToken")
  const emptyFields = []
  const mismatchReasons = []
  const addMismatch = reason => {
    if (!mismatchReasons.includes(reason)) mismatchReasons.push(reason)
  }
  let unrecognizedFieldCount = countUnrecognizedFields(payload, allowedFields)
  if (unrecognizedFieldCount) addMismatch("unrecognized_fields")

  const amountMatches = typeof payload.amount === "number" && amountMatchesSession(payload.amount, session.fields)
  if (hasOwn(payload, "amount") && (
    payload.amount == null || (typeof payload.amount === "string" && payload.amount.trim() === "")
  )) emptyFields.push("amount")
  if (!hasOwn(payload, "amount")) addMismatch("amount_missing")
  else if (typeof payload.amount !== "number") addMismatch("amount_type_invalid")
  if (!amountMatches) addMismatch("amount_mismatch")

  const userTokenMatches = !hasOwn(payload, "userToken")
    ? null
    : typeof payload.userToken === "string" && payload.userToken === session.dealerId
  if (hasOwn(payload, "userToken") && (
    payload.userToken == null || (typeof payload.userToken === "string" && payload.userToken.trim() === "")
  )) emptyFields.push("userToken")
  if (!hasOwn(payload, "userToken")) {
    if (!amountOnlyWithoutUserToken) addMismatch("user_token_missing")
  } else {
    if (typeof payload.userToken !== "string") addMismatch("user_token_type_invalid")
    if (!userTokenMatches) addMismatch("user_token_mismatch")
  }

  if (hasOwn(payload, "userDetail")) {
    const user = payload.userDetail
    if (!isPlainObject(user)) {
      addMismatch("user_detail_not_object")
    } else {
      fieldPresence["userDetail.loggedInPhoneNumber"] = hasOwn(user, "loggedInPhoneNumber")
      fieldPresence["userDetail.isConsented"] = hasOwn(user, "isConsented")
      addSafeFieldTypes(fieldTypes, user, "userDetail.", ["loggedInPhoneNumber", "isConsented"])
      const userFields = new Set(["loggedInPhoneNumber", "isConsented"])
      const unexpectedUserFields = countUnrecognizedFields(user, userFields)
      if (unexpectedUserFields) {
        unrecognizedFieldCount += unexpectedUserFields
        addMismatch("unrecognized_fields")
      }
      if (!hasOwn(user, "loggedInPhoneNumber")) missingFields.push("userDetail.loggedInPhoneNumber")
      if (!hasOwn(user, "isConsented")) missingFields.push("userDetail.isConsented")
      if (user.loggedInPhoneNumber == null || (
        typeof user.loggedInPhoneNumber === "string" && user.loggedInPhoneNumber.trim() === ""
      )) {
        emptyFields.push("userDetail.loggedInPhoneNumber")
      }
      if (user.isConsented == null) emptyFields.push("userDetail.isConsented")
      // The SDK includes this object only when its stored Vault phone is
      // non-blank, and always includes a Boolean consent flag (default false).
      // That phone is a Vault identity and is not required to match the
      // merchant checkout phone; consent may be either Boolean value.
      if (typeof user.loggedInPhoneNumber !== "string" || user.loggedInPhoneNumber.trim() === "") {
        addMismatch("user_detail_phone_invalid")
      }
      if (typeof user.isConsented !== "boolean") addMismatch("user_detail_consent_invalid")
    }
  }

  // The optional offerKeys/SKU values are produced by the SDK's optional SKU
  // configuration. They are left opaque here because they do not affect the
  // amount or dealer identity bound to this pending wallet session.
  if (hasOwn(payload, "offerKeys") && Array.isArray(payload.offerKeys) && payload.offerKeys.length === 0) {
    emptyFields.push("offerKeys")
  }
  if (hasOwn(payload, "offerKeys") && payload.offerKeys == null) emptyFields.push("offerKeys")
  for (const field of ["skuId", "skuAmount", "skusDetail"]) {
    if (hasOwn(payload, field) && (
      payload[field] == null || (typeof payload[field] === "string" && payload[field].trim() === "")
    )) emptyFields.push(field)
  }

  return {
    fieldPresence,
    fieldTypes,
    missingFields,
    emptyFields,
    unrecognizedFieldCount,
    amountMatchesSession: amountMatches,
    userTokenMatchesSession: userTokenMatches,
    userCredentialMatchesSession: null,
    signingEnvelopeValid: true,
    mismatchReasons,
  }
}

const isOfferDetailsPayload = (hashString, session) => {
  const diagnostics = offerDetailsInputDiagnostics(hashString, session)
  return { matches: diagnostics.mismatchReasons.length === 0, diagnostics }
}

const quickPayInputDiagnostics = (hashString, session, key) => {
  const payload = parseV2SigningPayload(hashString)
  if (!payload) {
    return {
      fieldTypes: { payload: "invalid_v2_envelope" },
      missingFields: ["amount", "userToken", "phone", "requestId", "requestType", "userCredential"],
      unrecognizedFieldCount: 0,
      mismatchReasons: ["v2_envelope_invalid"],
    }
  }

  const allowedFields = new Set(["amount", "userToken", "phone", "requestId", "requestType", "deviceId", "userCredential"])
  const requiredFields = ["amount", "userToken", "phone", "requestId", "requestType", "userCredential"]
  const fieldTypes = { payload: safeFieldType(payload) }
  addSafeFieldTypes(fieldTypes, payload, "", [...allowedFields])
  const missingFields = requiredFields.filter(field => !hasOwn(payload, field))
  const mismatchReasons = []
  const addMismatch = reason => {
    if (!mismatchReasons.includes(reason)) mismatchReasons.push(reason)
  }
  const unrecognizedFieldCount = countUnrecognizedFields(payload, allowedFields)
  if (unrecognizedFieldCount) addMismatch("unrecognized_fields")
  if (missingFields.includes("amount") || !amountMatchesSession(payload.amount, session.fields)) addMismatch("amount_mismatch")
  if (!quickPayVaultIdentityIsValid(payload.userToken, payload.phone)) {
    addMismatch("sdk_vault_identity_invalid")
  }

  const transactionId = String(session.fields.txnid)
  const escapedTransactionId = transactionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  if (!new RegExp(`^${escapedTransactionId}\\d{13}$`).test(String(payload.requestId || ""))) {
    addMismatch("request_id_mismatch")
  }
  if (payload.requestType !== "quickpay") addMismatch("request_type_mismatch")
  if (payload.userCredential !== `${key}:${session.dealerId}`) addMismatch("user_credential_mismatch")
  // CheckoutPro can set deviceId to the empty string when Android cannot
  // provide an identifier. That is the SDK's explicit "not available" value.
  if (payload.deviceId != null && !(
    typeof payload.deviceId === "string" &&
    (payload.deviceId === "" || /^[A-Za-z0-9._:-]{1,128}$/.test(payload.deviceId))
  )) addMismatch("device_id_format_mismatch")

  return { fieldTypes, missingFields, unrecognizedFieldCount, mismatchReasons }
}

const isQuickPayPayload = (hashString, session, key) => {
  const diagnostics = quickPayInputDiagnostics(hashString, session, key)
  return { matches: diagnostics.mismatchReasons.length === 0, diagnostics }
}

const matchesCheckoutProHashSession = ({ hashName, hashString, session, key }) => {
  const { fields, dealerId, payment } = session
  const userCredential = `${key}:${dealerId}`
  const serverOwnedDynamicInputs = payment?.metadata?.payu_checkout_dynamic_hash_inputs;
  if (isPlainObject(serverOwnedDynamicInputs) && serverOwnedDynamicInputs[hashName]) {
    return { matches: serverOwnedDynamicInputs[hashName] === hashString, diagnostics: null }
  }

  if (hashName === "payment_source") {
    return { matches: hashString === paymentRequestHashString({ key }, fields), diagnostics: null }
  }
  if (hashName === "payment_related_details_for_mobile_sdk") {
    return { matches: hashString === `${key}|payment_related_details_for_mobile_sdk|${userCredential}|`, diagnostics: null }
  }
  if (hashName === "vas_for_mobile_sdk") {
    return { matches: hashString === `${key}|vas_for_mobile_sdk|default|`, diagnostics: null }
  }
  // CheckoutPro 3.3.3 emits these operation-specific inputs. The API lookup
  // JSON is checked against the pending session; configuration is fixed GET.
  if (hashName === "get_sdk_configuration") {
    return { matches: hashString === `${key}|get_sdk_configuration|GET|`, diagnostics: null }
  }
  if (hashName === "get_all_offer_details") return isOfferDetailsPayload(hashString, session)
  if (hashName === "quickPayEvent") return isQuickPayPayload(hashString, session, key)

  const var1 = parseCommandHashString(hashString, key, hashName)
  if (var1 == null) return { matches: false, diagnostics: null }
  if (hashName === "getBinInfo") {
    return { matches: /^(?:default|[0-9]{6})$/.test(var1), diagnostics: null }
  }
  if (hashName === "validateVPA") return { matches: isValidVpa(var1), diagnostics: null }
  if (hashName === "get_checkout_details") return isCheckoutDetailsVar1(var1, session)

  if (hashName === "get_eligible_payment_options") {
    let params
    try {
      params = JSON.parse(var1)
    } catch (_) {
      return { matches: false, diagnostics: null }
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
    return { matches: isPlainObject(params) &&
      Object.keys(params).length === Object.keys(expected).length &&
      Object.entries(expected).every(([name, value]) => params[name] === value), diagnostics: null }
  }

  // Balance checks and MCP lookup have no input in this top-up flow unless
  // the server persisted that exact string above.
  return { matches: false, diagnostics: null }
}

const getCheckoutProInputReason = hashName => ({
  get_checkout_details: CHECKOUT_PRO_HASH_REASONS.CHECKOUT_DETAILS_INVALID,
  get_sdk_configuration: CHECKOUT_PRO_HASH_REASONS.SDK_CONFIGURATION_INVALID,
  get_all_offer_details: CHECKOUT_PRO_HASH_REASONS.OFFER_DETAILS_INVALID,
  quickPayEvent: CHECKOUT_PRO_HASH_REASONS.QUICK_PAY_INVALID,
})[hashName] || CHECKOUT_PRO_HASH_REASONS.INPUT_MISMATCH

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
  if (!config) {
    const error = qrError("PayU is not configured", "PAYU_NOT_CONFIGURED")
    error.reasonCode = "PAYU_NOT_CONFIGURED"
    throw error
  }
  if (!CHECKOUT_PRO_DYNAMIC_HASH_NAMES.has(hashName)) {
    const error = qrError("Unsupported CheckoutPro hash request", "PAYU_HASH_UNSUPPORTED")
    error.reasonCode = CHECKOUT_PRO_HASH_REASONS.UNSUPPORTED_NAME
    throw error
  }
  if (typeof hashString !== "string" || !hashString.length || hashString.length > 4096) {
    throw checkoutProHashError("Invalid CheckoutPro hash request", CHECKOUT_PRO_HASH_REASONS.INVALID_HASH_STRING)
  }
  // PayU can explicitly label the standard SHA-512 path as V1. Treating V1
  // as an unsupported type rejects normal CheckoutPro callbacks even though
  // its signing formula is the same as an omitted hashType.
  if (hashType != null && hashType !== "V1" && hashType !== "V2") {
    throw checkoutProHashError("Unsupported CheckoutPro hash type", CHECKOUT_PRO_HASH_REASONS.UNSUPPORTED_HASH_TYPE)
  }
  if (postSalt != null && (typeof postSalt !== "string" || postSalt.length > 256)) {
    throw checkoutProHashError("Invalid CheckoutPro post-salt", CHECKOUT_PRO_HASH_REASONS.INVALID_HASH_STRING)
  }

  const session = getCheckoutProHashSession({ payment, dealerId }, config.key)
  const expectedPostSalt = payment.metadata?.payu_checkout_post_salt
  if (postSalt != null && postSalt !== "" && postSalt !== String(expectedPostSalt || "")) {
    throw checkoutProHashError("CheckoutPro post-salt does not match payment session", CHECKOUT_PRO_HASH_REASONS.POST_SALT_MISMATCH)
  }
  if (expectedPostSalt && postSalt !== expectedPostSalt) {
    throw checkoutProHashError("CheckoutPro post-salt does not match payment session", CHECKOUT_PRO_HASH_REASONS.POST_SALT_MISMATCH)
  }
  const inputMatch = matchesCheckoutProHashSession({ hashName, hashString, session, key: config.key })
  if (!inputMatch.matches) {
    throw checkoutProHashError(
      "CheckoutPro hash does not match payment session",
      getCheckoutProInputReason(hashName),
      inputMatch.diagnostics,
    )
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
  getCheckoutProEnvironment,
  buildCheckoutRequest,
  buildCheckoutProParams,
  CHECKOUT_PRO_DYNAMIC_HASH_NAMES,
  CHECKOUT_PRO_SDK_HASH_NAMES,
  CHECKOUT_PRO_HASH_REASONS,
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
