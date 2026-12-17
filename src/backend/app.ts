import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { App as FirebaseAdminApp, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import {
  isAllowedCollection,
  getActiveDbDialect,
  dbGetDoc,
  dbQueryDocs,
  dbAddDoc,
  dbAddDocWithMeta,
  dbSetDoc,
  dbUpdateDoc,
  dbDeleteDoc,
  dbBatchUpsert,
  dbBatchMigrate,
  dbPreviewNextInvoice,
  dbAllocateNextInvoice,
  dbBatchTransaction,
  dbGetSyncVersions,
  dbGetSyncDeltas,
  subscribeToSyncEvents,
  ensureRealtimeEventBridge,
} from './dbAdapter.js';

export const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '50mb' }));

// ============================================================================
// Security Configuration, Session Signing & Firebase Admin Token Verifier
// ============================================================================

const SUPER_ADMIN_EMAILS = new Set([
  'admin@manzoor.com',
  'mainbranch@manzoor.com',
  'clintkarachi@gmail.com',
]);

const VALID_ROLES = new Set([
  'super_admin',
  'branch_admin',
  'staff',
  'billing_only',
  'limited_access',
  'sales_stock_only',
  'online_team',
  'new_limited_access',
  'cashier',
  'online_sale_login',
]);

const FINANCIAL_BRANCH_SCOPED_COLLECTIONS = new Set([
  'sales',
  'purchases',
  'ledger',
  'expenses',
  'payroll',
  'employees',
  'attendance',
  'ownerTransactions',
  'dailyOpeningCash',
  'employeePurchases',
  'employeeReturns',
]);

const DEFAULT_TENANT_ID = 'CzUMfpmdGJWpFhJYaFdjRBGI1vH3';
const SESSION_COOKIE_NAME = 'mc_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const SSE_TICKET_TTL_SECONDS = 60; // 60 seconds

// Ephemeral CSPRNG fallback guarantees zero hardcoded secret literals when SESSION_SECRET env is unset
const RUNTIME_SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

const revokedTokenJtis = new Map<string, number>();

function getPrimaryFirebaseProjectId(): string | null {
  const envId = process.env.VITE_FIREBASE_PROJECT_ID?.trim();
  if (envId) return envId;
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed?.projectId && !String(parsed.projectId).includes('remixed')) {
        return String(parsed.projectId);
      }
    }
  } catch {
    // Ignore missing config in custom DB-only environments
  }
  return null;
}

const adminAppCache = new Map<string, FirebaseAdminApp>();

function getFirebaseAdminAppForProject(projectId: string): FirebaseAdminApp {
  const cleanId = projectId.trim();
  const cached = adminAppCache.get(cleanId);
  if (cached) return cached;

  const appName = `verifier-${cleanId}`;
  let fbApp: FirebaseAdminApp;
  try {
    fbApp = getApps().some((a) => a.name === appName)
      ? getApp(appName)
      : initializeApp({ projectId: cleanId }, appName);
  } catch {
    fbApp = getApp(appName);
  }
  adminAppCache.set(cleanId, fbApp);
  return fbApp;
}

async function verifyFirebaseIdToken(idToken: string) {
  const candidateProjectIds: string[] = [];
  const primaryId = getPrimaryFirebaseProjectId();
  if (primaryId) candidateProjectIds.push(primaryId);

  try {
    const branches = await dbQueryDocs('branches');
    for (const b of branches) {
      const bPid = b?.data?.firebaseConfig?.projectId;
      if (bPid && typeof bPid === 'string' && !candidateProjectIds.includes(bPid.trim())) {
        candidateProjectIds.push(bPid.trim());
      }
    }
  } catch {
    // DB might be initializing on fresh start
  }

  let lastError: any = null;
  for (const pid of candidateProjectIds) {
    try {
      const adminApp = getFirebaseAdminAppForProject(pid);
      const decoded = await getAuth(adminApp).verifyIdToken(idToken);
      return decoded;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Invalid Firebase ID token');
}

interface AuthSessionUser {
  uid: string;
  email: string | null;
  name: string;
  role: string;
  branchId: string | null;
  tenantId: string;
  jti?: string;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer {
  const pad = (4 - (input.length % 4)) % 4;
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad);
  return Buffer.from(normalized, 'base64');
}

function signToken(
  payload: Record<string, any>,
  ttlSeconds: number
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    jti: payload.jti || crypto.randomBytes(16).toString('hex'),
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const bodyB64 = base64UrlEncode(JSON.stringify(fullPayload));
  const data = `${headerB64}.${bodyB64}`;
  const sig = crypto
    .createHmac('sha256', RUNTIME_SESSION_SECRET)
    .update(data)
    .digest();
  return `${data}.${base64UrlEncode(sig)}`;
}

function verifySignedToken(token: string, expectedKind: 'session' | 'sse'): any | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, bodyB64, sigB64] = parts;
  const data = `${headerB64}.${bodyB64}`;
  const expectedSig = crypto
    .createHmac('sha256', RUNTIME_SESSION_SECRET)
    .update(data)
    .digest();

  let providedSig: Buffer;
  try {
    providedSig = base64UrlDecode(sigB64);
  } catch {
    return null;
  }

  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(bodyB64).toString('utf8'));
    if (!payload || payload.kind !== expectedKind) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
    if (payload.jti && revokedTokenJtis.has(payload.jti)) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isHttpsRequest(req: express.Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || xfProto === 'https';
}

function setSessionCookie(req: express.Request, res: express.Response, token: string) {
  const secure = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/api',
    'HttpOnly',
    `Max-Age=${SESSION_TTL_SECONDS}`,
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure');
    parts.push('Partitioned');
  }
  res.append('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: express.Request, res: express.Response) {
  const secure = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/api',
    'HttpOnly',
    'Max-Age=0',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure');
    parts.push('Partitioned');
  }
  res.append('Set-Cookie', parts.join('; '));
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ============================================================================
// Origin Validation, Security Headers & Anti-Scanner Rate Limiting
// ============================================================================

function getClientIp(req: express.Request): string {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.ip || req.socket?.remoteAddress || 'unknown';
}

