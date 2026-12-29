# Threat model: customer authentication

> 2026-12-12 · Covers `src/modules/user-auth`, `src/shared/security` and the customer audit events at server commit `418bc95` plus the phase-5 changes.
> Decisions referenced (UA-01…UA-25) are in `../../PRODUCT_DECISIONS.md` Part E. Staff authentication has its own model in `threat-model-staff-auth.md`.
> "Test" cites the test that proves a control; "Not tested" is stated where it is so.
> The customer web BFF (`scopewise-web`) is built (web `5a60d23`); items marked _pending web_ are covered there.

## 1. What is protected

| Asset                                                 | Why it matters                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------ |
| Customer passwords (Argon2id in `users.passwordHash`) | Account takeover, reuse elsewhere                                        |
| Session tokens (raw token only in the web BFF cookie) | Possession is full access as that customer                               |
| Verification codes and reset tokens (hashed at rest)  | Possession lets someone verify or take over an account                   |
| `USER_BFF_SECRET`                                     | Proves a request came from the web BFF and unlocks the trusted client IP |
| Google link (`users.googleSubject`)                   | Sign-in without a password                                               |
| Customer emails and names                             | Phishing; enumeration                                                    |
| Audit log                                             | Accountability                                                           |
| SMTP quota and the database                           | Abuse target for fake sign-ups                                           |

## 2. Architecture and trust boundaries

```
Browser ──(cookie, HTTPS)──▶ Web Next.js server (BFF) ──(secret + bearer, HTTPS)──▶ API ──▶ MongoDB
                                   │                                                  ├─▶ SMTP
                                   └─ Turnstile widget token                          └─▶ Google keys (JWKS)
```

1. **Browser → BFF**: `HttpOnly`, `SameSite=Lax` cookie (Lax so email links arrive signed in, UA-16), Origin check on every action. Remember me sets a 30-day cookie, otherwise a browser-session cookie (UA-17).
2. **BFF → API:** `X-User-Bff-Key`; the forwarded IP and user agent are trusted only after it matches. The customer and staff secrets differ.
3. **API → MongoDB:** tokens, codes and sessions hashed; each state change and its audit event share one transaction (UA-25).
4. **API → Google:** ID tokens are verified locally against Google's published keys (cached up to the `max-age`).

Attackers considered: an anonymous client calling the API directly; a bot creating accounts; someone who knows a victim's email; someone who steals an email, a log or a cookie; a suspended customer with an old token; a customer probing another customer's data.

## 3. Threats and controls (STRIDE)

### Spoofing

| #   | Threat                                                | Control                                                                                                                                                                                                                                                                                              | Evidence                                                                            | Residual risk                                                                                     |
| --- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| S-1 | Calling the API directly, skipping the BFF            | `requireUserBff` on every route; constant-time compare; 503 when unset; required in production                                                                                                                                                                                                       | Test: matrix, every endpoint rejects no key, wrong key and the staff key            | One shared secret; no rotation procedure yet                                                      |
| S-2 | Password guessing and stuffing                        | Argon2id; per-IP block after 5 failures in 15 min; per-email delay 1 s doubling to 30 s, also for unknown emails; no account lock (UA-08)                                                                                                                                                            | Tests: `user-auth-flow` (delay), `login-throttle` shared with staff                 | Distributed slow guessing. 2FA for customers is not planned yet                                   |
| S-3 | Guessing the 6-digit code                             | 5 tries then locked until a new code; 10 minute life; spent once; new code only after 30 s and at most 5 an hour; per-IP limit                                                                                                                                                                       | Tests: `user-auth-flow` (lock, single use, expiry, caps)                            | 1 in 200,000 per code across 5 tries; mitigated by the limits above                               |
| S-4 | Forged Google token                                   | Local RS256 verification, `iss`, `aud`, expiry, `email_verified`; `alg` fixed to RS256; unknown `kid` refused                                                                                                                                                                                        | Tests: `google-token-verifier` (8)                                                  | Trust in Google; JWKS fetch failure refuses sign-in (fails closed)                                |
| S-5 | Pre-hijack: attacker registers a victim's email first | Sign-up of a pending address can be redone by the real owner, replacing the password; the code goes only to the mailbox; Google proof of the mailbox takes over a pending account: password, name, role and terms are replaced, the code and reset tokens are deleted, the owner is emailed (UA-13a) | Tests: `user-auth-flow` (redo), `user-auth-google` (takeover, old password refused) | Verified-Google users (`email_verified`) are trusted; a Google account compromise is out of scope |
| S-6 | Staff token used as customer, or the reverse          | Separate collections, separate secrets and middleware                                                                                                                                                                                                                                                | Test: `user-authorization-matrix` ("stay apart")                                    | None known                                                                                        |
| S-7 | Takeover through a Google account whose email changed | Linked accounts are found by Google `sub`, not by email                                                                                                                                                                                                                                              | Test: `user-auth-google` (changed email)                                            | None known                                                                                        |

