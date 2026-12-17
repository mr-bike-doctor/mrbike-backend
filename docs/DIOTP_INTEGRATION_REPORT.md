# DiOTP Authentication Integration Report

**Date:** 17 December 2026
**Scope:** Mr Bike Doctor backend customer and partner authentication only
**Status:** Implemented locally; mocked tests pass; user confirmed Customer and Partner OTP delivery; not deployed

## Executive summary

The active Twilio Verify send and check calls in customer and partner authentication have been replaced with DiOTP calls. The existing API routes, success response shapes, registration flow, JWT generation and session behavior remain in place. No mobile app, admin, booking, pickup, delivery, payment, push notification or Socket.IO source was changed.

The implementation has mocked regression coverage and makes no provider send request during tests. The local backend `.env` has the required variables configured: their presence was verified without displaying values, and the configured base URL matches the documented endpoint. Authenticated read-only `GET /v1/me` returned HTTP 200 and account status `live`; `GET /v1/usage` returned HTTP 200 for 2026-12 with zero attempts, accepted messages, billable units and amount charged. No real OTP was sent. Production remains on the existing deployment until separately approved. The user confirmed production revision `bb3b24f`, VPS path `/var/www/mrbike-backend`, Node.js 18.19.1, and PM2 process `mrbike-backend` (ID 0); DiOTP variables are absent from the production `.env`.

Do not deploy until a controlled test to the user's designated number succeeds and the user separately approves deployment.

## Official DiOTP contract reviewed

