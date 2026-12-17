import { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import { User as FirebaseUser, onAuthStateChanged, signOut } from 'firebase/auth';
import {
  clearBrowserCacheForLogout,
  doc,
  hydrateMemoryFromIndexedDB,
  initializeBrowserCacheForUser,
  setDoc,
} from '../lib/customFirestore';
import { setStorageUserScope } from '../lib/offlineStorage';
import { apiFetch, hasMemoryAccessToken, registerAuthRefresher, setMemoryAccessToken } from '../lib/apiUrl';
import toast from 'react-hot-toast';
import { auth, db, mainAuth, mainDb, safeDocSnapshot } from '../lib/firebase';

export type UserRole = 'super_admin' | 'branch_admin' | 'staff' | 'billing_only' | 'limited_access' | 'sales_stock_only' | 'online_team' | 'new_limited_access' | 'cashier' | 'online_sale_login';

export interface AppUser {
  uid: string;
  email: string | null;
  name: string;
  role: UserRole;
  branchId?: string | null;
  tenantId: string;
}

interface AuthContextType {
  user: AppUser | null;
  firebaseUser: FirebaseUser | null;
  loading: boolean;
  logout: () => Promise<void>;
  loginOfflineUser: (appUser: AppUser) => void;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  firebaseUser: null,
  loading: true,
  logout: async () => {},
  loginOfflineUser: () => {},
});

export const useAuth = () => useContext(AuthContext);

function buildScopeKey(u: { uid: string; tenantId?: string | null }): string {
  return `${u.tenantId || 'CzUMfpmdGJWpFhJYaFdjRBGI1vH3'}::${u.uid}`;
}