### Tampering

| #   | Threat                        | Control                                                                     | Evidence                                                | Residual risk                                                            |
| --- | ----------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------ |
| T-1 | Changing a role after sign-up | Role lives in `user_roles`, written only at sign-up; no endpoint changes it | Not tested directly; no route exists (matrix inventory) | Future role features need their own review                               |
| T-2 | Mass assignment on sign-up    | Zod schemas whitelist fields; status is never client-set                    | Test: sign-up validation                                | None known                                                               |
| T-3 | Editing audit history         | `audit_events` rejects update and delete in the model layer                 | Test: `staff-audit.db`                                  | A DB admin can still edit; restricted DB role (AUDIT-07) is not approved |

### Repudiation

| #   | Threat              | Control                                                                                                                                                                                                                        | Evidence                                                         | Residual risk                                    |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------ |
| R-1 | "I never signed in" | 11 customer events audited (sign-up, verify, login ok/fail, logout, logout-all, session revoked, reset requested/completed, password changed, Google link) with ip, user agent and request id; one transaction with the change | Tests: `user-auth-flow`, `user-auth-password`, `user-audit-read` | Resend-code and expired sessions are not audited |

### Information disclosure

| #   | Threat                                          | Control                                                                                                                                                                                                                    | Evidence                                                         | Residual risk                                                                                                                                               |
| --- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I-1 | Enumerating emails                              | Sign-up, resend, forgot and verify answer identically for known and unknown emails; known active emails get a notice mail; unknown, wrong password, suspended all return the same 401; password hashing runs on every path | Tests: `user-auth-flow` (identical bodies), `user-auth-password` | `403 EMAIL_NOT_VERIFIED` appears only after the correct password; Google sign-in shows "unfinished sign-up" only to someone who proves they own the mailbox |
| I-2 | Secrets in the database                         | Only hashes of codes, tokens and sessions; password Argon2id                                                                                                                                                               | Tests: hash checks                                               | A DB dump exposes hashes of live 6-digit codes briefly (10 min)                                                                                             |
| I-3 | Secrets in logs and audit                       | Audit metadata is allow-listed per event; passwords, tokens, codes never stored; development-only logging of codes and links, off in production                                                                            | Test: `audit.test` allow-list; code review                       | A misconfigured production `NODE_ENV` would log codes                                                                                                       |
| I-4 | Reading another customer's sessions             | Listing is by caller id; revoking an id that is not yours returns 404                                                                                                                                                      | Test: `user-auth-password` (own sessions)                        | None known                                                                                                                                                  |
| I-5 | Reset or verify link leaking through a referrer | Link tokens are single use and short lived; the web reset-password and export pages send `Referrer-Policy: no-referrer`                                                                                                    | Web page metadata (`reset-password`, `account/export`)           | Other pages that show tokens would need the same header                                                                                                     |

### Denial of service

| #   | Threat                                                  | Control                                                                                                                                                                                        | Evidence                                                                                                 | Residual risk                                                                                                                                         |
| --- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-1 | Bots creating accounts to exhaust SMTP and the database | Turnstile `verifyCaptcha` on sign-up, resend and forgot (UA-09), required in production; action (`signup`/`resend`/`forgot`) and optional hostname validation; per-IP limits; code resend caps | Tests: `captcha` (7), env schema, web `auth-gate`; per-route limiters; widget rendered in `AuthGate.tsx` | Browser auto-complete/extension blocking Cloudflare shows an explicit retry state; production sign-up fails closed when a token is missing or invalid |
| D-2 | Locking a victim out by failing their login             | Delays, not locks; failures are per email hash, so the victim waits at most 30 s                                                                                                               | Test: delay without lock                                                                                 | An attacker can keep a victim at the 30 s delay                                                                                                       |
| D-3 | Argon2 CPU exhaustion                                   | Per-IP limits; password length capped at 128                                                                                                                                                   | Tests: validation                                                                                        | Many IPs can still burn CPU                                                                                                                           |

