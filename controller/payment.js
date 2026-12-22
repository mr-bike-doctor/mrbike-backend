const jwt_decode = require("jwt-decode");
const { sendBookingNotification } = require("../helper/pushNotification");
const { settleBookingWallet } = require("../helper/walletSettlement");
const { type } = require("os");
const Booking = require("../models/Booking");
// const Booking = require("../models/Booking");
var Tracking = require("../models/Tracking");
const { default: axios } = require("axios");
var Payment = require("../models/Payment");
const customers = require("../models/customer_model");
const Dealer = require("../models/dealerModel");
const Card = require("../models/cardModel");
const Wallet = require("../models/Wallet_modal")
const Razorpay = require('razorpay');
const { method } = require('lodash');
const contacts = require("../models/Contact_model")
const FundAccount = require("../models/FundAccount_model")
const CryptoJS = require('crypto-js');
const QRCode = require('qrcode');
const API_KEY_ID = process.env.API_KEY_ID_RAZO;
const API_KEY_SECRET = process.env.API_KEY_SECRET_RAZO;
const Customer = require("../models/customer_model");
const Bill = require("../models/billSchema");
const {
    acquirePaymentOrderLock,
    releasePaymentOrderLock,
    cancelPendingPaymentSessions,
} = require("../helper/paymentSession");
const {
    enqueuePaymentReconciliation,
    completeReconciliationTask,
} = require("../services/paymentReconciliationService");
const walletTopupService = require("../services/walletTopupService");
const { finalizeWalletTopup } = walletTopupService;
const payu = require("../services/payuService");
const { createHash, randomBytes } = require("crypto");
const { verifyPayuTransaction } = require("../services/payuVerificationService");

const PAYMENT_DEALER_FIELDS =
    "name shopName ownerName email shopEmail personalEmail phone personalPhone wallet";

const WALLET_TOPUP_REUSE_WINDOW_MS = 2 * 60 * 1000;
const buildWalletTopupOrderId = (dealerId, idempotencyKey) =>
    `WTOP${createHash("sha256").update(`${dealerId}:${idempotencyKey}`).digest("hex").slice(0, 21).toUpperCase()}`;


// Bill generation is centralized in services/invoiceService.js (single
// source of truth shared by the PayU QR flow, cash-received/
// cash-confirm paths, and the booking-completed fallback). This wrapper
// keeps the historical name/signature so none of those call sites need to
// change — they already gate on the correct booking/payment state before
// calling this.
const { getOrCreateInvoice } = require("../services/invoiceService");
const generateBill = async (payment) => {
    return getOrCreateInvoice(payment.booking_id, {
        payment_id: payment._id,
        payment_method: payment.payment_method,
        transaction_id: payment.transaction_id,
    });
};

// Get Bill by Booking ID
const getBillByBookingId = async (req, res) => {
    try {
        const { booking_id } = req.params;

        const bill = await Bill.findOne({ booking_id: booking_id })
            .populate("booking_id")
            .populate("payment_id");

        if (!bill) {
            return res.status(404).json({
                success: false,
                message: "Bill not found for this booking"
            });
        }

        res.status(200).json({
            success: true,
            message: "Bill fetched successfully",
            data: bill
        });

    } catch (error) {
        console.error("Get Bill Error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch bill",
        });
    }
};

// Get All Bills with Filtering
const getAllBills = async (req, res) => {
    try {
        const { page = 1, limit = 10, startDate, endDate } = req.query;

        const filters = {};

        // Date range filter
        if (startDate || endDate) {
            filters.bill_date = {};
            if (startDate) {
                const start = new Date(startDate);
                start.setHours(0, 0, 0, 0);
                filters.bill_date.$gte = start;
            }
            if (endDate) {
                const end = new Date(endDate);
                end.setHours(23, 59, 59, 999);
                filters.bill_date.$lte = end;
            }
        }

        const bills = await Bill.find(filters)
            .populate("booking_id")
            .populate("payment_id")
            .sort({ bill_date: -1 })
            .limit(limit * 1)
            .skip((page - 1) * limit);

        const totalBills = await Bill.countDocuments(filters);

        res.status(200).json({
            success: true,
            message: "Bills fetched successfully",
            data: {
                bills,
                pagination: {
                    currentPage: page,
                    totalPages: Math.ceil(totalBills / limit),
                    totalBills
                }
            }
        });

    } catch (error) {
        console.error("Get All Bills Error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch bills"
        });
    }
};