function getInitialBranchHint(u: { branchId?: string | null }): string | null {
  if (u.branchId && u.branchId !== 'all') return u.branchId;
  try {
    const saved = localStorage.getItem('lastActiveBranchId');
    if (saved) return saved;
  } catch {}
  return 'main';
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [user, setUser] = useState<AppUser | null>(null);
  const [loading, setLoading] = useState(true);

  const loginOfflineUser = (appUser: AppUser) => {
    const scopeKey = buildScopeKey(appUser);
    setStorageUserScope(scopeKey);
    setUser(appUser);
    setFirebaseUser({
      email: appUser.email,
      uid: appUser.uid,
      displayName: appUser.name,
    } as any);
    sessionStorage.setItem('offline_app_user', JSON.stringify(appUser));
    initializeBrowserCacheForUser({
      scopeKey,
      branchId: getInitialBranchHint(appUser),
      tenantId: appUser.tenantId,
      role: appUser.role,
    }).catch(() => {});
  };

  useEffect(() => {
    let active = true;
    try {
      sessionStorage.removeItem('demo_app_user');
    } catch {}

    registerAuthRefresher(async () => {
      try {
        const currentFbUser = auth.currentUser;
        if (currentFbUser && typeof currentFbUser.getIdToken === 'function') {
          const freshIdToken = await currentFbUser.getIdToken(true);
          if (freshIdToken) {
            const sessionRes = await apiFetch(
              '/api/auth/firebase-session',
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${freshIdToken}`,
                },
                body: JSON.stringify({ idToken: freshIdToken }),
              },
              0
            );
            if (sessionRes?.token) {
              setMemoryAccessToken(sessionRes.token);
              return true;
            }
          }
        }
        const meRes = await apiFetch('/api/auth/me', {}, 0);
        if (meRes?.token) {
          setMemoryAccessToken(meRes.token);
          return true;
        }
      } catch {}
      return false;
    });

    const handleUnrecoverableUnauthorized = () => {
      if (!active) return;
      // Only sign out if there is no active offline mode and token truly cleared/failed
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      sessionStorage.removeItem('offline_app_user');
      setMemoryAccessToken(null);
      setUser(null);
      setFirebaseUser(null);
      setLoading(false);
    };
    window.addEventListener('mc-unauthorized', handleUnrecoverableUnauthorized);

    const bootstrapSessionUser = async (parsed: AppUser) => {
      const scopeKey = buildScopeKey(parsed);
      setStorageUserScope(scopeKey);
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        try {
          const res = await apiFetch('/api/auth/me', {}, 0);
          if (res?.token && active) {
            setMemoryAccessToken(res.token);
          }
        } catch (err: any) {
          // If server rejects with 401 and we have no valid stored token, clear stale offline session
          if (String(err?.message || '').includes('status 401') || !hasMemoryAccessToken()) {
            sessionStorage.removeItem('offline_app_user');
            setMemoryAccessToken(null);
            if (active) {
              setUser(null);
              setFirebaseUser(null);
              setLoading(false);
            }
            return;
          }
        }
      }
      if (typeof navigator !== 'undefined' && navigator.onLine !== false && !hasMemoryAccessToken()) {
        sessionStorage.removeItem('offline_app_user');
        if (active) {
          setUser(null);
          setFirebaseUser(null);
          setLoading(false);
        }
        return;
      }
      await hydrateMemoryFromIndexedDB(scopeKey);
      if (!active) return;
      setUser(parsed);
      setFirebaseUser({
        email: parsed.email,
        uid: parsed.uid,
        displayName: parsed.name,
      } as any);
      setLoading(false);
      initializeBrowserCacheForUser({
        scopeKey,
        branchId: getInitialBranchHint(parsed),
        tenantId: parsed.tenantId,
        role: parsed.role,
      }).catch(() => {});
    };

    const savedOfflineUser = sessionStorage.getItem('offline_app_user');
    if (savedOfflineUser) {
      try {
        const parsed = JSON.parse(savedOfflineUser);
        bootstrapSessionUser(parsed);
        return () => {
          active = false;
          registerAuthRefresher(null);
          window.removeEventListener('mc-unauthorized', handleUnrecoverableUnauthorized);
        };
      } catch (e) {}
    }

    const exchangeFirebaseSession = async (fUser: FirebaseUser, forceRefresh = false) => {
      const idToken = await fUser.getIdToken(forceRefresh);
      if (!idToken || !active) return null;
      setMemoryAccessToken(idToken);
      const sessionRes = await apiFetch(
        '/api/auth/firebase-session',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ idToken }),
        },
        1
      );
      if (sessionRes?.token && active) {
        setMemoryAccessToken(sessionRes.token);
      }
      return (sessionRes?.user as AppUser) || null;
    };

    let unsubDoc: (() => void) | null = null;
    const unsubscribe = onAuthStateChanged(auth, async (fUser) => {
      if (unsubDoc) {
        unsubDoc();
        unsubDoc = null;
      }
      if (sessionStorage.getItem('offline_app_user')) {
        return;
      }
      setFirebaseUser(fUser);
      if (fUser) {
        let sessionUserFromServer: AppUser | null = null;
        try {
          try {
            sessionUserFromServer = await exchangeFirebaseSession(fUser, false);
          } catch (firstErr: any) {
            const firstMsg = String(firstErr?.message || '');
            if (firstMsg.includes('status 401')) {
              // Retry once with force-refreshed Firebase ID token
              sessionUserFromServer = await exchangeFirebaseSession(fUser, true);
            } else {
              throw firstErr;
            }
          }
        } catch (sessionErr: any) {
          const msg = String(sessionErr?.message || '');
          const isExplicitReject = msg.includes('status 403') || msg.includes('status 401');
          if (isExplicitReject && active) {
            setMemoryAccessToken(null);
            toast.error(msg.replace(/^Request failed with status \d+:\s*/, ''));
            signOut(auth).catch(() => {});
            setUser(null);
            setFirebaseUser(null);
            setLoading(false);
            return;
          }
          console.warn('Firebase backend session exchange notice:', sessionErr);
        }
        if (!active) return;
        let snapshotResolved = false;
        const isSuperAdminEmail = fUser.email === 'admin@manzoor.com' || fUser.email === 'clintkarachi@gmail.com' || fUser.email === 'mainbranch@manzoor.com';
        const cachedUser = localStorage.getItem(`appUser_${fUser.uid}`);
        let initialTenantId = sessionUserFromServer?.tenantId || 'CzUMfpmdGJWpFhJYaFdjRBGI1vH3';
        let initialBranchId: string | null = sessionUserFromServer?.branchId ?? null;
        let initialRole: string | undefined = isSuperAdminEmail ? 'super_admin' : sessionUserFromServer?.role;

        if (sessionUserFromServer) {
          if (isSuperAdminEmail) {
            sessionUserFromServer.role = 'super_admin';
          }
          try {
            localStorage.setItem(`appUser_${fUser.uid}`, JSON.stringify(sessionUserFromServer));
          } catch {}
          const scopeKey = buildScopeKey({ uid: fUser.uid, tenantId: initialTenantId });
          setStorageUserScope(scopeKey);
          await hydrateMemoryFromIndexedDB(scopeKey);
          if (!active) return;
          setUser(sessionUserFromServer);
          setLoading(false);
          initializeBrowserCacheForUser({
            scopeKey,
            branchId: getInitialBranchHint({ branchId: initialBranchId }),
            tenantId: initialTenantId,
            role: initialRole,
          }).catch(() => {});
        } else if (cachedUser) {
          try {
            const parsedUser = JSON.parse(cachedUser);
            if (isSuperAdminEmail) {
              parsedUser.role = 'super_admin';
            }
            initialTenantId = parsedUser.tenantId || initialTenantId;
            initialBranchId = parsedUser.branchId ?? null;
            initialRole = parsedUser.role;

            const scopeKey = buildScopeKey({ uid: fUser.uid, tenantId: initialTenantId });
            setStorageUserScope(scopeKey);
            await hydrateMemoryFromIndexedDB(scopeKey);
            if (!active) return;

            setUser(parsedUser);
            setLoading(false);

            initializeBrowserCacheForUser({
              scopeKey,
              branchId: getInitialBranchHint({ branchId: initialBranchId }),
              tenantId: initialTenantId,
              role: initialRole,
            }).catch(() => {});
          } catch(e){}
        } else {
          const scopeKey = buildScopeKey({ uid: fUser.uid, tenantId: initialTenantId });
          setStorageUserScope(scopeKey);
          await hydrateMemoryFromIndexedDB(scopeKey);
        }

        const safetyTimeout = setTimeout(() => {
          if (!snapshotResolved && active) {
            console.warn("Firestore onSnapshot timed out. Proceeding with cache or fallback user.");
            setUser((prev) => {
              if (prev) return prev;
              return {
                uid: fUser.uid,
                email: fUser.email,
                name: fUser.displayName || 'User',
                role: isSuperAdminEmail ? 'super_admin' : 'sales_stock_only',
                branchId: null,
                tenantId: initialTenantId,
              };
            });
            setLoading(false);
          }
        }, 4000);

        const userDbToUse = (isSuperAdminEmail || auth === mainAuth) ? mainDb : db;

        unsubDoc = safeDocSnapshot(doc(userDbToUse, 'users', fUser.uid), (docSnap) => {
          snapshotResolved = true;
          clearTimeout(safetyTimeout);
          if (!active) return;

          if (docSnap.exists()) {
            const data = docSnap.data();
            let resolvedRole = data.role;
            if (isSuperAdminEmail) {
              resolvedRole = 'super_admin';
            }
            if (data.role !== resolvedRole) {
              setDoc(doc(userDbToUse, 'users', fUser.uid), { role: resolvedRole }, { merge: true }).catch(console.error);
            }
            const appUser = { uid: fUser.uid, ...data, role: resolvedRole, tenantId: data.tenantId || initialTenantId } as AppUser;
            const scopeKey = buildScopeKey(appUser);
            setStorageUserScope(scopeKey);
            setUser(prev => prev && JSON.stringify(prev) === JSON.stringify(appUser) ? prev : appUser);
            try { localStorage.setItem(`appUser_${fUser.uid}`, JSON.stringify(appUser)); } catch(e) { console.error('Failed to cache user:', e); }

            initializeBrowserCacheForUser({
              scopeKey,
              branchId: getInitialBranchHint(appUser),
              tenantId: appUser.tenantId,
              role: appUser.role,
            }).catch(() => {});
          } else {
            const newAppUser: AppUser = {
              uid: fUser.uid,
              email: fUser.email,
              name: fUser.displayName || 'User',
              role: isSuperAdminEmail ? 'super_admin' : 'sales_stock_only',
              branchId: isSuperAdminEmail ? null : 'main',
              tenantId: 'CzUMfpmdGJWpFhJYaFdjRBGI1vH3',
            };
            const scopeKey = buildScopeKey(newAppUser);
            setStorageUserScope(scopeKey);
            setUser(prev => prev && JSON.stringify(prev) === JSON.stringify(newAppUser) ? prev : newAppUser);
            try { localStorage.setItem(`appUser_${fUser.uid}`, JSON.stringify(newAppUser)); } catch(e) { console.error('Failed to cache new user:', e); }
            setDoc(doc(userDbToUse, 'users', fUser.uid), newAppUser).catch(e => {
              console.error("Could not bootstrap user (might not be first user or rules blocked it):", e);
            });

            initializeBrowserCacheForUser({
              scopeKey,
              branchId: getInitialBranchHint(newAppUser),
              tenantId: newAppUser.tenantId,
              role: newAppUser.role,
            }).catch(() => {});
          }
          setLoading(false);
        }, (error: any) => {
          snapshotResolved = true;
          clearTimeout(safetyTimeout);
          if (error?.message?.includes("Quota")) {
            console.warn("AuthContext onSnapshot error (Quota Exceeded):", error.message);
            toast.error("Database Error. Data will load tomorrow.. Some features will be unavailable.");
          } else {
            console.error("AuthContext onSnapshot error:", error?.message || 0);
          }
          setLoading(false);
        });
      } else {
        setUser(null);
        setLoading(false);
      }
    });

    return () => {
      active = false;
      registerAuthRefresher(null);
      window.removeEventListener('mc-unauthorized', handleUnrecoverableUnauthorized);
      if (unsubDoc) unsubDoc();
      unsubscribe();
    };
  }, [auth]);

  const logout = async () => {
    const scopeToClear = user ? buildScopeKey(user) : undefined;
    const uidToClear = user?.uid;

    if (user) {
      import('../lib/activityLogger').then(({ recordActivityLog }) => {
        recordActivityLog({
          action: 'User Logout',
          category: 'Auth',
          details: `User signed out (${user.email || user.name})`,
          user,
        }).catch(() => {});
      });
    }

    sessionStorage.removeItem('demo_app_user');
    sessionStorage.removeItem('offline_app_user');
    sessionStorage.removeItem('profit_loss_unlocked');
    try {
      if (uidToClear) localStorage.removeItem(`appUser_${uidToClear}`);
      localStorage.removeItem('appBranches');
      localStorage.removeItem('lastActiveBranchId');
    } catch {}

    setMemoryAccessToken(null);
    apiFetch('/api/auth/logout', { method: 'POST' }, 0).catch(() => {});
    setUser(null);
    setFirebaseUser(null);

    await clearBrowserCacheForLogout(scopeToClear);

    try {
      await signOut(auth);
    } catch (e) {
      console.warn("SignOut failed or bypassed:", e);
    }
    const { switchFirebaseProject } = await import('../lib/firebase');
    switchFirebaseProject(null);
  };

  return (
    <AuthContext.Provider value={{ user, firebaseUser, loading, logout, loginOfflineUser }}>
      {children}
    </AuthContext.Provider>
  );
}
