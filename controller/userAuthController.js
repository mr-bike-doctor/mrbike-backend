const path = require('path');
var validation = require('../helper/validation');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const customers = require('../models/customer_model');
const { generateUniqueReferralCode } = require('../utils/referralCodeGenerator');
const { isCustomerTestPhone, isCustomerTestOtpValid } = require('../helper/playStoreTestAccounts');
const { reserveOtpRequest, finalizeSuccessfulOtpRequest, releaseOtpReservation, getOtpLockRetryDetails, getNormalizedPhone } = require('../helper/otpRateLimiter');
const { sendOtp: sendDiOtp, verifyOtp: verifyDiOtp } = require('../helper/diotp');

async function userLogin(req, res) {
    try {
        const { phone, ftoken, device_token } = req.body;

        if (!phone) {
            return res.status(400).json({ success: false, message: "Phone number is required" });
        }

        let user = await customers.findOne({ phone });

        if (!user) {
            const referralCode = await generateUniqueReferralCode(customers);
            user = new customers({ phone, ftoken, device_token, isVerified: false, referralCode });
            if (isCustomerTestPhone(phone)) user.isPlayStoreTestAccount = true;
            await user.save({ validateModifiedOnly: true });
        } else {
            user.device_token = device_token || user.device_token;
            user.ftoken = ftoken || user.ftoken;
            await user.save({ validateModifiedOnly: true });
        }

        // Google Play Review Test Account
        // Do not remove without replacing the Play Store testing process.
        // Fixed reviewer number: no OTP is actually sent —
        // the app-side verify step accepts only the hardcoded OTP for this number.
        if (isCustomerTestPhone(phone)) {
            const isNew = !user.isVerified;
            return res.status(isNew ? 201 : 200).json({
                success: true,
                message: "OTP sent to your mobile.",
                user: { phone: user.phone, isVerified: user.isVerified },
            });
        }

        const phoneNumber = getNormalizedPhone(phone);

        const reservation = await reserveOtpRequest(phoneNumber);
        if (!reservation.allowed) {
            const retryDetails = getOtpLockRetryDetails(reservation.lockedUntil);
            if (retryDetails.retryAfterSeconds) res.set?.("Retry-After", String(retryDetails.retryAfterSeconds));
            return res.status(429).json({
                success: false,
                ...retryDetails,
            });
        }

        try {
            const sendResult = await sendDiOtp({
                phone: phoneNumber,
                role: 'customer',
                accountId: user._id,
                purpose: 'login',
                idempotencyKey: req.headers['idempotency-key'],
            });
            if (sendResult.reused) await releaseOtpReservation(phoneNumber);
            else await finalizeSuccessfulOtpRequest(phoneNumber);
        } catch (otpError) {
            await releaseOtpReservation(phoneNumber);
            throw otpError;
        }

        const isNew = !user.isVerified;
        return res.status(isNew ? 201 : 200).json({
            success: true,
            message: "OTP sent to your mobile.",
            user: { phone: user.phone, isVerified: user.isVerified },
        });
    } catch (error) {
        console.error("userLogin error:", error?.code || error?.name || "unknown");
        const statusCode = error.statusCode === 429 ? 429 : error.statusCode === 400 ? 400 : 500;
        res.status(statusCode).json({ success: false, message: error.statusCode ? error.message : "Internal server error" });
    }
}