//  Get single payment details
const getPaymentById = async (req, res) => {
    try {
        const { id } = req.params;

        // Find by MongoDB _id OR orderId
        let payment = await Payment.findById(id)
            .populate({
                path: "booking_id",
                select: "bookingId totalBill status serviceDate",
                options: { strictPopulate: false },
            })
            .populate("dealer_id", PAYMENT_DEALER_FIELDS)
            .populate("user_id", "first_name last_name email phone");

        // If not found by _id, try finding by orderId
        if (!payment) {
            payment = await Payment.findOne({ orderId: id })
                .populate({
                    path: "booking_id",
                    select: "bookingId totalBill status serviceDate",
                    options: { strictPopulate: false },
                })
                .populate("dealer_id", PAYMENT_DEALER_FIELDS)
                .populate("user_id", "first_name last_name email phone");
        }

        if (!payment) {
            return res.status(404).json({
                success: false,
                message: "Payment not found",
            });
        }

        res.status(200).json({
            success: true,
            message: "Payment fetched successfully",
            data: payment,
        });
    } catch (error) {
        console.error("Error fetching payment:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch payment",
        });
    }
};

// Get All Payments 
const getAllPayments = async (req, res) => {
    try {
        // 🔍 Build filters dynamically
        const filters = {};

        // Status filter
        if (req.query.status) {
            filters.order_status = req.query.status.trim().toUpperCase();
        }

        // Dealer filter
        if (req.query.dealer_id) {
            filters.dealer_id = req.query.dealer_id;
        }

        // User filter
        if (req.query.user_id) {
            filters.user_id = req.query.user_id;
        }

        // Date range filter (optional)
        if (req.query.startDate && req.query.endDate) {
            const start = new Date(req.query.startDate);
            const end = new Date(req.query.endDate);
            if (!isNaN(start) && !isNaN(end)) {
                end.setHours(23, 59, 59, 999);
                filters.createdAt = { $gte: start, $lte: end };
            }
        }

        // 🕒 Sort (latest first)
        const sort = { createdAt: -1 };

        // 📦 Fetch all records (no skip/limit)
        const payments = await Payment.find(filters)
            .populate({
                path: "booking_id",
                select: "bookingId totalBill status serviceDate",
                options: { strictPopulate: false },
            })
            .populate("dealer_id", PAYMENT_DEALER_FIELDS)
            .populate("user_id", "first_name last_name email phone")
            .sort(sort)
            .lean();

        // 🧾 Send response
        res.status(200).json({
            success: true,
            message: "All payments fetched successfully",
            totalRecords: payments.length,
            data: payments,
        });

    } catch (error) {
        console.error("❌ Error fetching all payments:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch payments",
        });
    }
};

// Get All Bills for User (Simplified)
const getUserBillsSimple = async (req, res) => {
    try {
        const user_id = req.user_id;

        // Get all bookings for this user
        const userBookings = await Booking.find({ user_id: user_id })
            .select('_id bookingId serviceDate status')
            .populate('userBike_id', 'model registration_number');

        if (userBookings.length === 0) {
            return res.status(200).json({
                success: true,
                message: "No bookings found for this user",
                data: []
            });
        }

        const bookingIds = userBookings.map(booking => booking._id);

        // Get all bills for these bookings
        const bills = await Bill.find({ booking_id: { $in: bookingIds } })
            .populate('payment_id', 'orderId payment_method')
            .sort({ bill_date: -1 })
            .lean();

        // Map bills with booking details
        const billsWithDetails = bills.map(bill => {
            const booking = userBookings.find(b => b._id.toString() === bill.booking_id.toString());
            return {
                bill_id: bill._id,
                bill_number: bill.bill_number,
                bill_date: bill.bill_date,
                booking_id: booking?._id,
                booking_number: booking?.bookingId,
                service_date: booking?.serviceDate,
                bike_model: booking?.userBike_id?.model,
                bike_registration: booking?.userBike_id?.registration_number,
                booking_status: booking?.status,
                customer_name: bill.customer_details?.name,
                total_amount: bill.total_amount,
                payment_method: bill.payment_details?.payment_method,
                bill_status: bill.status
            };
        });

        res.status(200).json({
            success: true,
            message: "User bills fetched successfully",
            data: billsWithDetails
        });

    } catch (error) {
        console.error("Get User Bills Simple Error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch user bills"
        });
    }
};