function isAllowedOrigin(req: express.Request, originRaw: string): boolean {
  const origin = originRaw.trim().replace(/\/+$/, '').toLowerCase();
  if (!origin) return false;

  // Allow same-host origins (handles localhost, Cloud Run, Vercel, custom domains)
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();

  if (rawHost) {
    if (origin === `https://${rawHost}` || origin === `http://${rawHost}`) {
      return true;
    }
  }

  // Allow explicit operator-configured origins via ALLOWED_ORIGIN env
  const envOrigins = (process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
  if (envOrigins.includes(origin)) {
    return true;
  }

  // Allow native Capacitor / local offline POS origins only
  if (
    origin === 'capacitor://localhost' ||
    origin === 'ionic://localhost' ||
    origin === 'http://localhost' ||
    origin === 'https://localhost' ||
    origin === 'http://localhost:3000' ||
    origin === 'http://127.0.0.1:3000'
  ) {
    return true;
  }

  return false;
}

const SCANNER_USER_AGENT_RE =
  /\b(sqlmap|nikto|nmap|masscan|gobuster|dirbuster|feroxbuster|wpscan|nuclei|zgrab|nessus|openvas|acunetix|netsparker|appscan|w3af|skipfish|havij|jaeles)\b/i;

interface RateBucket {
  count: number;
  resetAt: number;
}

const authRateBuckets = new Map<string, RateBucket>();
const probeBanMap = new Map<string, number>();
const probeFailBuckets = new Map<string, RateBucket>();

function consumeRateLimit(
  bucketMap: Map<string, RateBucket>,
  key: string,
  limit: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const existing = bucketMap.get(key);
  if (!existing || existing.resetAt <= now) {
    bucketMap.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  existing.count += 1;
  if (existing.count > limit) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of authRateBuckets.entries()) {
    if (v.resetAt <= now) authRateBuckets.delete(k);
  }
  for (const [k, v] of probeFailBuckets.entries()) {
    if (v.resetAt <= now) probeFailBuckets.delete(k);
  }
  for (const [k, exp] of probeBanMap.entries()) {
    if (exp <= now) probeBanMap.delete(k);
  }
  const nowSec = Math.floor(now / 1000);
  for (const [jti, exp] of revokedTokenJtis.entries()) {
    if (exp <= nowSec) revokedTokenJtis.delete(jti);
  }
}, 5 * 60 * 1000).unref?.();

// Apply strict security headers globally (never emit X-Frame-Options so preview iframe stays intact)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  // Block known exploit/vulnerability scanner signatures
  const ua = String(req.headers['user-agent'] || '');
  if (req.path.startsWith('/api/') && SCANNER_USER_AGENT_RE.test(ua)) {
    return res.status(403).json({ error: 'Access denied' });
  }

  // Strict CORS check without wildcard reflection
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim()) {
    if (!isAllowedOrigin(req, originHeader)) {
      if (req.path.startsWith('/api/')) {
        return res.status(403).json({ error: 'Cross-origin access is forbidden' });
      }
      if (req.method === 'OPTIONS') {
        return res.status(403).end();
      }
    } else {
      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Requested-With'
      );
      if (req.method === 'OPTIONS') {
        return res.status(204).end();
      }
    }
  } else if (req.method === 'OPTIONS' && req.path.startsWith('/api/')) {
    return res.status(204).end();
  }

  // Temporary auto-ban for IPs probing unauthenticated /api/* endpoints
  if (req.path.startsWith('/api/')) {
    const ip = getClientIp(req);
    const bannedUntil = probeBanMap.get(ip);
    if (bannedUntil && bannedUntil > Date.now()) {
      const retrySec = Math.max(1, Math.ceil((bannedUntil - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(429).json({
        error: 'Too many unauthorized requests. Access temporarily locked.',
      });
    }
  }

  next();
});

function recordUnauthorizedProbe(req: express.Request) {
  const ip = getClientIp(req);
  const check = consumeRateLimit(probeFailBuckets, ip, 15, 2 * 60 * 1000);
  if (!check.allowed) {
    probeBanMap.set(ip, Date.now() + 10 * 60 * 1000);
  }
}

// ============================================================================
// Serialization, Hashing & Sanitization Helpers
// ============================================================================

function sendOptimizedJson(req: express.Request, res: express.Response, payload: any) {
  const jsonStr = JSON.stringify(payload);
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (jsonStr.length >= 1536 && acceptEncoding.includes('gzip')) {
    zlib.gzip(Buffer.from(jsonStr, 'utf8'), { level: 6 }, (err, compressed) => {
      if (err || res.headersSent) {
        if (!res.headersSent) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.send(jsonStr);
        }
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.send(compressed);
    });
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(jsonStr);
}

function hashOfflinePassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyOfflinePassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function sanitizeUserDoc(uid: string, data: any): AuthSessionUser {
  const { offlinePasswordHash: _h, offlinePassword: _p, ...rest } = data || {};
  const email = rest.email ? String(rest.email).trim().toLowerCase() : null;
  const role =
    email && SUPER_ADMIN_EMAILS.has(email)
      ? 'super_admin'
      : VALID_ROLES.has(rest.role)
        ? rest.role
        : 'sales_stock_only';
  return {
    uid: rest.uid || uid,
    email,
    name: rest.name || 'User',
    role,
    branchId: role === 'super_admin' ? null : (rest.branchId ?? null),
    tenantId: rest.tenantId || DEFAULT_TENANT_ID,
  };
}

function sanitizeCollectionRecord<T extends { id: string; data: any }>(
  colName: string,
  row: T
): T {
  if (colName !== 'users' || !row?.data) return row;
  const { offlinePasswordHash: _h, offlinePassword: _p, ...safeData } = row.data;
  return { ...row, data: safeData };
}

function stripCredentialFieldsFromWrite(colName: string, data: any): any {
  if (colName !== 'users' || !data || typeof data !== 'object') return data;
  const { offlinePasswordHash: _h, offlinePassword: _p, ...clean } = data;
  return clean;
}

function issueSessionForUser(
  req: express.Request,
  res: express.Response,
  user: AuthSessionUser
): string {
  const sessionToken = signToken(
    {
      kind: 'session',
      uid: user.uid,
      email: user.email,
      name: user.name,
      role: user.role,
      branchId: user.branchId ?? null,
      tenantId: user.tenantId || DEFAULT_TENANT_ID,
    },
    SESSION_TTL_SECONDS
  );
  setSessionCookie(req, res, sessionToken);
  return sessionToken;
}

// ============================================================================
// Authentication Middleware & Authorization Helpers
// ============================================================================

async function resolveSessionFromRequest(
  req: express.Request
): Promise<{ user: AuthSessionUser; viaCookie: boolean } | null> {
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    const sessionPayload = verifySignedToken(bearer, 'session');
    if (sessionPayload) {
      return {
        user: {
          uid: String(sessionPayload.uid),
          email: sessionPayload.email || null,
          name: sessionPayload.name || 'User',
          role: sessionPayload.role || 'sales_stock_only',
          branchId: sessionPayload.branchId ?? null,
          tenantId: sessionPayload.tenantId || DEFAULT_TENANT_ID,
          jti: sessionPayload.jti,
        },
        viaCookie: false,
      };
    }

    // Also allow direct Firebase ID token verification for first-time / session restore
    try {
      const decoded = await verifyFirebaseIdToken(bearer);
      const email = decoded.email ? String(decoded.email).trim().toLowerCase() : null;
      const allUsers = await dbQueryDocs('users');
      const existing = allUsers.find(
        (u) =>
          u.id === decoded.uid ||
          (email && String(u.data?.email || '').trim().toLowerCase() === email)
      );
      if (existing) {
        return {
          user: sanitizeUserDoc(existing.id, existing.data),
          viaCookie: false,
        };
      }
      if (email && SUPER_ADMIN_EMAILS.has(email)) {
        return {
          user: {
            uid: decoded.uid,
            email,
            name: decoded.name || 'Super Admin',
            role: 'super_admin',
            branchId: null,
            tenantId: DEFAULT_TENANT_ID,
          },
          viaCookie: false,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  // Cookie fallback (for page reload / native browser cookie mode)
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    const payload = verifySignedToken(cookieToken, 'session');
    if (payload) {
      return {
        user: {
          uid: String(payload.uid),
          email: payload.email || null,
          name: payload.name || 'User',
          role: payload.role || 'sales_stock_only',
          branchId: payload.branchId ?? null,
          tenantId: payload.tenantId || DEFAULT_TENANT_ID,
          jti: payload.jti,
        },
        viaCookie: true,
      };
    }
  }

  return null;
}

function passesCookieCsrfCheck(req: express.Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim() && !isAllowedOrigin(req, origin)) {
    return false;
  }
  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer.trim()) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!isAllowedOrigin(req, refOrigin)) return false;
    } catch {
      return false;
    }
  }
  const requestedWith = String(req.headers['x-requested-with'] || '');
  if (requestedWith !== 'XMLHttpRequest') {
    return false;
  }
  return true;
}