### Elevation of privilege

| #   | Threat                                             | Control                                                                                           | Evidence                                                                | Residual risk                                                |
| --- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------ |
| E-1 | A customer reaching staff features                 | Different BFF key, session store and middleware; staff routes need a staff session and permission | Test: matrix (customer token refused by every protected staff endpoint) | None known                                                   |
| E-2 | Suspended or pending account keeps access          | Status re-checked on every request                                                                | Test: matrix (pending, suspended, signed-out)                           | Admin suspend action does not exist yet (UA-04 policy later) |
| E-3 | Old devices stay signed in after a password change | Reset ends every session; change keeps only the current one                                       | Test: `user-auth-password`                                              | None known                                                   |

## 4. Residual risks and launch blockers

1. **Web BFF and Turnstile widget** exist (web `features/auth`, BFF routes); deployment must set `TURNSTILE_SECRET_KEY`, `TURNSTILE_SITE_KEY` and preferably `TURNSTILE_EXPECTED_HOSTNAMES` (D-1, I-5, S-1).
2. **Production indexes** are created by `pnpm indexes:sync` (`autoIndex` is off; production refuses to start without them): `users` (email, googleSubject partial), `user_roles`, `user_sessions`, `user_tokens`, `user_verification_codes`, `user_login_attempts`.
3. **`TRUST_PROXY`** depends on hosting; wrong values weaken IP limits.
4. **Terms and Privacy** are drafts (`draft-1`).
5. **No customer 2FA** and no account deletion or data export (UA-22).
6. **Email change** is not supported, so a lost mailbox needs support tooling that does not exist (impersonation X-AUTH-08 stays off).
7. `USER_BFF_SECRET` has no rotation procedure.

## 5. Verification summary

Customer tests at this commit: `user-auth-session`, `user-auth-flow` (21), `user-auth-password` (12), `user-auth-google` (9), `google-token-verifier` (8), `captcha` (5), `user-authorization-matrix` (32), `user-audit-read` (1). Run `pnpm test:db` and `pnpm verify`.

## Audit and deletion (DS-05)

Customer audit events never store an email address. A failed sign-in for an unknown or mistyped address keeps `actorEmailHash`, an HMAC-SHA-256 of the lower-cased address keyed by `AUDIT_EMAIL_HASH_KEY` (required in production). Support can hash an address to find its events; nobody can read an address back, so deleting an account leaves no address in the append-only log. Staff events keep the address, because staff are employees. Changing the key stops old hashes from matching new ones, so rotate it only deliberately. Events written before this change may still hold a plain address; they follow the 1-year retention (SA-23).

## Deletion and export (DS-02…DS-09)

| Risk                                       | Control                                                                                                                                                                                                                                   | Test                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| A stolen session deletes the account       | Password (or a fresh Google ID token for the same Google subject) is needed; 14-day waiting period; confirmation email; signing in cancels it                                                                                             | `user-data-rights.db.test.ts` |
| A stolen session downloads personal data   | The data is only reachable with a one-time token that was emailed to the account address, valid 24 h, spent on first use, tied to the account                                                                                             | same file                     |
| Erasure leaves personal data behind        | Email, name, phone, password hash, Google link, preferences, sessions, tokens, roles and codes are removed; the row stays as `deleted` so other records keep a valid reference; audit events hold only the user id and a keyed email hash | same file                     |
| Export leaks other people's or secret data | Contains only the caller's own record; never the password hash; IPs are shortened to the network                                                                                                                                          | same file                     |
| Repeated requests used for email spam      | 10 requests per 15 minutes per IP for these routes; one export link per minute per account                                                                                                                                                | same file                     |

The erase job (`user-erasure`, hourly, lease-protected) is the only code that erases. Finance records and project data are not modelled yet (DS-11): each module must add its own export and erase step when it is built.