// Get Bill Details for User (with download format)
const getUserBillDetails = async (req, res) => {
    try {
        const { bill_id } = req.params;
        const user_id = req.user_id;

        // Verify the bill belongs to the user
        const bill = await Bill.findById(bill_id)
            .populate({
                path: "booking_id",
                select: "user_id bookingId serviceDate userBike_id",
                populate: {
                    path: "userBike_id",
                    select: "model registration_number vin year"
                }
            })
            .populate("payment_id", "orderId payment_method transaction_id");

        if (!bill) {
            return res.status(404).json({
                success: false,
                message: "Bill not found"
            });
        }

        // Check if bill belongs to the requested user
        if (bill.booking_id.user_id.toString() !== user_id) {
            return res.status(403).json({
                success: false,
                message: "Access denied. This bill does not belong to you"
            });
        }

        // Format bill for download/view
        const billDetails = {
            bill_id: bill._id,
            bill_number: bill.bill_number,
            bill_date: bill.bill_date,
            booking_number: bill.booking_id.bookingId,
            service_date: bill.booking_id.serviceDate,
            bike_details: {
                model: bill.booking_id.userBike_id?.model,
                registration: bill.booking_id.userBike_id?.registration_number,
                vin: bill.booking_id.userBike_id?.vin,
                year: bill.booking_id.userBike_id?.year
            },
            customer_details: bill.customer_details,
            services: bill.services,
            subtotal: bill.subtotal,
            pickup_charges: bill.pickup_charges,
            drop_charges: bill.drop_charges,
            towing_charge: bill.towing_charge || 0,
            tax_amount: bill.tax_amount,
            tax_rate: bill.tax_rate,
            total_amount: bill.total_amount,
            payment_details: bill.payment_details,
            bill_status: bill.status,
            created_at: bill.createdAt
        };

        res.status(200).json({
            success: true,
            message: "Bill details fetched successfully",
            data: billDetails
        });

    } catch (error) {
        console.error("Get User Bill Details Error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch bill details",
        });
    }
};

// ─── Dealer Wallet Top-Up (PayU hosted checkout) ────────────────────────────

const TOPUP_CALLBACK_PATH = "/bikedoctor/payu/webhook";

// PayU `mode` → Payment.payment_method enum.
function mapPayuMode(mode) {
    switch (String(mode || "").toUpperCase()) {
        case "CC":
        case "DC":
        case "CARD":
            return "card";
        case "NB":
            return "netbanking";
        case "UPI":
            return "upi";
        case "CASH":
        case "WALLET":
            return "wallet";
        case "EMI":
            return "emi";
        case "DBQR":
            return "qrcode";
        default:
            return null;
    }
}

// Wallets are credited only from this PayU verification path. The same
// database-backed lease/cache is shared with QR verification and all workers.
const hasVerifiedWalletTopupSuccess = (payment) =>
    payment?.order_status === "SUCCESS" &&
    String(payment.gateway_status || "").toUpperCase() === "SUCCESS" &&
    Boolean(payment.verified_timestamp) &&
    payment.metadata?.verified_via === "payu_verify_payment" &&
    Number.isFinite(Number(payment.verified_amount)) &&
    Number(Number(payment.verified_amount).toFixed(2)) === Number(Number(payment.orderAmount).toFixed(2));

async function verifyAndRecordWalletTopup(payment, { force = false, callbackStatus = null } = {}) {
    const verification = await verifyPayuTransaction(payment, { force, callbackStatus });
    const details = verification.details || { status: "pending" };
    if (verification.deferred) {
        return { status: hasVerifiedWalletTopupSuccess(payment) ? "SUCCESS" : "PENDING", details, deferred: true };
    }

    const verdict = payu.mapPayuStatus(details.status);
    let status = verdict === "NOT_FOUND" ? "PENDING" : verdict;
    const verifiedAmount = Number(details.transaction_amount ?? details.amt);
    if (status === "SUCCESS" && (!Number.isFinite(verifiedAmount) || Number(verifiedAmount.toFixed(2)) !== Number(Number(payment.orderAmount).toFixed(2)))) {
        const mismatch = new Error("PayU wallet top-up amount mismatch");
        mismatch.code = "PAYU_AMOUNT_MISMATCH";
        throw mismatch;
    }
    if (hasVerifiedWalletTopupSuccess(payment)) status = "SUCCESS";

    const fields = {
        order_status: status,
        gateway_status: details.status || null,
        payment_method: mapPayuMode(details.mode) || payment.payment_method || null,
        transaction_id: details.mihpayid != null && details.mihpayid !== "Not Found" ? String(details.mihpayid) : payment.transaction_id,
        utr_number: details.bank_ref_num || payment.utr_number,
        verified_amount: Number.isFinite(verifiedAmount) ? verifiedAmount : payment.verified_amount,
        verified_timestamp: new Date(),
        "metadata.wallet_topup_verified_at": new Date(),
        "metadata.payu_status": details.status || null,
        "metadata.payu_mode": details.mode || null,
        "metadata.verified_via": "payu_verify_payment",
    };
    await Payment.updateOne({ _id: payment._id }, { $set: fields });
    Object.assign(payment, {
        order_status: fields.order_status,
        gateway_status: fields.gateway_status,
        payment_method: fields.payment_method,
        transaction_id: fields.transaction_id,
        utr_number: fields.utr_number,
        verified_amount: fields.verified_amount,
        verified_timestamp: fields.verified_timestamp,
    });
    return { status, details, deferred: false };
}