async function requireAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  try {
    const resolved = await resolveSessionFromRequest(req);
    if (!resolved) {
      recordUnauthorizedProbe(req);
      return res.status(401).json({
        error: 'Authentication required. Please sign in to access system data.',
      });
    }
    if (resolved.viaCookie && !passesCookieCsrfCheck(req)) {
      recordUnauthorizedProbe(req);
      return res.status(403).json({
        error: 'Request origin or security header validation failed.',
      });
    }
    (req as any).authUser = resolved.user;
    (req as any).authViaCookie = resolved.viaCookie;
    next();
  } catch {
    recordUnauthorizedProbe(req);
    return res.status(401).json({ error: 'Authentication verification failed.' });
  }
}

function getAuthUser(req: express.Request): AuthSessionUser {
  return (req as any).authUser;
}

function assertCollectionReadAllowed(
  user: AuthSessionUser,
  colName: string,
  docId?: string
): { allowed: boolean; reason?: string } {
  if (colName === 'activity_logs') {
    if (user.role !== 'super_admin' && user.role !== 'branch_admin') {
      return { allowed: false, reason: 'Only administrators can view activity logs.' };
    }
  }
  if (colName === 'users') {
    if (
      user.role !== 'super_admin' &&
      user.role !== 'branch_admin' &&
      (!docId || docId !== user.uid)
    ) {
      return { allowed: false, reason: 'Insufficient permission to list user accounts.' };
    }
  }
  return { allowed: true };
}

function filterRowForUser(
  user: AuthSessionUser,
  colName: string,
  row: { id: string; data: any }
): boolean {
  if (user.role === 'super_admin') return true;
  const branchId = user.branchId;

  if (colName === 'users') {
    if (row.id === user.uid) return true;
    if (user.role === 'branch_admin' && branchId) {
      return row.data?.role !== 'super_admin' && row.data?.branchId === branchId;
    }
    return false;
  }

  if (colName === 'activity_logs') {
    if (user.role === 'branch_admin' && branchId) {
      return !row.data?.branchId || row.data.branchId === branchId;
    }
    return false;
  }

  if (FINANCIAL_BRANCH_SCOPED_COLLECTIONS.has(colName) && branchId && branchId !== 'all') {
    return !row.data?.branchId || row.data.branchId === branchId;
  }

  return true;
}

function assertWriteAllowed(
  user: AuthSessionUser,
  colName: string,
  opType: 'add' | 'set' | 'update' | 'delete',
  docId?: string,
  data?: any
): { allowed: boolean; reason?: string } {
  if (colName === 'settings' || colName === 'branches') {
    if (user.role !== 'super_admin') {
      return { allowed: false, reason: `Only Super Admin can modify ${colName}.` };
    }
    return { allowed: true };
  }

  if (colName === 'activity_logs') {
    if ((opType === 'update' || opType === 'delete') && user.role !== 'super_admin') {
      return { allowed: false, reason: 'Only Super Admin can modify or delete audit logs.' };
    }
    return { allowed: true };
  }

  if (colName === 'users') {
    if (user.role !== 'super_admin' && user.role !== 'branch_admin') {
      return { allowed: false, reason: 'Only administrators can manage user accounts.' };
    }
    if (opType === 'delete' && docId === user.uid) {
      return { allowed: false, reason: 'You cannot delete your own account.' };
    }
    if (user.role === 'branch_admin') {
      if (data?.role === 'super_admin') {
        return { allowed: false, reason: 'Branch Admin cannot assign Super Admin role.' };
      }
      if (data?.branchId && user.branchId && data.branchId !== user.branchId) {
        return { allowed: false, reason: 'Branch Admin can only manage users in their own branch.' };
      }
    }
    return { allowed: true };
  }

  if (
    user.role !== 'super_admin' &&
    user.branchId &&
    user.branchId !== 'all' &&
    FINANCIAL_BRANCH_SCOPED_COLLECTIONS.has(colName) &&
    data &&
    typeof data.branchId === 'string' &&
    data.branchId !== user.branchId
  ) {
    return { allowed: false, reason: 'Cannot modify records belonging to another branch.' };
  }

  return { allowed: true };
}

function validateSafeDocId(id: unknown): string | null {
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const clean = String(id).trim();
  if (!clean || clean.length > 255 || clean.includes('\0')) return null;
  return clean;
}

// ============================================================================
// 0. Health & Public Bootstrap Status (Zero Sensitive Data Exposed)
// ============================================================================

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok' });
});

app.get('/api/auth/bootstrap-status', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const envBootstrap = Boolean(process.env.ADMIN_BOOTSTRAP_PASSWORD?.trim());
    const users = await dbQueryDocs('users');
    const needsBootstrap = users.length === 0 && !envBootstrap;
    res.json({ needsBootstrap, dbReady: true });
  } catch {
    res.json({ needsBootstrap: false, dbReady: false });
  }
});

