import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { Navigate, useNavigate } from 'react-router';
import { signInWithEmailAndPassword, setPersistence, browserSessionPersistence } from 'firebase/auth';
import { auth } from '../lib/firebase';
import { Lock, Mail, ArrowRight } from 'lucide-react';
import { motion } from 'motion/react';
import { InstallPWA } from '../components/InstallPWA';
import { MCLogo } from '../components/MCLogo';
import { apiFetch, setMemoryAccessToken } from '../lib/apiUrl';

import bgImage from '../assets/images/unstitched_suits_bg_1794990856397.jpg';

export function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const { user, loginOfflineUser, logout } = useAuth();
  const navigate = useNavigate();

  if (user) {
    return (
      <div className="min-h-screen bg-[#090D16] flex flex-col items-center justify-center p-4 relative overflow-hidden">
        <img
          src={bgImage}
          alt="Manzoor Collection Unstitched Ladies Suits"
          referrerPolicy="no-referrer"
          className="absolute inset-0 w-full h-full object-cover object-center scale-105 pointer-events-none"
        />
        <div className="absolute inset-0 bg-gradient-to-br from-[#090D16]/85 via-[#090D16]/75 to-[#090D16]/90 backdrop-blur-[2px] pointer-events-none" />
        <motion.div 
          initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}
          className="bg-[#111827]/90 backdrop-blur-xl p-8 rounded-2xl shadow-2xl border border-white/10 max-w-sm w-full text-center relative z-10 overflow-hidden"
        >
          <div className="absolute inset-0 bg-gradient-to-br from-blue-500/5 to-transparent pointer-events-none" />
          <div className="mx-auto mb-6 flex justify-center relative z-10">
            <MCLogo className="w-20 h-20 shadow-[0_0_30px_rgba(59,130,246,0.15)]" />
          </div>
          <h2 className="text-xl font-medium text-white mb-2 relative z-10 font-serif">Already Logged In</h2>
          <p className="text-zinc-400 mb-8 text-sm relative z-10 font-light tracking-wide">
            You are currently logged in as <br/><strong className="text-zinc-300 font-medium">{user.email}</strong>
          </p>
          <div className="space-y-3 relative z-10">
            <button
              onClick={() => navigate('/')}
              className="w-full py-3 bg-gradient-to-r from-blue-600 to-blue-700 text-white rounded-xl font-medium hover:from-blue-500 hover:to-blue-600 transition shadow-lg shadow-blue-900/20"
            >
              Continue to Dashboard
            </button>
            <button
              onClick={() => logout()}
              className="w-full py-3 bg-white/5 text-zinc-300 rounded-xl font-medium hover:bg-white/10 transition border border-white/5"
            >
              Sign out and switch accounts
            </button>
          </div>
        </motion.div>
      </div>
    );
  }

  const attemptOfflineDbLogin = async (trimmedEmail: string, rawPassword: string) => {
    const res = await apiFetch('/api/auth/offline-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: trimmedEmail, password: rawPassword }),
    });
    if (res?.user) {
      if (res?.token) {
        setMemoryAccessToken(res.token);
      }
      loginOfflineUser(res.user);
      try {
        const { recordActivityLog } = await import('../lib/activityLogger');
        await recordActivityLog({
          action: 'Offline DB Login',
          category: 'Auth',
          details: `User signed in using local database (${res.dialect || 'db'}) for ${trimmedEmail}`,
          user: res.user,
        });
      } catch (e) {}
      navigate('/');
      return true;
    }
    return false;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    
    try {
      const trimmedEmail = email.trim().toLowerCase();

      // If browser is offline, authenticate directly against local MSSQL/Postgres database
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const loggedInOffline = await attemptOfflineDbLogin(trimmedEmail, password);
        if (loggedInOffline) return;
      }

      // Step 1: Detect branch configuration for this email (no unauthenticated /api/db queries)
      let branchConfigToUse = null;

      if (
        trimmedEmail !== 'admin@manzoor.com' &&
        trimmedEmail !== 'mainbranch@manzoor.com' &&
        trimmedEmail !== 'clintkarachi@gmail.com'
      ) {
        try {
          const branchRes = await apiFetch(
            '/api/auth/branch-config',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email: trimmedEmail }),
            },
            0
          );
          if (branchRes?.firebaseConfig) {
            branchConfigToUse = branchRes.firebaseConfig;
          }
        } catch {
          // Fallback to bundled branch-configs.json when server is unreachable
          try {
            const branchConfigsFallback = await import('../lib/branch-configs.json').then(
              (m) => m.default || m
            );
            const fallbackBranchId = Object.keys(branchConfigsFallback || {}).find((bId) => {
              const cfg = branchConfigsFallback[bId];
              return cfg && String(cfg.adminEmail || '').trim().toLowerCase() === trimmedEmail;
            });
            if (fallbackBranchId) {
              branchConfigToUse = branchConfigsFallback[fallbackBranchId];
            }
          } catch {}
        }
      }

      // Step 2: Try Firebase auth when online, then fallback seamlessly to local MSSQL/Postgres auth
      try {
        const firebase = await import('../lib/firebase');
        firebase.switchFirebaseProject(branchConfigToUse);

        await setPersistence(firebase.auth, browserSessionPersistence);
        const userCred = await signInWithEmailAndPassword(firebase.auth, trimmedEmail, password);

        let firebaseIdToken = '';
        try {
          firebaseIdToken = await userCred.user.getIdToken();
          if (firebaseIdToken) {
            setMemoryAccessToken(firebaseIdToken);
            const sessionRes = await apiFetch('/api/auth/firebase-session', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${firebaseIdToken}`,
              },
              body: JSON.stringify({ idToken: firebaseIdToken }),
            });
            if (sessionRes?.token) {
              setMemoryAccessToken(sessionRes.token);
            }
            if (sessionRes?.user) {
              try {
                localStorage.setItem(
                  `appUser_${userCred.user.uid}`,
                  JSON.stringify(sessionRes.user)
                );
              } catch {}
            }
          }
        } catch (sessionErr: any) {
          const msg = String(sessionErr?.message || '');
          const isExplicitBackendRejection =
            msg.includes('status 403') ||
            msg.includes('status 401') ||
            msg.includes('status 429');
          if (isExplicitBackendRejection) {
            await firebase.auth.signOut().catch(() => {});
            setMemoryAccessToken(null);
            const authErr = new Error(msg) as any;
            authErr.isBackendSessionError = true;
            throw authErr;
          }
          console.warn('Backend session exchange notice:', sessionErr);
        }

        // Cache offline password hash in MSSQL/Postgres so future offline logins work
        apiFetch('/api/auth/offline-set-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: trimmedEmail,
            password,
            uid: userCred.user.uid,
            name: userCred.user.displayName || trimmedEmail.split('@')[0],
            ...(firebaseIdToken ? { firebaseIdToken } : {}),
          }),
        }).catch(() => {});

        try {
          const { recordActivityLog } = await import('../lib/activityLogger');
          await recordActivityLog({
            action: 'User Login',
            category: 'Auth',
            details: `User signed in successfully with email ${trimmedEmail}`,
            user: {
              uid: userCred.user.uid,
              email: userCred.user.email,
              name: userCred.user.displayName || trimmedEmail.split('@')[0],
            }
          });
        } catch (e) {}

        window.location.href = '/';
        return;
      } catch (firebaseErr: any) {
        if (firebaseErr?.isBackendSessionError) {
          throw firebaseErr;
        }
        // Fallback to local database login (covers offline shops & offline-created accounts)
        try {
          const loggedInOffline = await attemptOfflineDbLogin(trimmedEmail, password);
          if (loggedInOffline) return;
        } catch (offlineErr: any) {
          if (firebaseErr?.code === 'auth/network-request-failed') {
            throw offlineErr;
          }
          if (String(offlineErr?.message || '').includes('status 500') && !String(firebaseErr?.code || '').startsWith('auth/')) {
            throw offlineErr;
          }
          throw firebaseErr;
        }
        throw firebaseErr;
      }
    } catch (err: any) {
      console.error("Login failed:", err);
      let msg = "Authentication failed. Please check your email and password.";
      if (err.code === 'auth/invalid-credential' || err.message?.includes('invalid-credential')) {
        msg = "Invalid email or password. Please verify your credentials and try again.";
      } else if (err.code === 'auth/user-not-found') {
        msg = "No account found with this email address.";
      } else if (err.code === 'auth/wrong-password') {
        msg = "Incorrect password. Please try again.";
      } else if (err.code === 'auth/too-many-requests') {
        msg = "Too many failed attempts. Please wait a moment and try again.";
      } else if (err.message) {
        msg = err.message.replace(/^Request failed with status \d+:\s*/, '').replace(/^\{"error":"(.*)"\}$/, '$1');
      }
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center relative overflow-hidden bg-[#090D16] font-sans px-4 py-12">
      {/* Unstitched Ladies Suits Boutique Background Image */}
      <img
        src={bgImage}
        alt="Manzoor Collection Unstitched Ladies Suits"
        referrerPolicy="no-referrer"
        className="absolute inset-0 w-full h-full object-cover object-center scale-105 pointer-events-none select-none"
      />
      {/* Balanced dark editorial overlay for legibility */}
      <div className="absolute inset-0 bg-gradient-to-br from-[#090D16]/80 via-[#090D16]/65 to-[#090D16]/88 backdrop-blur-[1.5px] pointer-events-none" />
      <div className="absolute -top-40 left-1/2 -translate-x-1/2 w-[640px] h-[320px] bg-blue-600/15 blur-[120px] rounded-full pointer-events-none" />

      {/* Login Card */}
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
        className="relative z-10 w-full max-w-md"
      >
        <div className="bg-[#111827]/88 backdrop-blur-xl border border-white/10 rounded-2xl shadow-[0_25px_70px_-15px_rgba(0,0,0,0.85)] p-8 sm:p-10">
          <div className="flex flex-col items-center text-center mb-8">
            <MCLogo className="w-16 h-16 mb-5" />
            <h1 className="font-display text-2xl font-bold tracking-tight text-white">
              Manzoor Collection
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              Multi-Branch Retail &amp; Financial Ledger
            </p>
          </div>

          <form className="space-y-5" onSubmit={handleSubmit}>
            {error && (
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="bg-rose-950/50 border border-rose-800/60 rounded-xl p-4 text-center">
                <p className="text-xs text-rose-200">{error}</p>
              </motion.div>
            )}

            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-slate-300">Email Address</label>
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none">
                  <Mail className="h-4 w-4 text-slate-500 group-focus-within:text-blue-400 transition-colors" />
                </div>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="block w-full pl-10 pr-3.5 bg-[#090D16] border border-slate-700/80 rounded-lg py-3 text-sm text-white focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none transition-colors placeholder-slate-500"
                  placeholder="admin@manzoor.com"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-slate-300">Password</label>
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none">
                  <Lock className="h-4 w-4 text-slate-500 group-focus-within:text-blue-400 transition-colors" />
                </div>
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="block w-full pl-10 pr-3.5 bg-[#090D16] border border-slate-700/80 rounded-lg py-3 text-sm text-white focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none transition-colors placeholder-slate-500"
                  placeholder="••••••••"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full mt-2 flex justify-center items-center py-3 px-4 rounded-lg text-sm font-semibold text-white bg-blue-600 hover:bg-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 transition-colors cursor-pointer"
            >
              {loading ? "Authenticating..." : "Sign In"}
              {!loading && <ArrowRight className="w-4 h-4 ml-2" />}
            </button>
          </form>

          <div className="mt-8 flex flex-col items-center justify-center gap-3 border-t border-slate-800 pt-6">
            <InstallPWA className="!py-2.5 !px-5 !bg-slate-800 hover:!bg-slate-700 !text-slate-200 !shadow-none border border-slate-700 !text-xs !font-semibold rounded-lg transition-colors" />
            <p className="text-[11px] text-slate-500 text-center">
              Install desktop or mobile app for offline POS access
            </p>
          </div>
        </div>

        <div className="mt-6 text-center text-xs text-slate-300/80 drop-shadow">
          <p>&copy; 2026 Manzoor Collection &middot; Retail ERP</p>
        </div>
      </motion.div>
    </div>
  );
}