const verifyWalletTopupStatus = async (req, res) => {
    try {
        const payment = await Payment.findOne({ orderId: req.params.orderId, dealer_id: req.dealer_id, payment_type: "WALLET_TOPUP" });
        if (!payment) return res.status(404).json({ success: false, message: "Wallet top-up order not found" });
        // A prior webhook may have committed SUCCESS and then failed before
        // crediting the ledger. Recover from local state; this route never
        // calls PayU and finalizeWalletTopup is idempotent.
        const verifiedSuccess = hasVerifiedWalletTopupSuccess(payment);
        if (verifiedSuccess) await finalizeWalletTopup(payment._id);
        const finalization = await Payment.findById(payment._id)
            .select("wallet_credit_state wallet_credited_at")
            .lean();
        return res.status(200).json({
            success: true,
            data: {
                order_id: payment.orderId,
                amount: payment.orderAmount,
                payment_status: verifiedSuccess ? "SUCCESS" : payment.order_status === "SUCCESS" ? "PENDING" : payment.order_status,
                under_verification: payment.order_status === "SUCCESS" && !verifiedSuccess,
                wallet_credited: finalization?.wallet_credit_state === "CREDITED",
                wallet_credit_state: finalization?.wallet_credit_state || "PENDING",
                wallet_credited_at: finalization?.wallet_credited_at || null,
                transaction_reference: payment.transaction_id || payment.utr_number || payment.orderId,
            },
        });
    } catch (error) {
        console.error("verifyWalletTopupStatus error:", error.message);
        return res.status(500).json({ success: false, message: "Unable to fetch wallet top-up status" });
    }
};