app.post('/api/auth/claim-admin', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ip = getClientIp(req);
  const rl = consumeRateLimit(authRateBuckets, `claim:${ip}`, 10, 5 * 60 * 1000);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({ error: 'Too many attempts. Please wait and try again.' });
  }

  try {
    if (process.env.ADMIN_BOOTSTRAP_PASSWORD?.trim()) {
      return res.status(403).json({
        error: 'Initial setup is disabled when ADMIN_BOOTSTRAP_PASSWORD is configured.',
      });
    }

    const existingUsers = await dbQueryDocs('users');
    if (existingUsers.length > 0) {
      return res.status(403).json({
        error: 'Administrator already exists. Please sign in with your credentials.',
      });
    }

    const { email, password, name } = req.body || {};
    const trimmedEmail = String(email || '').trim().toLowerCase();
    const rawPassword = String(password || '');
    const cleanName = String(name || 'Super Admin').trim();

    if (!trimmedEmail || !trimmedEmail.includes('@') || trimmedEmail.length > 254) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }
    if (rawPassword.length < 8 || rawPassword.length > 128) {
      return res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
    }

    const bootstrapUid = `super-admin-${crypto.randomBytes(6).toString('hex')}`;
    const adminDoc = {
      uid: bootstrapUid,
      email: trimmedEmail,
      name: cleanName || 'Super Admin',
      role: 'super_admin',
      branchId: null,
      tenantId: DEFAULT_TENANT_ID,
      offlinePasswordHash: hashOfflinePassword(rawPassword),
      createdAt: Date.now(),
    };

    await dbSetDoc('users', bootstrapUid, adminDoc, true);
    const safeUser = sanitizeUserDoc(bootstrapUid, adminDoc);
    const token = issueSessionForUser(req, res, safeUser);
    return res.json({ user: safeUser, token, dialect: getActiveDbDialect() });
  } catch (error: any) {
    console.error('CLAIM ADMIN Error:', error?.message || error);
    return res.status(500).json({ error: 'Failed to initialize administrator account.' });
  }
});

// ============================================================================
// Authentication Endpoints (Firebase Session Exchange + Offline DB Login)
// ============================================================================

app.post('/api/auth/firebase-session', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ip = getClientIp(req);
  const rl = consumeRateLimit(authRateBuckets, `fb:${ip}`, 20, 5 * 60 * 1000);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({ error: 'Too many authentication attempts. Try again shortly.' });
  }

  try {
    const authHeader = String(req.headers.authorization || '');
    const idToken =
      (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') ||
      String(req.body?.idToken || '').trim();

    if (!idToken) {
      return res.status(400).json({ error: 'Firebase ID token is required.' });
    }

    const decoded = await verifyFirebaseIdToken(idToken);
    const trimmedEmail = decoded.email ? String(decoded.email).trim().toLowerCase() : null;
    const isKnownSuperAdmin = Boolean(trimmedEmail && SUPER_ADMIN_EMAILS.has(trimmedEmail));

    const allUsers = await dbQueryDocs('users');
    const existing = allUsers.find(
      (u) =>
        u.id === decoded.uid ||
        (trimmedEmail && String(u.data?.email || '').trim().toLowerCase() === trimmedEmail)
    );

    if (existing) {
      const mergedData = {
        ...(existing.data || {}),
        uid: existing.id,
        ...(trimmedEmail ? { email: trimmedEmail } : {}),
        ...(isKnownSuperAdmin ? { role: 'super_admin', branchId: null } : {}),
      };
      if (isKnownSuperAdmin && existing.data?.role !== 'super_admin') {
        await dbSetDoc('users', existing.id, mergedData, true);
      }
      const safeUser = sanitizeUserDoc(existing.id, mergedData);
      const token = issueSessionForUser(req, res, safeUser);
      return res.json({ user: safeUser, token, dialect: getActiveDbDialect() });
    }

    // Fresh DB or known super-admin account: register authoritative profile server-side
    if (allUsers.length === 0 || isKnownSuperAdmin) {
      const role = isKnownSuperAdmin || allUsers.length === 0 ? 'super_admin' : 'sales_stock_only';
      const newProfile = {
        uid: decoded.uid,
        email: trimmedEmail,
        name: decoded.name || (trimmedEmail ? trimmedEmail.split('@')[0] : 'Admin'),
        role,
        branchId: role === 'super_admin' ? null : 'main',
        tenantId: DEFAULT_TENANT_ID,
        createdAt: Date.now(),
      };
      await dbSetDoc('users', decoded.uid, newProfile, true);
      const safeUser = sanitizeUserDoc(decoded.uid, newProfile);
      const token = issueSessionForUser(req, res, safeUser);
      return res.json({ user: safeUser, token, dialect: getActiveDbDialect() });
    }

    // Do NOT auto-enroll arbitrary unknown accounts once system has users
    recordUnauthorizedProbe(req);
    return res.status(403).json({
      error: 'Your account is not registered in Users & Logins. Ask an administrator to create your account.',
    });
  } catch (error: any) {
    recordUnauthorizedProbe(req);
    return res.status(401).json({
      error: 'Could not verify Firebase authentication session.',
    });
  }
});