The documented API base is `https://api-diotp.diorbit.com/v1`. Requests use JSON and `Authorization: Bearer <DIOTP_API_KEY>`. The API reference documents an `Idempotency-Key` header. The implementation generates a UUID for each logical provider send and reuses it after an ambiguous send result. [Quickstart](https://diotp.diorbit.com/docs/quickstart), [API reference](https://diotp.diorbit.com/docs/api-reference)

| Operation | Documented request | Documented success response | Implementation |
|---|---|---|---|
| Send | `POST /otp/send`; JSON `{to, country_code, channel, purpose, digits}`. `to` is the 10-digit Indian mobile number, `country_code` is `91`, `channel` is `sms`, and supported `digits` values include 4, 6 and 8. | HTTP 200 with `request_id`, `channel`, and `expires_at`. | Sends a four-digit code to match the confirmed four-cell Partner app input. Purpose is `login` for this shared login-or-registration flow. The returned request ID is encrypted before MongoDB persistence. [Send OTP](https://diotp.diorbit.com/docs/send-otp) |
| Verify | `POST /otp/verify`; JSON `{request_id, code}`. The code is sent as a string. | HTTP 200 with matching `request_id`, `verified: true`, and `verified_at`. | Loads and decrypts the request ID from the server-side challenge. JWT issuance requires HTTP 200, `verified === true`, and an exact request ID match. [Verify OTP](https://diotp.diorbit.com/docs/verify-otp) |
| Account status | `GET /me` with the same Bearer authorization. | Account/client status, including Live Mode status. | Read-only check returned HTTP 200 and `client.status=live`; no SMS is sent by this GET endpoint. [API reference](https://diotp.diorbit.com/docs/api-reference) |

The docs describe five-minute OTP expiry and a five-attempt verification limit. Error responses use an error envelope with provider codes; documented cases include invalid/expired/already-verified codes, rate limits, insufficient balance, suspended accounts and unavailable sending. Provider error messages are not returned or logged by this integration. [Error codes](https://diotp.diorbit.com/docs/errors)

The `/guide` URL was unavailable to the browser reader; the API contract above was checked against the linked quickstart, send, verify, errors and API reference pages.

### Final read-only provider verification

- The backend process environment loaded `DIOTP_API_KEY`, `DIOTP_BASE_URL`, `JWT_SECRET` and a MongoDB connection variable. The values were not displayed or written to this report.
- `DIOTP_BASE_URL` matches the documented `https://api-diotp.diorbit.com/v1` base URL.
- Authenticated `GET /v1/me`: HTTP 200; DiOTP returned `client.status=live`. The documentation defines `live` as permission to send to any number. This confirms account-level eligibility; it does not prove delivery to a particular destination or available wallet funds.
- Authenticated `GET /v1/usage`: HTTP 200; 2026-12 reports 0 attempts, 0 accepted, 0 billable units and ₹0.00 charged at the time of the check.
- The documented API reference exposes monthly usage and charge totals, but no wallet-balance endpoint or available-balance field. Current balance therefore remains unknown. A send could still fail for insufficient balance (documented HTTP 402); no send was attempted.
- The send documentation confirms `digits` values 4, 6 or 8. The helper explicitly sends `digits: 4`, matching the Partner app's four-cell OTP input. [API reference](https://diotp.diorbit.com/docs/api-reference), [send OTP docs](https://diotp.diorbit.com/docs/send-otp)

## Implementation details

- `mrbike-backend/helper/diotp.js` contains the small DiOTP client, phone normalization, request/response checks, safe provider error mapping and challenge lifecycle.
- `mrbike-backend/models/authOtpChallenge.js` stores one current challenge per hashed phone, role, account ID and purpose. It stores no OTP or plaintext phone. The provider request ID is encrypted with AES-256-GCM using a key derived from `JWT_SECRET`. `expires_at` is stored, and a TTL index purges a challenge about 30 days after expiry.
- A unique compound index makes initial challenge creation atomic across concurrent sends. Send and verify lock tokens prevent competing requests from replacing a current challenge or consuming a verification twice. The resend cooldown is 30 seconds; the existing phone-based limit (three successful sends per six hours) and middleware limits remain active. DiOTP's documented five-minute expiry and five-attempt limit are also enforced locally.
- Each provider send uses a UUID `Idempotency-Key`. The same key is persisted and reused when a send outcome is ambiguous, so a network retry can resolve the same logical send instead of initiating another charge. Intentional resends after cooldown use a new UUID. A request ID returned by DiOTP is accepted only with a valid `expires_at`.
- Challenge lookups are bound to the normalized phone, `customer` or `partner` role, the server-loaded account ID and purpose `login`. The client cannot choose a DiOTP request ID. Challenge state is single-use; consumed/expired/locked challenges cannot authenticate.
- OTPs are handled as strings and checked as four decimal digits, preserving leading zeroes. The code is never stored or logged. Request headers and provider response bodies are not logged.
- Active Twilio Verify calls were removed from `controller/userAuthController.js` and `controller/dealerAuth.js`. The Twilio package and unrelated legacy Twilio references elsewhere in the repository were not removed.
- The existing Play Store reviewer-account bypass remains unchanged, as requested by the prior scope. It remains a pre-existing security exception and is not a general fallback.
- The encryption and phone-hash key is derived from `JWT_SECRET`; changing that secret invalidates pending DiOTP challenges. Already-issued app JWTs are governed by the existing JWT configuration and were not changed.
- No environment file or credential was changed. The helper reads `DIOTP_API_KEY` server-side and defaults `DIOTP_BASE_URL` to the documented base URL.

## Endpoint and compatibility coverage

| Existing endpoint | Provider operation | Existing contract preserved |
|---|---|---|
| `POST /bikedoctor/userAuth/userLogin` | DiOTP send | URL and customer JSON success body/status behavior retained; user record and referral behavior unchanged. |
| `POST /bikedoctor/userAuth/resendOtp` | DiOTP send with a new challenge after cooldown | URL and `{success, message}` body retained. |
| `POST /bikedoctor/userAuth/otpVerify` | DiOTP verify | URL, customer JWT generation, cookie and response fields retained. |
| `POST /bikedoctor/dealerAuth/signin` | DiOTP send | URL and partner response shape retained; partner record creation unchanged. |
| `POST /bikedoctor/dealerAuth/verifyotp` | DiOTP verify | URL, partner JWT generation and response fields retained. |

No app source was changed, and the endpoint URLs, request fields and response contracts remain compatible with installed app clients. The Partner app source confirms a four-digit OTP input. Customer auth screen source is absent from this checkout, but the Customer app localization says “Please put the 4 digits sent to you” (`mybikeuser/src/component/Localization/localization.json:93`). The helper sends four digits and accepts four-character codes for both roles. No API-contract-driven app update is expected; real Customer and Partner endpoint authentication remains to be verified.

## Tests run

The earlier implementation checks passed:

- Node.js **18.19.1** syntax checks for both controllers, the DiOTP helper, challenge model and both new test files.
- `node test/diotpAuth.test.js` — mocked provider tests passed for request URL/headers/payload, UUID idempotency, encrypted request ID persistence, leading zeroes, retries, phone/role/account binding, expiry, invalid OTP, five attempts, replay protection, concurrent sends, concurrent verification, and provider/network failure. No provider request was sent.
- `node test/authDiOtpControllers.test.js` — mocked controller tests passed for all five existing endpoints, response/JWT shape, resend, invalid partner OTP and existing limiter accounting. No provider request was sent.
- A disposable MongoDB instance bound to `127.0.0.1` started, answered `ping`, created both `AuthOtpChallenge` indexes, and shut down; its temporary database directory was removed. No remote MongoDB was contacted.

The authenticated read-only `/v1/me` and `/v1/usage` checks passed. Existing production sessions are unaffected by this source change because token generation and validation were not changed; actual stored sessions were not inspected.

### Commit-request verification (17 December 2026)

- Exact Node.js 18.19.1 was installed locally and used for the syntax checks, both DiOTP suites, and backend regression commands.
- `node test/diotpAuth.test.js` passed. `node test/authDiOtpControllers.test.js` passed for Customer and Partner flows. Both use mocked providers; neither sends SMS.
- The main `npm test` regression chain stopped at `bookingOtpPrivacy.test.js`, which could not open the absent `mrbike-admin-ui/src/components/Booking/BookingDetailsDialog.jsx`. The remaining main-suite commands were run separately. `serviceEligibility.integration.test.js` also failed its expected-service-list assertion; the tests immediately before and after these failures passed. MongoDB integration tests requiring a dedicated replica set reported their documented skips.
- `npm run test:rsa` completed successfully; its two replica-set integration tests reported their documented skips.
- `git diff --check` passed for the current tracked changes.
- When this workspace run attempted to start live checks, no destination numbers were available and no SMS was sent from this process. The user subsequently confirmed that Customer and Partner OTP messages arrived on their two test numbers, confirming delivery as reported by the user. The OTP values were not requested or recorded, and the user did not report whether code verification/token issuance was completed. The read-only `/v1/me` and `/v1/usage` checks alone do not verify message delivery or authentication.

## Environment requirements

Configure these values in the backend's private runtime environment or secret manager:

```dotenv
DIOTP_API_KEY=<set privately; do not put the value in source control or tickets>
DIOTP_BASE_URL=https://api-diotp.diorbit.com/v1
```

`DIOTP_API_KEY` and `DIOTP_BASE_URL` are present in the backend `.env` in this workspace; the configured base URL matches the documented value. Their values are intentionally omitted. Twilio environment values may remain during the hotfix; these five active customer/partner endpoints no longer read them. Changing the runtime environment requires the backend process to reload its environment.

The production `.env` was reported to lack `DIOTP_API_KEY` and `DIOTP_BASE_URL`. Add those two values privately at deployment. `JWT_SECRET` is also required: the challenge HMAC/encryption key is derived from it, so preserve the existing production value. There is no separate DiOTP encryption-key variable. Do not rotate `JWT_SECRET`, because that would invalidate existing JWTs and pending challenge records.

The authenticated `/v1/me` request was made from the local backend using the private environment key and returned `live`. The read-only usage check returned zero December usage at that time. No destination-specific send eligibility, message delivery, or wallet balance has been verified.

## Production deployment facts

Production details below were supplied from the user's VPS inspection. This workspace independently confirmed that the public API health endpoint returns HTTP 200 from `145.223.19.163`; it did not establish an SSH session.

| Item | Confirmed value |
|---|---|
| VPS | `145.223.19.163`, hostname `srv1165727`, Ubuntu 24.04.3 LTS |
| Backend directory / entry point | `/var/www/mrbike-backend` / `server.js` |
| Process manager | PM2 process `mrbike-backend`, ID `0` |
| Runtime | Node.js 18.19.1, npm 9.2.0 |
| Production Git | branch `main`, revision `bb3b24f`; tracked files clean per user inspection |
| Local base | branch `main`, revision `bb3b24f` |
| Production DiOTP config | `.env` exists; `DIOTP_API_KEY` and `DIOTP_BASE_URL` were absent during user inspection |
| Production untracked data | Environment backups, `fixindex.js`, and uploaded profile images; preserve untouched |

- No new npm dependency or package-lock change is part of the DiOTP implementation. `axios` already exists in backend dependencies; a dependency install is not required for this hotfix.
- Both DiOTP suites passed under Node 18.19.1, matching production.
- The DiOTP backend changes and this report are scoped for the requested commit: `controller/userAuthController.js`, `controller/dealerAuth.js`, `helper/diotp.js`, `models/authOtpChallenge.js`, `test/diotpAuth.test.js`, `test/authDiOtpControllers.test.js`, and `docs/DIOTP_INTEGRATION_REPORT.md`.
- Other working-tree changes are unrelated PayU edits and a `.DS_Store` deletion. Exclude them. The source report in the parent workspace is outside the backend Git repository; this repository-local copy is the integration document for the commit.
- Production persistence adds only the `authotpchallenges` collection and its unique `{phoneHash, role, accountId, purpose}` plus TTL `{purgeAt}` indexes. It does not migrate or rewrite customer, partner, booking, payment, or upload records. `JWT_SECRET` must stay unchanged for existing sessions and challenge decryption.
- The previously supplied number was the literal placeholder `+91XXXXXXXXXX`. The user later confirmed OTP delivery on both designated test numbers; this session did not collect the numbers or OTP values. Code verification/token issuance was not reported. Live tests should use isolated local MongoDB and the existing authentication routes; the backend `.env` points to a remote database and must not be used for that harness.

The backend currently listens on `GET /bikedoctor` for a basic API health response (`Bikedoctor API Working`). That endpoint does not prove OTP provider readiness.

## Controlled test and deployment runbook

### Commit and push status

The user authorized the requested commit and push and subsequently confirmed receipt of both Customer and Partner OTP messages. The commit and push are proceeding. No OTP values or phone numbers are included in this report.

```sh
git add -- controller/userAuthController.js controller/dealerAuth.js helper/diotp.js models/authOtpChallenge.js test/diotpAuth.test.js test/authDiOtpControllers.test.js docs/DIOTP_INTEGRATION_REPORT.md
git diff --cached --check
git diff --cached --name-only
git commit -m "Replace Twilio Verify with DiOTP for customer and partner authentication"
git push origin main
```

Do not use `git add -A` or `git add .`; that would include unrelated local changes. Only run these commands after the controlled Customer and Partner OTP tests pass.

### Production deployment (after approval only)

The production host, path and PM2 name are confirmed above. After the approved commit is pushed, use an authorized SSH session and first verify the target and preserve the existing untracked files. Do not run cleanup/reset commands.

```sh
ssh <approved-ssh-user>@145.223.19.163
cd /var/www/mrbike-backend
git status --short --branch
git rev-parse HEAD
pm2 describe mrbike-backend
git fetch origin main
git diff --name-only HEAD..origin/main
```

Before updating tracked files, make a protected backup of the backend tree (including `.env` and untracked files) outside the repository:

```sh
umask 077
backup_stamp=$(date +%Y%m%d-%H%M%S)
backup_dir="/var/backups/mrbike-backend/$backup_stamp"
sudo install -d -m 700 "$backup_dir"
sudo tar -czf "$backup_dir/backend.tar.gz" -C /var/www/mrbike-backend .
sudo chmod 600 "$backup_dir/backend.tar.gz"
```

Open the existing `.env` with `sudoedit` and add only the missing settings; preserve every existing value and file:

```dotenv
DIOTP_API_KEY=<inject through the approved secret manager; never place in Git>
DIOTP_BASE_URL=https://api-diotp.diorbit.com/v1
```

Keep `JWT_SECRET` unchanged. No dependency installation is needed because package manifests are unchanged. Mongoose auto-indexing is not disabled in the inspected backend configuration; the model declares these additive indexes on the new challenge collection:

```javascript
db.authotpchallenges.createIndex(
  { phoneHash: 1, role: 1, accountId: 1, purpose: 1 },
  { unique: true, name: "phoneHash_1_role_1_accountId_1_purpose_1" }
);
db.authotpchallenges.createIndex(
  { purgeAt: 1 },
  { expireAfterSeconds: 0, name: "purgeAt_1" }
);
```

Do not manually alter existing indexes or user collections. No database migration or reset is required.

After confirming the fast-forward has no untracked-file collision, update and restart the existing process:

```sh
git pull --ff-only origin main
pm2 restart mrbike-backend --update-env
pm2 describe mrbike-backend
curl --fail --silent --show-error https://api.mrbikedoctor.com/bikedoctor
```

The health route confirms API reachability only. Then conduct approved, controlled Customer and Partner authentication checks. Never print the OTP, JWT, API key, or raw `.env` in logs or tickets.

### Rollback

Record the pre-deployment SHA from `git rev-parse HEAD` and retain the protected archive. If auth health fails, use a reviewed revert commit instead of resetting the production checkout:

```sh
# Maintainer checkout, after rollback approval:
git revert --no-edit <diotp-hotfix-commit-sha>
git push origin main

# Production VPS:
cd /var/www/mrbike-backend
git pull --ff-only origin main
pm2 restart mrbike-backend --update-env
curl --fail --silent --show-error https://api.mrbikedoctor.com/bikedoctor
```

Do not overwrite `.env`. Leave the added DiOTP settings in place unless there is a specific reason to remove them; if removal is needed, edit only those two entries with `sudoedit`, preserving all other lines. Do not use `git reset`, `git clean`, or remove untracked backups or uploads. Rolling code back restores Twilio-dependent auth, which remains suspended until Twilio is reactivated.

No production deployment or process restart has been performed. The only live provider API calls made from this workspace were authenticated, read-only `/v1/me` and `/v1/usage` checks; the user separately confirmed delivery of both real OTP messages. OTP code verification/token issuance was not reported. The main backend regression chain has the unrelated failures documented above; the RSA regression suite completed with its documented skips.