// CheckoutPro requests dynamic hashes while the user is inside PayU's SDK.
// Hash only supported PayU operations for an authenticated dealer's own
// pending wallet top-up; never accept client-provided payment fields here.
const generateWalletTopupCheckoutProHash = async (req, res) => {
    try {
        const payment = await Payment.findOne({
            orderId: req.params.orderId,
            dealer_id: req.dealer_id,
            payment_type: "WALLET_TOPUP",
            "metadata.gateway": payu.PAYU_GATEWAY,
        });
        if (!payment || payment.order_status !== "PENDING") {
            return res.status(404).json({ success: false, message: "Pending wallet top-up not found" });
        }

        const hash = payu.generateCheckoutProDynamicHash({
            hashName: req.body?.hashName,
            hashString: req.body?.hashString,
            hashType: req.body?.hashType,
            postSalt: req.body?.postSalt,
            payment,
            dealerId: req.dealer_id,
        });
        return res.status(200).json({ success: true, hash });
    } catch (error) {
        const clientError = ["PAYU_HASH_UNSUPPORTED", "PAYU_HASH_INVALID", "PAYU_NOT_CONFIGURED"].includes(error.code);
        // Hash protocol metadata and schema shape only. The service attaches
        // field names/types, missing-field names, and fixed mismatch enums;
        // never record signed strings, values, salts, credentials, or PII.
        const safeHashName = value => value == null
            ? null
            : payu.CHECKOUT_PRO_SDK_HASH_NAMES.has(value) ? value : "unknown";
        const safeHashType = value => value == null ? null : ["V1", "V2"].includes(value) ? value : "invalid";
        const safeCodes = new Set(["PAYU_HASH_UNSUPPORTED", "PAYU_HASH_INVALID", "PAYU_NOT_CONFIGURED"]);
        const code = safeCodes.has(error.code) ? error.code : "PAYU_HASH_FAILED";
        const safeReasons = new Set([...Object.values(payu.CHECKOUT_PRO_HASH_REASONS), "PAYU_NOT_CONFIGURED", "HASH_INTERNAL_ERROR"]);
        const reasonCode = safeReasons.has(error.reasonCode) ? error.reasonCode : "HASH_INTERNAL_ERROR";
        const safeInputFieldNames = new Set([
            "payload", "requestId", "transactionDetails", "customerDetails", "useCase", "isSITxn",
            "filters", "si_details", "freeTrial", "transactionDetails.amount", "transactionDetails.txnId",
            "transactionDetails.txnid", "transactionDetails.source", "transactionDetails.pre_authorize",
            "transactionDetails.additional_charges", "transactionDetails.percentage_additional_charges",
            "customerDetails.mobile", "customerDetails.ifscCodes", "amount", "userToken", "phone",
            "requestType", "deviceId", "userCredential", "getAdditionalCharges", "getTaxSpecification",
            "userDetail", "userDetail.loggedInPhoneNumber", "userDetail.isConsented", "offerKeys",
            "skuId", "skuAmount", "skus", "skusDetail",
            "checkDownStatus", "getOfferDetails", "getExtendedPaymentDetails", "checkCustomerEligibility",
            "getMerchantDetails", "getPaymentDetailsWithExtraFields", "getSdkDetails",
        ]);
        const safeFieldTypes = new Set(["string", "number", "boolean", "object", "array", "null", "invalid_json", "invalid_v2_envelope"]);
        const safeMismatchReasons = new Set([
            "payload_invalid_json", "payload_not_object", "unrecognized_root_fields", "request_id_invalid",
            "transaction_details_not_object", "unrecognized_transaction_fields", "amount_mismatch",
            "transaction_id_mismatch", "source_mismatch", "customer_details_not_object",
            "unrecognized_customer_fields", "customer_phone_mismatch", "ifsc_codes_shape_mismatch",
            "use_case_not_object", "unrecognized_use_case_fields", "use_case_value_type_mismatch",
            "si_transaction_flag_mismatch", "v2_envelope_invalid", "unrecognized_fields",
            "dealer_token_mismatch", "phone_mismatch", "request_id_mismatch", "request_type_mismatch",
            "user_credential_mismatch", "device_id_format_mismatch",
            "signing_envelope_invalid", "amount_missing", "amount_type_invalid", "user_token_missing",
            "user_token_type_invalid", "user_token_mismatch", "user_detail_not_object",
            "user_detail_phone_invalid", "user_detail_consent_invalid",
        ]);
        const rawInputDiagnostics = error.inputDiagnostics;
        const safeInputDiagnostics = rawInputDiagnostics && typeof rawInputDiagnostics === "object" ? {
            fieldPresence: rawInputDiagnostics.fieldPresence && typeof rawInputDiagnostics.fieldPresence === "object"
                ? Object.fromEntries(Object.entries(rawInputDiagnostics.fieldPresence).filter(([field, present]) =>
                    safeInputFieldNames.has(field) && typeof present === "boolean"))
                : {},
            fieldTypes: rawInputDiagnostics.fieldTypes && typeof rawInputDiagnostics.fieldTypes === "object"
                ? Object.fromEntries(Object.entries(rawInputDiagnostics.fieldTypes).filter(([field, type]) =>
                    safeInputFieldNames.has(field) && safeFieldTypes.has(type)))
                : {},
            missingFields: Array.isArray(rawInputDiagnostics.missingFields)
                ? [...new Set(rawInputDiagnostics.missingFields.filter(field => safeInputFieldNames.has(field)))].slice(0, 32)
                : [],
            emptyFields: Array.isArray(rawInputDiagnostics.emptyFields)
                ? [...new Set(rawInputDiagnostics.emptyFields.filter(field => safeInputFieldNames.has(field)))].slice(0, 32)
                : [],
            unrecognizedFieldCount: Number.isInteger(rawInputDiagnostics.unrecognizedFieldCount)
                ? Math.max(0, Math.min(100, rawInputDiagnostics.unrecognizedFieldCount))
                : 0,
            amountMatchesSession: rawInputDiagnostics.amountMatchesSession === true,
            userTokenMatchesSession: rawInputDiagnostics.userTokenMatchesSession === null
                ? null
                : rawInputDiagnostics.userTokenMatchesSession === true,
            // Offer-details requests do not contain userCredential in PayU's
            // SDK contract, so null is retained as an explicit N/A marker.
            userCredentialMatchesSession: typeof rawInputDiagnostics.userCredentialMatchesSession === "boolean"
                ? rawInputDiagnostics.userCredentialMatchesSession
                : null,
            signingEnvelopeValid: rawInputDiagnostics.signingEnvelopeValid === true,
            mismatchReasons: Array.isArray(rawInputDiagnostics.mismatchReasons)
                ? [...new Set(rawInputDiagnostics.mismatchReasons.filter(reason => safeMismatchReasons.has(reason)))].slice(0, 32)
                : [],
        } : undefined;
        console.warn("[PAYU_CHECKOUT_PRO_HASH] rejected", {
            code,
            hashName: safeHashName(req.body?.hashName),
            hashType: safeHashType(req.body?.hashType),
            reasonCode,
            ...(safeInputDiagnostics ? { inputDiagnostics: safeInputDiagnostics } : {}),
        });
        return res.status(clientError ? 400 : 500).json({
            success: false,
            code,
            reasonCode,
            message: clientError ? error.message : "Unable to generate CheckoutPro hash",
            ...(safeInputDiagnostics ? { inputDiagnostics: safeInputDiagnostics } : {}),
        });
    }
};