app.post('/api/auth/offline-login', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ip = getClientIp(req);
  const trimmedEmail = String(req.body?.email || '').trim().toLowerCase();
  const rawPassword = String(req.body?.password || '');

  const ipLimit = consumeRateLimit(authRateBuckets, `login:${ip}`, 15, 5 * 60 * 1000);
  const acctLimit = consumeRateLimit(
    authRateBuckets,
    `login:${ip}:${trimmedEmail}`,
    8,
    10 * 60 * 1000
  );
  if (!ipLimit.allowed || !acctLimit.allowed) {
    const retry = Math.max(ipLimit.retryAfterSec, acctLimit.retryAfterSec);
    res.setHeader('Retry-After', String(retry));
    return res.status(429).json({
      error: 'Too many failed login attempts. Please wait before trying again.',
    });
  }

  try {
    if (!trimmedEmail || !rawPassword) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const envBootstrapPassword = process.env.ADMIN_BOOTSTRAP_PASSWORD?.trim();
    const allUsers = await dbQueryDocs('users');
    const matched = allUsers.find(
      (u) => String(u.data?.email || '').trim().toLowerCase() === trimmedEmail
    );

    if (!matched) {
      // Optional server-configured bootstrap admin for brand-new empty offline database
      if (
        allUsers.length === 0 &&
        envBootstrapPassword &&
        SUPER_ADMIN_EMAILS.has(trimmedEmail) &&
        constantTimeStringEqual(rawPassword, envBootstrapPassword)
      ) {
        const bootstrapUid = 'offline-super-admin';
        const bootstrapUser = {
          uid: bootstrapUid,
          email: trimmedEmail,
          name: 'Super Admin',
          role: 'super_admin',
          branchId: null,
          tenantId: DEFAULT_TENANT_ID,
          offlinePasswordHash: hashOfflinePassword(rawPassword),
        };
        await dbSetDoc('users', bootstrapUid, bootstrapUser, true);
        const safeUser = sanitizeUserDoc(bootstrapUid, bootstrapUser);
        const token = issueSessionForUser(req, res, safeUser);
        return res.json({ user: safeUser, token, dialect: getActiveDbDialect() });
      }

      recordUnauthorizedProbe(req);
      return res.status(401).json({
        error:
          'Invalid email or password. Account not found or password not configured.',
      });
    }

    const uData = matched.data || {};

    if (uData.offlinePasswordHash) {
      const ok = verifyOfflinePassword(rawPassword, uData.offlinePasswordHash);
      if (!ok) {
        recordUnauthorizedProbe(req);
        return res.status(401).json({ error: 'Invalid email or password.' });
      }
      const safeUser = sanitizeUserDoc(matched.id, uData);
      const token = issueSessionForUser(req, res, safeUser);
      return res.json({ user: safeUser, token, dialect: getActiveDbDialect() });
    }

    // Legacy / freshly migrated user without offlinePasswordHash yet:
    // Allow configured env bootstrap password (super-admin only) or legacy field, then immediately upgrade & remove plaintext
    const matchesEnvAdmin =
      Boolean(envBootstrapPassword) &&
      (SUPER_ADMIN_EMAILS.has(trimmedEmail) || uData.role === 'super_admin') &&
      constantTimeStringEqual(rawPassword, envBootstrapPassword!);
    const matchesLegacyPlain =
      typeof uData.offlinePassword === 'string' &&
      uData.offlinePassword.length > 0 &&
      constantTimeStringEqual(rawPassword, uData.offlinePassword);

    if (matchesEnvAdmin || matchesLegacyPlain) {
      const { offlinePassword: _removedPlain, ...cleanData } = uData;
      await dbSetDoc(
        'users',
        matched.id,
        {
          ...cleanData,
          offlinePasswordHash: hashOfflinePassword(rawPassword),
        },
        false
      );
      const safeUser = sanitizeUserDoc(matched.id, cleanData);
      const token = issueSessionForUser(req, res, safeUser);
      return res.json({ user: safeUser, token, dialect: getActiveDbDialect() });
    }

    recordUnauthorizedProbe(req);
    return res.status(401).json({
      error:
        'Offline password is not set for this account yet. Sign in online once or ask an admin to set your password.',
    });
  } catch (error: any) {
    console.error('OFFLINE LOGIN Error:', error?.message || error);
    return res.status(500).json({ error: 'Authentication service failed.' });
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  const user = getAuthUser(req);
  const token = issueSessionForUser(req, res, user);
  res.json({ user, token, dialect: getActiveDbDialect() });
});

app.post('/api/auth/logout', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const resolved = await resolveSessionFromRequest(req);
    if (resolved?.user?.jti) {
      revokedTokenJtis.set(
        resolved.user.jti,
        Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
      );
    }
  } catch {}
  clearSessionCookie(req, res);
  res.json({ success: true });
});

app.post('/api/auth/sse-ticket', requireAuth, (req, res) => {
  const user = getAuthUser(req);
  const ticket = signToken(
    {
      kind: 'sse',
      uid: user.uid,
      role: user.role,
      branchId: user.branchId ?? null,
      tenantId: user.tenantId || DEFAULT_TENANT_ID,
    },
    SSE_TICKET_TTL_SECONDS
  );
  res.json({ ticket, expiresIn: SSE_TICKET_TTL_SECONDS });
});

app.post('/api/auth/verify-feature-pin', requireAuth, async (req, res) => {
  const user = getAuthUser(req);
  const ip = getClientIp(req);
  const rl = consumeRateLimit(
    authRateBuckets,
    `pin:${ip}:${user.uid}`,
    12,
    5 * 60 * 1000
  );
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({ error: 'Too many verification attempts. Wait a moment.' });
  }

  try {
    const { feature, password, firebaseIdToken } = req.body || {};
    if (feature !== 'profit_loss' && feature !== 'settings_override') {
      return res.status(400).json({ error: 'Invalid feature identifier.' });
    }

    if (feature === 'settings_override' && user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Super Admin privileges required.' });
    }

    if (
      feature === 'profit_loss' &&
      !['super_admin', 'branch_admin', 'limited_access', 'new_limited_access'].includes(user.role)
    ) {
      return res.status(403).json({ error: 'Access to Profit & Loss is not permitted for your role.' });
    }

    const rawPassword = String(password || '');
    if (!rawPassword && !firebaseIdToken) {
      return res.status(400).json({ error: 'Verification password is required.' });
    }

    // 1. Optional environment-configured PIN takes precedence if set
    const configuredPin =
      feature === 'profit_loss'
        ? process.env.PROFIT_LOSS_PASSWORD?.trim()
        : process.env.SETTINGS_UNLOCK_PASSWORD?.trim();

    if (configuredPin) {
      if (rawPassword && constantTimeStringEqual(rawPassword, configuredPin)) {
        return res.json({ verified: true });
      }
      return res.status(403).json({ error: 'Incorrect authorization password.' });
    }

    // 2. Verify against the authenticated user's offline scrypt password hash
    const userDoc = await dbGetDoc('users', user.uid);
    if (userDoc?.data?.offlinePasswordHash && rawPassword) {
      if (verifyOfflinePassword(rawPassword, userDoc.data.offlinePasswordHash)) {
        return res.json({ verified: true });
      }
      return res.status(403).json({ error: 'Incorrect password.' });
    }

    // 3. Fallback when user signed in online via Firebase and verified fresh credential on client
    if (firebaseIdToken && typeof firebaseIdToken === 'string') {
      try {
        const decoded = await verifyFirebaseIdToken(firebaseIdToken);
        const tokenEmail = decoded.email ? String(decoded.email).trim().toLowerCase() : null;
        if (decoded.uid === user.uid || (user.email && tokenEmail === user.email)) {
          return res.json({ verified: true });
        }
      } catch {}
    }

    return res.status(403).json({
      error:
        'Incorrect password. Enter your account login password (or configure the environment unlock password).',
    });
  } catch (err: any) {
    console.error('VERIFY PIN Error:', err?.message || err);
    return res.status(500).json({ error: 'Verification check failed.' });
  }
});