async function otpVerify(req, res) {
    try {
        const { phone, otp, ftoken, device_token } = req.body;

        if (!phone || !otp) {
            return res.status(400).json({ success: false, message: "Phone and OTP are required" });
        }

        // Google Play Review Test Account
        // Do not remove without replacing the Play Store testing process.
        // Fixed reviewer number: bypasses the SMS provider entirely and only ever
        // succeeds for the exact hardcoded OTP below. The account is
        // auto-created with minimum fields if it doesn't already exist so
        // reviewers never depend on prior app state. No SMS is sent and no
        // provider quota is consumed for this number.
        if (isCustomerTestPhone(phone)) {
            if (!isCustomerTestOtpValid(phone, otp)) {
                return res.status(400).json({ success: false, message: "Incorrect OTP" });
            }

            let user = await customers.findOne({ phone });
            if (!user) {
                user = new customers({ phone, isVerified: true, isPlayStoreTestAccount: true });
            }
            user.isVerified = true;
            user.isPlayStoreTestAccount = true;
            if (device_token) user.device_token = device_token;
            if (ftoken) user.ftoken = ftoken;
            await user.save({ validateModifiedOnly: true });

            const hasProfile = user.isProfile || (user.first_name && user.first_name.trim().length > 0);
            const token = validation.generateUserToken(user._id, 'logged', 4);
            return res.status(200)
                .cookie("token", token, { expires: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000), httpOnly: true })
                .json({ success: true, message: "OTP verified successfully", token, user_id: user._id, isProfile: hasProfile });
        }

        const user = await customers.findOne({ phone });
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        const verification = await verifyDiOtp({
            phone,
            otp,
            role: 'customer',
            accountId: user._id,
            purpose: 'login',
        });

        if (!verification.verified) {
            return res.status(400).json({ success: false, message: "Incorrect OTP" });
        }

        user.isVerified = true;
        if (device_token) user.device_token = device_token;
        if (ftoken) user.ftoken = ftoken;
        await user.save({ validateModifiedOnly: true });

        const hasProfile = user.isProfile || (user.first_name && user.first_name.trim().length > 0);

        const token = validation.generateUserToken(user._id, 'logged', 4);
        return res.status(200)
            .cookie("token", token, { expires: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000), httpOnly: true })
            .json({ success: true, message: "OTP verified successfully", token, user_id: user._id, isProfile: hasProfile });
    } catch (error) {
        console.error("otpVerify error:", error?.code || error?.name || "unknown");
        const statusCode = error.statusCode === 429 ? 429 : error.statusCode === 400 ? 400 : 500;
        res.status(statusCode).json({ success: false, message: error.statusCode ? error.message : "Internal server error" });
    }
}

async function resendOtp(req, res) {
    try {
        const { phone } = req.body;
        if (!phone) {
            return res.status(400).json({ success: false, message: "Phone number is required" });
        }

        const user = await customers.findOne({ phone });
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        // Google Play Review Test Account
        // Do not remove without replacing the Play Store testing process.
        // Fixed reviewer number: OTP is a hardcoded constant, so there is
        // nothing to resend and the SMS provider must never be hit for this number.
        if (isCustomerTestPhone(phone)) {
            return res.status(200).json({ success: true, message: "OTP sent successfully" });
        }

        const phoneNumber = getNormalizedPhone(phone);

        const reservation = await reserveOtpRequest(phoneNumber);
        if (!reservation.allowed) {
            const retryDetails = getOtpLockRetryDetails(reservation.lockedUntil);
            if (retryDetails.retryAfterSeconds) res.set?.("Retry-After", String(retryDetails.retryAfterSeconds));
            return res.status(429).json({
                success: false,
                ...retryDetails,
            });
        }

        try {
            const sendResult = await sendDiOtp({
                phone: phoneNumber,
                role: 'customer',
                accountId: user._id,
                purpose: 'login',
                idempotencyKey: req.headers['idempotency-key'],
            });
            if (sendResult.reused) await releaseOtpReservation(phoneNumber);
            else await finalizeSuccessfulOtpRequest(phoneNumber);
        } catch (otpError) {
            await releaseOtpReservation(phoneNumber);
            throw otpError;
        }

        res.status(200).json({ success: true, message: "OTP sent successfully" });
    } catch (error) {
        console.error("resendOtp error:", error?.code || error?.name || "unknown");
        const statusCode = error.statusCode === 429 ? 429 : error.statusCode === 400 ? 400 : 500;
        res.status(statusCode).json({ success: false, message: error.statusCode ? error.message : "Internal server error" });
    }
}


module.exports = { userLogin, otpVerify, resendOtp };
