# Security Summary

This application has been hardened against unauthorized external link scanning, automated scraping, direct API harvesting, cross-origin data extraction, authentication bypasses, and privilege escalation:

- **Authenticated Backend API Access & Session Signing**: All `/api/db/*`, `/api/db-batch/*`, `/api/db/events` (SSE), and `/api/gemini/chat` endpoints reject unauthenticated requests (`401 Unauthorized`). Sessions are issued as HMAC-SHA256 signed tokens (`HttpOnly`, `Partitioned`, `SameSite=None` on HTTPS) alongside in-memory bearer tokens, with active token revocation on sign-out and origin + custom-header validation on cookie-authenticated mutations.
- **No Unauthenticated Pre-Login Scanning & Demo Removal**: Removed the `Quick Demo Login` bypass (`demo_app_user`), unauthenticated user/branch directory queries on the login screen, and unauthenticated fallback activity logs. First-run initialization uses a one-time `/api/auth/claim-admin` setup lock that closes permanently once the initial administrator exists.
- **Role-Based & Branch-Scoped Data Isolation**:
  - Financial, ledger, payroll, employee, attendance, and cashbook records are strictly scoped to the signed-in user's assigned branch unless the user is `super_admin`.
  - User account lists are restricted to admins (`super_admin` or branch-scoped `branch_admin`), and credential fields (`offlinePasswordHash`, `offlinePassword`) are scrubbed from all responses and write payloads.
  - Sensitive settings (`settings`, `branches`) can only be modified by `super_admin`.
- **Anti-Scanner, Strict CORS, & Search Engine Blocking**:
  - Replaced permissive wildcard CORS with strict host / `ALLOWED_ORIGIN` / local POS allowlisting (`403` on untrusted origins).
  - Added automated signature filtering for known vulnerability scanners, per-IP and per-account rate limiting on login/PIN endpoints (`429`), and temporary IP auto-banning after repeated unauthorized API probes.
  - Added `robots.txt` (`Disallow: /`) and `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` headers on backend and static responses.
- **Eliminated Hardcoded Passwords & Secret Leakage**: Removed all hardcoded client credentials and feature PINs (`admin123`, `manzoor123`, `superadmin@@`), moved feature unlock verification to `/api/auth/verify-feature-pin` backed by `scrypt` / environment variables / Firebase re-authentication, removed `GEMINI_API_KEY` injection from client bundles, and replaced unsafe popup/HTML print writers with declarative React print targets.
- **Hardened Cloud Database Rules**: Tightened Firestore access control so only registered staff/admin accounts can read/write business data within their permitted roles and branch scope, while preventing non-admin privilege escalation.

## PoC Verification

Each vulnerability path that could allow someone with the software link (or another scraping tool) to extract data was checked against the hardened implementation:

1. **Unauthenticated Link / API Scraping Attempt (Direct `GET /api/db/query` or `POST /api/db/query`)**:
   - *Test*: External tool sends `POST /api/db/query` with `{"collectionName":"sales"}` or `{"collectionName":"customers"}` without a valid session cookie or signed bearer token.
   - *Result*: Server responds immediately with `401 Unauthorized` (`Authentication required. Please sign in to access system data.`), `Cache-Control: no-store`, and after 15 failed probes locks that IP with `429 Too many unauthorized requests`. Zero business records are returned.
2. **External Web App Cross-Origin Fetch (`Origin: https://scanner.example.com`)**:
   - *Test*: A third-party website opened by a user embeds script calls to `/api/db/query`, `/api/db/delta`, or `/api/db/events` with `Origin: https://scanner.example.com`.
   - *Result*: CORS validation rejects the foreign origin before any route handler executes (`403 Cross-origin access is forbidden`).
3. **Demo / Hardcoded Backdoor Login Bypass**:
   - *Test*: Attacker attempts to invoke demo mode (`sessionStorage.setItem('demo_app_user', ...)`), log in with default credentials (`admin@manzoor.com` / `admin123` or branch `manzoor123`), or unlock Profit & Loss / Settings using hardcoded client strings (`superadmin@@` / `admin123`).
   - *Result*: Demo login UI and context handler do not exist; `AuthContext` clears any stale `demo_app_user` key and ignores unverified local flags; `/api/auth/offline-login` rejects hardcoded default strings with `401`; feature PIN checks validate server-side via `/api/auth/verify-feature-pin` (`403` on wrong password, `429` on brute-force).
4. **Offline / Firebase Token Forge or User Account Enumeration**:
   - *Test*: Attacker inspects browser bundle/network on `/login` looking for pre-login user lists, API keys (`GEMINI_API_KEY`), or attempts `/api/auth/firebase-session` with an unregistered/forged token.
   - *Result*: Pre-login `/login` performs zero database queries; client JS bundle contains zero server API keys; `firebase-admin/auth` rejects forged tokens (`401`); unregistered users on initialized instances receive `403`; user password hashes are stripped from `/api/db/*` responses and blocked in database rules.
5. **Realtime Event Stream Harvesting (`GET /api/db/events`)**:
   - *Test*: Automated client connects directly to `/api/db/events` or passes a forged `?ticket=` query parameter.
   - *Result*: Connection is rejected (`401`) unless accompanied by a valid signed 60-second SSE ticket from `/api/auth/sse-ticket` or an authenticated session.