app.post('/api/auth/offline-set-password', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { email, password, currentPassword, uid, name, role, branchId, tenantId, firebaseIdToken } =
      req.body || {};

    if (!email || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }
    const rawPassword = String(password);
    if (rawPassword.length < 6 || rawPassword.length > 128) {
      return res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
    }

    const trimmedEmail = String(email).trim().toLowerCase();
    const isSelf =
      (uid && String(uid) === authUser.uid) ||
      (authUser.email && trimmedEmail === authUser.email);
    const isSuperAdmin = authUser.role === 'super_admin';
    const isBranchAdmin = authUser.role === 'branch_admin';

    if (!isSelf && !isSuperAdmin && !isBranchAdmin) {
      return res.status(403).json({ error: 'Not authorized to set password for another user.' });
    }

    const allUsers = await dbQueryDocs('users');
    const existing = allUsers.find(
      (u) =>
        (uid && u.id === uid) ||
        String(u.data?.email || '').trim().toLowerCase() === trimmedEmail
    );

    if (isBranchAdmin && !isSuperAdmin && !isSelf) {
      if (role === 'super_admin' || existing?.data?.role === 'super_admin') {
        return res.status(403).json({ error: 'Branch Admin cannot modify Super Admin credentials.' });
      }
      const targetBranch = existing?.data?.branchId ?? branchId;
      if (authUser.branchId && targetBranch && targetBranch !== authUser.branchId) {
        return res.status(403).json({ error: 'Cannot set password for users outside your branch.' });
      }
    }

    // Prevent non-admin session hijack via self-password change without proving current password or fresh Firebase token
    if (isSelf && existing?.data?.offlinePasswordHash && !isSuperAdmin) {
      let reauthed = false;
      if (currentPassword && verifyOfflinePassword(String(currentPassword), existing.data.offlinePasswordHash)) {
        reauthed = true;
      } else if (firebaseIdToken) {
        try {
          const decoded = await verifyFirebaseIdToken(String(firebaseIdToken));
          const tEmail = decoded.email ? String(decoded.email).trim().toLowerCase() : null;
          if (decoded.uid === authUser.uid || (authUser.email && tEmail === authUser.email)) {
            reauthed = true;
          }
        } catch {}
      }
      if (!reauthed) {
        return res.status(403).json({ error: 'Current password verification required.' });
      }
    }

    const passwordHash = hashOfflinePassword(rawPassword);

    if (existing) {
      const { offlinePassword: _dropPlain, ...existingClean } = existing.data || {};
      const nextRole =
        isSuperAdmin && role && VALID_ROLES.has(role)
          ? role
          : isBranchAdmin && role && VALID_ROLES.has(role) && role !== 'super_admin'
            ? role
            : existingClean.role;
      await dbSetDoc(
        'users',
        existing.id,
        {
          ...existingClean,
          email: trimmedEmail,
          ...(name ? { name } : {}),
          ...(nextRole ? { role: nextRole } : {}),
          ...(isSuperAdmin && branchId !== undefined ? { branchId } : {}),
          ...(isSuperAdmin && tenantId ? { tenantId } : {}),
          offlinePasswordHash: passwordHash,
        },
        false
      );
      return res.json({ success: true, uid: existing.id });
    }

    if (!isSuperAdmin && !isBranchAdmin) {
      return res.status(403).json({ error: 'Only administrators can create new users.' });
    }

    const assignedRole =
      role && VALID_ROLES.has(role) && (isSuperAdmin || role !== 'super_admin')
        ? role
        : 'sales_stock_only';
    const assignedBranch =
      assignedRole === 'super_admin'
        ? null
        : isSuperAdmin
          ? (branchId ?? 'main')
          : (authUser.branchId ?? 'main');

    const newProfile = {
      ...(uid ? { uid: String(uid) } : {}),
      email: trimmedEmail,
      name: name || trimmedEmail.split('@')[0],
      role: assignedRole,
      branchId: assignedBranch,
      tenantId: authUser.tenantId || DEFAULT_TENANT_ID,
      offlinePasswordHash: passwordHash,
    };

    const safeId = validateSafeDocId(uid);
    if (safeId) {
      await dbSetDoc('users', safeId, { ...newProfile, uid: safeId }, true);
      return res.json({ success: true, uid: safeId });
    }

    const createdUid = await dbAddDoc('users', newProfile);
    return res.json({ success: true, uid: createdUid });
  } catch (error: any) {
    console.error('OFFLINE SET PASSWORD Error:', error?.message || error);
    return res.status(500).json({ error: 'Failed to save offline credentials' });
  }
});

// ============================================================================
// Database Metadata & Protected Realtime Sync Endpoints
// ============================================================================

app.get('/api/db/info', requireAuth, (_req, res) => {
  res.json({ dialect: getActiveDbDialect() });
});

const activeSseClients = new Set<express.Response>();

app.get('/api/db/events', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  let authed = false;
  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
  if (ticket && verifySignedToken(ticket, 'sse')) {
    authed = true;
  } else {
    const resolved = await resolveSessionFromRequest(req);
    if (resolved) authed = true;
  }

  if (!authed) {
    recordUnauthorizedProbe(req);
    return res.status(401).json({ error: 'Authentication required for realtime stream.' });
  }

  const isServerless = Boolean(
    process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY
  );

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  if (isServerless) {
    res.write('event: unsupported\ndata: {"sseSupported":false}\n\n');
    return res.end();
  }

  if (activeSseClients.size >= 200) {
    res.write('event: unsupported\ndata: {"sseSupported":false,"reason":"capacity"}\n\n');
    return res.end();
  }

  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  (res as any).flushHeaders?.();

  activeSseClients.add(res);
  ensureRealtimeEventBridge().catch(() => {});

  try {
    res.write('event: connected\ndata: {"sseSupported":true}\n\n');
  } catch {
    activeSseClients.delete(res);
    return;
  }

  const unsub = subscribeToSyncEvents((versions) => {
    try {
      res.write(`event: sync\ndata: ${JSON.stringify(versions)}\n\n`);
    } catch {
      cleanup();
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write('event: ping\ndata: 1\n\n');
    } catch {
      cleanup();
    }
  }, 25_000);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    unsub();
    activeSseClients.delete(res);
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
});

app.post('/api/db/sync-check', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const clientVersions: Record<string, number> =
      req.body?.versions && typeof req.body.versions === 'object'
        ? req.body.versions
        : {};
    const requestedCols = Object.keys(clientVersions).filter((c) => {
      if (!isAllowedCollection(c)) return false;
      return assertCollectionReadAllowed(authUser, c).allowed;
    });
    const serverVersions = await dbGetSyncVersions(requestedCols);
    const changed: string[] = [];
    for (const col of requestedCols) {
      const clientVer = Number(clientVersions[col]);
      const serverVer = Number(serverVersions[col] || 0);
      if (isNaN(clientVer) || serverVer !== clientVer) {
        changed.push(col);
      }
    }
    res.json({ serverVersions, changed });
  } catch (error: any) {
    console.error('SYNC CHECK Error:', error);
    res.status(500).json({ error: 'Failed to check sync status' });
  }
});

