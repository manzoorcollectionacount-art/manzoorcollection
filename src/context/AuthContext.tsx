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

    const bootstrapSessionUser = async (parsed: AppUser) => {
      const scopeKey = buildScopeKey(parsed);
      setStorageUserScope(scopeKey);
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
        return () => { active = false; };
      } catch (e) {}
    }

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
        let snapshotResolved = false;
        const isSuperAdminEmail = fUser.email === 'admin@manzoor.com' || fUser.email === 'clintkarachi@gmail.com' || fUser.email === 'mainbranch@manzoor.com';
        const cachedUser = localStorage.getItem(`appUser_${fUser.uid}`);
        let initialTenantId = 'CzUMfpmdGJWpFhJYaFdjRBGI1vH3';
        let initialBranchId: string | null = null;
        let initialRole: string | undefined = isSuperAdminEmail ? 'super_admin' : undefined;

        if (cachedUser) {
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