// Settle an older unresolved top-up before a new checkout is opened. Never
// marks anything failed itself: only PayU's verdict (via
// verifyAndRecordWalletTopup) moves the row, and a paid row is credited
// through the idempotent ledger path.
const STALE_TOPUP_FRESH_VERIFY_MS = 60 * 1000;
async function reconcileStaleWalletTopup(payment, io = null) {
    const verifiedAt = new Date(payment.metadata?.payu_verification?.verified_at || 0).getTime();
    const force = !(Number.isFinite(verifiedAt) && Date.now() - verifiedAt < STALE_TOPUP_FRESH_VERIFY_MS);
    let verified;
    try {
        verified = await verifyAndRecordWalletTopup(payment, { force });
    } catch (error) {
        if (error.code === "PAYU_AMOUNT_MISMATCH") {
            // Paid with a different amount: never auto-credited, left PENDING
            // for admin review. It must not block a new deposit.
            console.error("[WALLET_TOPUP] Previous top-up needs review", { orderId: payment.orderId });
            return { state: "REVIEW" };
        }
        const rateLimited = error.code === "PAYU_RATE_LIMITED" || error.status === 429 || error.response?.status === 429;
        return { state: "UNKNOWN", retryAfterMs: Number(error.retryAfterMs) || (rateLimited ? 60 * 1000 : 15 * 1000) };
    }
    if (verified.status === "SUCCESS") {
        const finalization = await walletTopupService.finalizeWalletTopup(payment._id, { io });
        return { state: "SUCCESS", credited: Boolean(finalization?.credited || finalization?.wallet) };
    }
    if (verified.deferred) {
        const current = await Payment.findById(payment._id).lean?.() ?? null;
        const until = new Date(current?.metadata?.payu_verification?.retry_after_until || 0).getTime();
        const retryAfterMs = Number.isFinite(until) && until > Date.now() ? until - Date.now() : 15 * 1000;
        return { state: "UNKNOWN", retryAfterMs };
    }
    return { state: verified.status }; // FAILED, or PENDING / not found at PayU
}