app.post('/api/db/delta', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { collection: colName, sinceVersion } = req.body || {};
    if (!colName) {
      return res.status(400).json({ error: 'collection is required' });
    }
    if (!isAllowedCollection(colName)) {
      return res.status(400).json({ error: `Forbidden collection: ${colName}` });
    }
    const perm = assertCollectionReadAllowed(authUser, colName);
    if (!perm.allowed) {
      return res.status(403).json({ error: perm.reason });
    }

    const delta = await dbGetSyncDeltas(colName, Number(sinceVersion) || 0);
    const filteredChanges = (delta.changes || [])
      .filter((ch) => {
        if (ch.op === 'delete') return true;
        return filterRowForUser(authUser, colName, { id: ch.id, data: ch.data });
      })
      .map((ch) => {
        if (ch.op === 'delete') return ch;
        return sanitizeCollectionRecord(colName, ch as any);
      });

    sendOptimizedJson(req, res, { ...delta, changes: filteredChanges });
  } catch (error: any) {
    console.error('DELTA SYNC Error:', error);
    res.status(500).json({ error: 'Failed to fetch delta updates' });
  }
});

// 1. GET doc
app.post('/api/db/get', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { collection: colName, id, withMeta } = req.body || {};
    const safeId = validateSafeDocId(id);
    if (!colName || !safeId) {
      return res.status(400).json({ error: 'collection and valid id are required' });
    }
    if (!isAllowedCollection(colName)) {
      return res.status(400).json({ error: `Forbidden collection: ${colName}` });
    }
    const perm = assertCollectionReadAllowed(authUser, colName, safeId);
    if (!perm.allowed) {
      return res.status(403).json({ error: perm.reason });
    }

    const versionPromise = withMeta ? dbGetSyncVersions([colName]) : null;
    const rawResult = await dbGetDoc(colName, safeId);
    if (!rawResult) {
      return res.status(404).json({ error: 'Document not found' });
    }
    if (!filterRowForUser(authUser, colName, rawResult)) {
      return res.status(403).json({ error: 'Access denied to requested record.' });
    }

    const result = sanitizeCollectionRecord(colName, rawResult);
    if (withMeta && versionPromise) {
      const vers = await versionPromise;
      return sendOptimizedJson(req, res, { ...result, version: vers[colName] || 0 });
    }
    sendOptimizedJson(req, res, result);
  } catch (error: any) {
    console.error('GET DB Error:', error);
    res.status(500).json({ error: 'Failed to get document' });
  }
});

// 2. QUERY docs
app.post('/api/db/query', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const {
      collection: colName,
      filters,
      orderByField,
      orderByDirection,
      limitVal,
      withMeta,
      clientVersion,
    } = req.body || {};

    if (!colName) {
      return res.status(400).json({ error: 'collection is required' });
    }
    if (!isAllowedCollection(colName)) {
      return res.status(400).json({ error: `Forbidden collection: ${colName}` });
    }

    const perm = assertCollectionReadAllowed(authUser, colName);
    if (!perm.allowed) {
      return res.status(403).json({ error: perm.reason });
    }

    const cleanLimit =
      limitVal !== undefined && limitVal !== null && Number(limitVal) > 0
        ? Math.min(50000, Math.floor(Number(limitVal)))
        : undefined;

    const versMap = withMeta ? await dbGetSyncVersions([colName]) : null;
    const currentVersion = versMap ? versMap[colName] || 0 : 0;

    if (
      withMeta &&
      clientVersion !== undefined &&
      clientVersion !== null &&
      Number(clientVersion) === currentVersion &&
      (!Array.isArray(filters) || filters.length === 0) &&
      !cleanLimit
    ) {
      return res.json({ upToDate: true, version: currentVersion });
    }

    const rawRows = await dbQueryDocs(
      colName,
      filters,
      orderByField,
      orderByDirection,
      cleanLimit
    );

    const rows = rawRows
      .filter((r) => filterRowForUser(authUser, colName, r))
      .map((r) => sanitizeCollectionRecord(colName, r));

    if (withMeta) {
      return sendOptimizedJson(req, res, { rows, version: currentVersion });
    }
    sendOptimizedJson(req, res, rows);
  } catch (error: any) {
    console.error('QUERY DB Error:', error);
    res.status(500).json({ error: 'Failed to query documents' });
  }
});

// 3. ADD doc (auto-ID)
app.post('/api/db/add', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { collection: colName, data } = req.body || {};
    if (!colName || !data || typeof data !== 'object') {
      return res.status(400).json({ error: 'collection and data are required' });
    }
    if (!isAllowedCollection(colName)) {
      return res.status(400).json({ error: `Forbidden collection: ${colName}` });
    }
    const perm = assertWriteAllowed(authUser, colName, 'add', undefined, data);
    if (!perm.allowed) {
      return res.status(403).json({ error: perm.reason });
    }

    const safeData = stripCredentialFieldsFromWrite(colName, data);
    const { id, syncVersion, prevSyncVersion } = await dbAddDocWithMeta(colName, safeData);
    res.json({ id, syncVersion, prevSyncVersion });
  } catch (error: any) {
    console.error('ADD DB Error:', error);
    res.status(500).json({ error: 'Failed to add document' });
  }
});

// 4. SET doc (overwrite or merge)
app.post('/api/db/set', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { collection: colName, id, data, merge } = req.body || {};
    const safeId = validateSafeDocId(id);
    if (!colName || !safeId || !data || typeof data !== 'object') {
      return res.status(400).json({ error: 'collection, valid id, and data are required' });
    }
    if (!isAllowedCollection(colName)) {
      return res.status(400).json({ error: `Forbidden collection: ${colName}` });
    }
    const perm = assertWriteAllowed(authUser, colName, 'set', safeId, data);
    if (!perm.allowed) {
      return res.status(403).json({ error: perm.reason });
    }

    const safeData = stripCredentialFieldsFromWrite(colName, data);
    const { syncVersion, prevSyncVersion } = await dbSetDoc(
      colName,
      safeId,
      safeData,
      Boolean(merge)
    );
    res.json({ success: true, syncVersion, prevSyncVersion });
  } catch (error: any) {
    console.error('SET DB Error:', error);
    res.status(500).json({ error: 'Failed to set document' });
  }
});

// 5. UPDATE doc (partial merge)
app.post('/api/db/update', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { collection: colName, id, data } = req.body || {};
    const safeId = validateSafeDocId(id);
    if (!colName || !safeId || !data || typeof data !== 'object') {
      return res.status(400).json({ error: 'collection, valid id, and data are required' });
    }
    if (!isAllowedCollection(colName)) {
      return res.status(400).json({ error: `Forbidden collection: ${colName}` });
    }
    const perm = assertWriteAllowed(authUser, colName, 'update', safeId, data);
    if (!perm.allowed) {
      return res.status(403).json({ error: perm.reason });
    }

    const safeData = stripCredentialFieldsFromWrite(colName, data);
    const { syncVersion, prevSyncVersion } = await dbUpdateDoc(colName, safeId, safeData);
    res.json({ success: true, syncVersion, prevSyncVersion });
  } catch (error: any) {
    console.error('UPDATE DB Error:', error);
    res.status(500).json({ error: 'Failed to update document' });
  }
});

// 6. DELETE doc
app.post('/api/db/delete', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { collection: colName, id } = req.body || {};
    const safeId = validateSafeDocId(id);
    if (!colName || !safeId) {
      return res.status(400).json({ error: 'collection and valid id are required' });
    }
    if (!isAllowedCollection(colName)) {
      return res.status(400).json({ error: `Forbidden collection: ${colName}` });
    }
    const perm = assertWriteAllowed(authUser, colName, 'delete', safeId);
    if (!perm.allowed) {
      return res.status(403).json({ error: perm.reason });
    }

    const { syncVersion, prevSyncVersion } = await dbDeleteDoc(colName, safeId);
    res.json({ success: true, syncVersion, prevSyncVersion });
  } catch (error: any) {
    console.error('DELETE DB Error:', error);
    res.status(500).json({ error: 'Failed to delete document' });
  }
});

// 7. BATCH upsert & migrate (Super Admin / Authorized Branch Ops)
app.post('/api/db-batch/upsert', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    if (authUser.role !== 'super_admin') {
      return res.status(403).json({ error: 'Super Admin privileges required for batch import.' });
    }
    const { records } = req.body || {};
    if (!Array.isArray(records)) {
      return res.status(400).json({ error: 'records array is required' });
    }
    const cleanRecords = records.map((r: any) => {
      if (!isAllowedCollection(r.collection)) {
        throw new Error(`Forbidden collection name: ${r.collection}`);
      }
      const safeId = validateSafeDocId(r.id);
      if (!safeId) {
        throw new Error('Invalid document ID in batch upsert.');
      }
      return {
        ...r,
        id: safeId,
        data: stripCredentialFieldsFromWrite(r.collection, r.data),
      };
    });

    const result = await dbBatchUpsert(cleanRecords);
    res.json({
      success: true,
      count: result.count,
      versions: result.versions,
      prevVersions: result.prevVersions,
    });
  } catch (error: any) {
    console.error('BATCH UPSERT DB Error:', error);
    res.status(400).json({ error: error.message || 'Failed to execute batch upsert' });
  }
});

app.post('/api/db-batch/migrate', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    if (authUser.role !== 'super_admin') {
      return res.status(403).json({ error: 'Super Admin privileges required for database migration.' });
    }
    const { records } = req.body || {};
    if (!Array.isArray(records)) {
      return res.status(400).json({ error: 'records array is required' });
    }
    const cleanRecords = records.map((r: any) => {
      if (!isAllowedCollection(r.collection)) {
        throw new Error(`Forbidden collection name: ${r.collection}`);
      }
      const safeId = validateSafeDocId(r.id);
      if (!safeId) {
        throw new Error('Invalid document ID in batch migrate.');
      }
      return {
        ...r,
        id: safeId,
        data: stripCredentialFieldsFromWrite(r.collection, r.data),
      };
    });

    const result = await dbBatchMigrate(cleanRecords);
    res.json({ success: true, ...result });
  } catch (error: any) {
    console.error('BATCH MIGRATE DB Error:', error);
    res.status(400).json({ error: error.message || 'Failed to execute batch migrate' });
  }
});

// 8. BATCH transaction & Invoice Sequence Management
app.get('/api/db/next-invoice', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const branchId = req.query.branchId as string;
    const prefix = req.query.prefix as string;
    if (!branchId || !prefix) {
      return res.status(400).json({ error: 'branchId and prefix are required' });
    }
    if (authUser.role !== 'super_admin' && authUser.branchId && branchId !== authUser.branchId) {
      return res.status(403).json({ error: 'Cannot preview invoices for another branch.' });
    }

    const data = await dbPreviewNextInvoice(branchId, prefix);
    res.json({ data });
  } catch (err: any) {
    console.error('NEXT INVOICE PREVIEW Error:', err);
    res.status(500).json({ error: 'Failed to preview next invoice' });
  }
});

app.post('/api/db/allocate-invoice', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { branchId, prefix } = req.body || {};
    if (!branchId || !prefix) {
      return res.status(400).json({ error: 'branchId and prefix are required' });
    }
    if (authUser.role !== 'super_admin' && authUser.branchId && branchId !== authUser.branchId) {
      return res.status(403).json({ error: 'Cannot allocate invoices for another branch.' });
    }

    const data = await dbAllocateNextInvoice(branchId, prefix);
    res.json({ data });
  } catch (error: any) {
    console.error('ALLOCATE INVOICE Error:', error);
    res.status(500).json({ error: 'Failed to allocate invoice' });
  }
});

app.post('/api/db-batch/transaction', requireAuth, async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const { writes } = req.body || {};
    if (!Array.isArray(writes)) {
      return res.status(400).json({ error: 'writes array is required' });
    }

    const sanitizedWrites = [];
    for (const op of writes) {
      if (!op || !isAllowedCollection(op.collection)) {
        return res.status(400).json({ error: `Forbidden collection name: ${op?.collection}` });
      }
      const safeId = validateSafeDocId(op.id);
      if (!safeId) {
        return res.status(400).json({ error: 'Invalid document ID in transaction.' });
      }
      const opType = op.type === 'delete' ? 'delete' : op.type === 'update' ? 'update' : 'set';
      const perm = assertWriteAllowed(authUser, op.collection, opType, safeId, op.data);
      if (!perm.allowed) {
        return res.status(403).json({ error: perm.reason });
      }
      sanitizedWrites.push({
        ...op,
        id: safeId,
        type: opType,
        ...(op.data ? { data: stripCredentialFieldsFromWrite(op.collection, op.data) } : {}),
      });
    }

    const { versions, prevVersions } = await dbBatchTransaction(sanitizedWrites);
    res.json({ success: true, versions, prevVersions });
  } catch (error: any) {
    console.error('BATCH TRANSACTION DB Error:', error);
    res.status(500).json({ error: 'Failed to execute batch transaction' });
  }
});

// Original Gemini chat assistant endpoint (now strictly authenticated)
app.post('/api/gemini/chat', requireAuth, async (req, res) => {
  try {
    const { prompt } = req.body || {};
    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({ error: 'Prompt is required' });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(400).json({
        error: 'GEMINI_API_KEY environment variable is not set.',
      });
    }

    const ai = new GoogleGenAI({
      apiKey: apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash',
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
        systemInstruction:
          'You are an intelligent business assistant for a Boutique POS system. Answer questions clearly and concisely to help manage inventory, sales, and analytics.',
      },
    });

    res.json({ text: response.text });
  } catch (error: any) {
    console.error('Gemini API Error:', error);
    res.status(500).json({ error: 'Failed to generate content' });
  }
});