const createOrderForAdd = async (req, res) => {
    let walletLockToken = null;
    let walletLockDealerId = null;
    try {
        let tokenData = {};
        try {
            tokenData = jwt_decode(req.headers.token);
        } catch (_) {
            return res.status(401).json({ success: false, message: "Invalid or missing token" });
        }

        const { user_id: tokenUserId, user_type } = tokenData;
        const { dealer_id, amount } = req.body;
        const suppliedIdempotencyKey = String(req.get?.("x-idempotency-key") || req.headers?.["x-idempotency-key"] || req.body?.idempotency_key || "").trim();

        if (suppliedIdempotencyKey && (suppliedIdempotencyKey.length < 8 || suppliedIdempotencyKey.length > 128)) {
            return res.status(400).json({ success: false, code: "INVALID_IDEMPOTENCY_KEY", message: "Invalid idempotency key" });
        }
        // Older installed apps do not send an idempotency key. Keep them
        // compatible; the pending-order reuse below still prevents a second
        // payable checkout for the same dealer and amount.
        const idempotencyKey = suppliedIdempotencyKey || randomBytes(24).toString("hex");

        if (!dealer_id || amount === undefined || amount === null || amount === "") {
            return res.status(400).json({ success: false, message: "dealer_id and amount are required" });
        }

        const parsedAmount = Number(amount);
        if (!Number.isFinite(parsedAmount)) {
            return res.status(400).json({ success: false, message: "amount must be a valid number" });
        }
        if (parsedAmount < 100) {
            return res.status(400).json({
                success: false,
                code: "WALLET_TOPUP_MINIMUM_NOT_MET",
                message: "Minimum wallet deposit amount is ₹100.",
            });
        }
        const topupAmount = Number(parsedAmount.toFixed(2));

        // Dealer can only top up their own wallet
        if (user_type === 2 && tokenUserId !== dealer_id) {
            return res.status(403).json({ success: false, message: "Dealers can only top up their own wallet" });
        }

        if (!payu.getPayuConfig()) {
            return res.status(503).json({ success: false, message: "Online wallet top-up is not configured yet" });
        }

        const dealer = req.dealer || await Dealer.findById(dealer_id);
        if (!dealer) {
            return res.status(404).json({ success: false, message: "Dealer not found" });
        }

        const lockNow = new Date();
        walletLockToken = randomBytes(16).toString("hex");
        walletLockDealerId = dealer._id;
        const lockedDealer = await Dealer.findOneAndUpdate(
            {
                _id: dealer._id,
                $or: [
                    { walletTopupOrderLockUntil: null },
                    { walletTopupOrderLockUntil: { $exists: false } },
                    { walletTopupOrderLockUntil: { $lte: lockNow } },
                ],
            },
            { $set: { walletTopupOrderLockToken: walletLockToken, walletTopupOrderLockUntil: new Date(lockNow.getTime() + 60000) } },
            { new: true },
        );
        if (!lockedDealer) {
            walletLockToken = null;
            walletLockDealerId = null;
            return res.status(409).json({ success: false, code: "WALLET_TOPUP_IN_PROGRESS", message: "A wallet checkout is already being created. Check the open checkout before trying again." });
        }

        // Serialize distinct device retries too, then reuse any unresolved
        // wallet checkout for this dealer instead of opening another payable.
        // Another unresolved top-up for this dealer (a different idempotency
        // key: second device, old app build, or a checkout closed unpaid):
        //  - created within the reuse window → reuse it (same amount) or 409,
        //    so a double tap never opens a second payable checkout;
        //  - older → reconcile it with PayU first (rate-limited, cached,
        //    leased). Paid → credit it and tell the dealer. Failed or still
        //    unpaid → leave that row untouched and open a fresh checkout.
        //    Unknown (PayU cooldown / check in progress) → 429 Retry-After.
        const ownOrderId = buildWalletTopupOrderId(dealer._id, idempotencyKey);
        // A repeat of this same attempt (double tap / network retry) goes
        // straight to its own order; nothing else is reconciled for it.
        const ownExisting = await Payment.findOne({ orderId: ownOrderId });
        const pending = ownExisting ? null : await Payment.findOne({
            dealer_id: dealer._id,
            payment_type: "WALLET_TOPUP",
            order_status: "PENDING",
            "metadata.gateway": payu.PAYU_GATEWAY,
            orderId: { $ne: ownOrderId },
        }).sort({ createdAt: -1 });
        let reusable = null;
        let reuseRemainingMs = 0;
        if (pending) {
            const ageMs = Date.now() - new Date(pending.createdAt || pending.metadata?.created_at || 0).getTime();
            if (Number.isFinite(ageMs) && ageMs < WALLET_TOPUP_REUSE_WINDOW_MS) {
                reuseRemainingMs = WALLET_TOPUP_REUSE_WINDOW_MS - Math.max(0, ageMs);
                if (Number(Number(pending.orderAmount).toFixed(2)) !== topupAmount) {
                    const retryAfterSeconds = Math.max(1, Math.ceil(reuseRemainingMs / 1000));
                    res.set?.("Retry-After", String(retryAfterSeconds));
                    return res.status(409).json({ success: false, code: "WALLET_TOPUP_PENDING", order_id: pending.orderId, retry_after_seconds: retryAfterSeconds, message: `A wallet checkout was opened moments ago. If you closed it without paying, try again in ${retryAfterSeconds} seconds.` });
                }
                reusable = pending;
            } else {
                const previous = await reconcileStaleWalletTopup(pending, req.app?.get?.("io"));
                if (previous.state === "SUCCESS") {
                    return res.status(409).json({
                        success: false,
                        code: "WALLET_TOPUP_PREVIOUS_SUCCESS",
                        order_id: pending.orderId,
                        amount: pending.orderAmount,
                        wallet_credited: previous.credited,
                        message: `Your previous deposit of ₹${pending.orderAmount} was successful and has been added to your wallet.`,
                    });
                }
                if (previous.state === "UNKNOWN") {
                    const retryAfterSeconds = Math.max(1, Math.ceil(previous.retryAfterMs / 1000));
                    res.set?.("Retry-After", String(retryAfterSeconds));
                    return res.status(429).json({
                        success: false,
                        code: "WALLET_TOPUP_PREVIOUS_UNVERIFIED",
                        order_id: pending.orderId,
                        retry_after_seconds: retryAfterSeconds,
                        message: `We are confirming your previous deposit with PayU. Please try again in ${retryAfterSeconds} seconds.`,
                    });
                }
            }
        }

        // PayU caps txnid at 25 characters; a retry with the same key maps to
        // the same transaction id and Payment.orderId's unique index.
        const orderId = reusable?.orderId || ownOrderId;
        let existing = reusable || ownExisting;
        if (existing) {
            if (String(existing.dealer_id) !== String(dealer._id) || Number(existing.orderAmount.toFixed(2)) !== topupAmount) {
                return res.status(409).json({ success: false, code: "IDEMPOTENCY_KEY_REUSED", message: "This deposit request was already used with different details" });
            }
            if (existing.order_status !== "PENDING") {
                return res.status(409).json({
                    success: false,
                    code: "PAYMENT_REQUEST_ALREADY_PROCESSED",
                    order_id: existing.orderId,
                    payment_status: existing.order_status,
                    message: "This deposit request has already been processed",
                });
            }
        }
        const reused = Boolean(existing);
        const callbackUrl = `${payu.getCallbackBaseUrl()}${TOPUP_CALLBACK_PATH}`;
        const hasStoredCheckoutFields = Boolean(existing?.metadata?.payu_checkout_fields);
        const hasStoredCheckoutAction = Boolean(existing?.metadata?.payu_checkout_action);
        if (existing && hasStoredCheckoutFields !== hasStoredCheckoutAction) {
            return res.status(409).json({
                success: false,
                code: "PAYU_CHECKOUT_URL_INVALID",
                order_id: existing.orderId,
                message: "This PayU checkout is unavailable for the configured payment environment. Please contact support.",
            });
        }
        let checkout = existing?.metadata?.payu_checkout_fields && existing?.metadata?.payu_checkout_action
            ? { action: existing.metadata.payu_checkout_action, fields: existing.metadata.payu_checkout_fields }
            : null;

        if (!checkout) {
            checkout = payu.buildCheckoutRequest({
                txnid: orderId,
                amount: topupAmount,
                productinfo: "Wallet Topup",
                customer: {
                    name: dealer.ownerName || dealer.shopName || "Dealer",
                    email: dealer.email || "dealer@mrbikedoctor.com",
                    phone: dealer.phone || "9999999999",
                },
                udf1: dealer._id.toString(),
                surl: callbackUrl,
                furl: callbackUrl,
            });
        }

        let checkoutProEnvironment;
        try {
            checkoutProEnvironment = payu.getCheckoutProEnvironment(checkout.action);
        } catch (error) {
            // A persisted pending checkout may outlive a merchant environment
            // change. Keep that transaction intact, but never return an action
            // or CheckoutPro environment that conflicts with current config.
            return res.status(409).json({
                success: false,
                code: error?.code || "PAYU_CHECKOUT_URL_INVALID",
                order_id: existing?.orderId || orderId,
                message: "This PayU checkout is unavailable for the configured payment environment. Please contact support.",
            });
        }

        if (!existing) {
            try {
                existing = await Payment.create({
                    orderId,
                    dealer_id: dealer._id,
                    orderAmount: topupAmount,
                    payment_type: "WALLET_TOPUP",
                    order_currency: "INR",
                    order_status: "PENDING",
                    order_token: "payu_checkout",
                    payment_by: "dealer",
                    metadata: {
                        gateway: payu.PAYU_GATEWAY,
                        initiated_by: tokenUserId,
                        created_at: new Date(),
                        idempotency_key: idempotencyKey,
                    },
                });
            } catch (createError) {
                if (createError?.code !== 11000) throw createError;
                existing = await Payment.findOne({ orderId });
                if (!existing || String(existing.dealer_id) !== String(dealer._id) || Number(existing.orderAmount.toFixed(2)) !== topupAmount || existing.order_status !== "PENDING") {
                    return res.status(409).json({ success: false, code: "PAYMENT_REQUEST_ALREADY_PROCESSED", message: "This deposit request has already been processed" });
                }
            }
        }

        // Persist the exact signed form. A retry with the same idempotency
        // key returns the same PayU checkout fields for this payment attempt.
        if (!existing?.metadata?.payu_checkout_fields) {
            await Payment.updateOne(
                { _id: existing._id, order_status: "PENDING" },
                { $set: {
                    "metadata.payu_checkout_action": checkout.action,
                    "metadata.payu_checkout_fields": checkout.fields,
                    "metadata.payu_checkout_callback_url": callbackUrl,
                } },
            );
        } else {
            checkout = {
                action: existing.metadata.payu_checkout_action,
                fields: existing.metadata.payu_checkout_fields,
            };
        }

        try {
            // Recheck the final persisted value as a duplicate-key race can
            // discover a checkout created by another request after the first
            // validation above.
            checkoutProEnvironment = payu.getCheckoutProEnvironment(checkout.action);
        } catch (error) {
            return res.status(409).json({
                success: false,
                code: error?.code || "PAYU_CHECKOUT_URL_INVALID",
                order_id: existing?.orderId || orderId,
                message: "This PayU checkout is unavailable for the configured payment environment. Please contact support.",
            });
        }

        const checkoutPro = payu.buildCheckoutProParams({
            fields: checkout.fields,
            userId: dealer._id.toString(),
            production: checkoutProEnvironment === "0",
        });

        const orderAgeMs = Date.now() - new Date(existing.createdAt || existing.metadata?.created_at || Date.now()).getTime();
        const retryNewAfterSeconds = Number.isFinite(orderAgeMs)
            ? Math.max(0, Math.ceil((WALLET_TOPUP_REUSE_WINDOW_MS - Math.max(0, orderAgeMs)) / 1000))
            : 0;

        return res.status(200).json({
            success: true,
            order_id: orderId,
            gateway: payu.PAYU_GATEWAY,
            reused,
            retry_new_after_seconds: retryNewAfterSeconds,
            // The app POSTs these fields to `action` inside a WebView and
            // closes it once PayU redirects to `callback_url`.
            checkout: { ...checkout, callback_url: existing?.metadata?.payu_checkout_callback_url || callbackUrl },
            // New app builds use CheckoutPro; older Play Store builds ignore
            // this additive field and continue posting `checkout` as before.
            checkout_pro: checkoutPro,
        });

    } catch (error) {
        console.error("createOrderForAdd error:", error.message);
        return res.status(500).json({
            success: false,
            message: "Failed to create wallet top-up order",
        });
    } finally {
        if (walletLockToken && walletLockDealerId) {
            await Dealer.updateOne(
                { _id: walletLockDealerId, walletTopupOrderLockToken: walletLockToken },
                { $unset: { walletTopupOrderLockToken: 1, walletTopupOrderLockUntil: 1 } },
            ).catch((error) => console.error("wallet top-up order lock release failed:", error.message));
        }
    }
};

module.exports = { getBillByBookingId, getAllBills, getUserBillsSimple, getUserBillDetails, getAllPayments, getPaymentById, generateBill, createOrderForAdd, verifyWalletTopupStatus, generateWalletTopupCheckoutProHash, verifyAndRecordWalletTopup, mapPayuMode, buildWalletTopupOrderId };
