import React, { useEffect, useState } from 'react';
import { useAuth, UserRole, AppUser } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';
import { useSettings } from '../context/SettingsContext';
import { collection, query, where, doc, setDoc, updateDoc, deleteDoc, generateFirestoreId } from '../lib/customFirestore';
import { createUserWithEmailAndPassword } from 'firebase/auth';
import { db, safeCollectionSnapshot, secondaryAuth } from '../lib/firebase';
import { apiFetch } from '../lib/apiUrl';
import { Plus, UserCog, Trash2, KeyRound, Edit, Check, X, ShieldCheck, Copy } from 'lucide-react';
import toast from 'react-hot-toast';

function generateSecureTempPassword(length = 12): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  const buf = new Uint32Array(length);
  window.crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[buf[i] % chars.length];
  }
  return out;
}

export function Users() {
  const { user } = useAuth();
  const { activeBranchId, branches } = useBranch();
  const { enableDeletion } = useSettings();
  const [users, setUsers] = useState<AppUser[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  
  // Adding New User State
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('sales_stock_only');
  const [branchIdForNewUser, setBranchIdForNewUser] = useState<string>('main');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // Editing User State
  const [editingUser, setEditingUser] = useState<AppUser | null>(null);
  const [editRole, setEditRole] = useState<UserRole>('sales_stock_only');
  const [editBranchId, setEditBranchId] = useState<string>('main');
  const [isUpdating, setIsUpdating] = useState(false);

  // Security Modals (replace browser alert/confirm)
  const [showGenerateConfirm, setShowGenerateConfirm] = useState(false);
  const [generatedCreds, setGeneratedCreds] = useState<{ branchName: string; email: string; password: string }[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<{ uid: string; role: string; name?: string } | null>(null);

  useEffect(() => {
    if (!user) return;
    
    // Super admin sees all users in their tenant, or branch admin sees users in their branch
    let q: any = collection(db, 'users');
    if (user.role !== 'super_admin') {
      q = query(q, where('branchId', '==', user.branchId || ''));
    } else if (activeBranchId) {
      q = query(q, where('branchId', '==', activeBranchId));
    }
    
    const unsub = safeCollectionSnapshot(q, snap => {
      setUsers(snap.docs.map(d => ({ uid: d.id, ...(d.data() as any) } as AppUser)));
    });
    
    return unsub;
  }, [user, activeBranchId]);

  useEffect(() => {
    // Defaults for new user
    if (user?.role === 'branch_admin') {
      setBranchIdForNewUser(user.branchId || 'main');
    } else {
      setBranchIdForNewUser(activeBranchId || 'main');
    }
  }, [user, activeBranchId]);

  const handleGenerateDefaults = async () => {
    setShowGenerateConfirm(false);
    setIsSubmitting(true);
    const created: { branchName: string; email: string; password: string }[] = [];

    const branchesToProcess = [{ id: 'main', name: 'Main Branch HQ' }, ...branches.filter((b) => b.id !== 'main')];

    for (const b of branchesToProcess) {
      const bEmail = `${b.name.toLowerCase().replace(/[^a-z0-9]/g, '')}@manzoor.com`;
      const bPass = generateSecureTempPassword(12);
      try {
        let newUid = generateFirestoreId();
        if (typeof navigator === 'undefined' || navigator.onLine) {
          try {
            const cred = await createUserWithEmailAndPassword(secondaryAuth, bEmail, bPass);
            newUid = cred.user.uid;
            secondaryAuth.signOut().catch(() => {});
          } catch (fbErr: any) {
            if (fbErr?.code === 'auth/email-already-in-use') {
              throw fbErr;
            }
          }
        }
        const profile = {
          email: bEmail,
          name: `${b.name} Admin`,
          role: 'branch_admin',
          branchId: b.id,
          tenantId: user?.tenantId || user?.uid,
        };
        await setDoc(doc(db, 'users', newUid), profile);
        await apiFetch('/api/auth/offline-set-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...profile, uid: newUid, password: bPass }),
        });
        created.push({ branchName: b.name, email: bEmail, password: bPass });
      } catch (err: any) {
        console.warn(`Failed to create ${bEmail}: ${err.message}`);
      }
    }

    setIsSubmitting(false);
    if (created.length > 0) {
      setGeneratedCreds(created);
      toast.success(`Generated ${created.length} branch account(s). Save these credentials now.`);
    } else {
      toast('All branch accounts already exist or could not be created.');
    }
  };

  const handleAddUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!branchIdForNewUser && role !== 'super_admin') {
      setErrorMsg("Please select a branch.");
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (users.some(u => (u.email || '').trim().toLowerCase() === normalizedEmail)) {
      setErrorMsg("An account with this email already exists in the system.");
      return;
    }
    
    setErrorMsg('');
    setIsSubmitting(true);
    
    let bAuth = secondaryAuth;
    try {
      let newUid = generateFirestoreId();

      if (typeof navigator === 'undefined' || navigator.onLine) {
        try {
          if (branchIdForNewUser && branchIdForNewUser !== 'main') {
            const branch = branches.find(b => b.id === branchIdForNewUser);
            const branchConfig = (branch as any)?.firebaseConfig;
            if (branchConfig) {
              const { getSecondaryAuthForBranch } = await import('../lib/firebase');
              bAuth = getSecondaryAuthForBranch(branchConfig);
            }
          }
          const userCredential = await createUserWithEmailAndPassword(bAuth, normalizedEmail, password);
          newUid = userCredential.user.uid;
        } catch (fbErr: any) {
          if (fbErr?.code === 'auth/email-already-in-use') {
            throw fbErr;
          }
          // If offline/network error, proceed with local MSSQL/Postgres account creation
          console.warn('Creating user in local offline database mode:', fbErr?.message);
        }
      }

      const profile = {
        email: normalizedEmail,
        name,
        role,
        branchId: role === 'super_admin' ? null : branchIdForNewUser,
        tenantId: user?.tenantId || user?.uid
      };
      
      // Save profile in active DB (MSSQL or Postgres)
      await setDoc(doc(db, 'users', newUid), profile);

      // Store offline login password hash so user can always sign in without internet
      await apiFetch('/api/auth/offline-set-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...profile, uid: newUid, password }),
      });
      
      toast.success(`User ${name} created with ${getRoleLabel(role)} access!`);

      // Reset form
      setShowAdd(false);
      setName('');
      setEmail('');
      setPassword('');
      setRole('sales_stock_only');
      
    } catch (err: any) {
      setErrorMsg(err.message || "Failed to create user");
    } finally {
      setIsSubmitting(false);
      bAuth.signOut().catch(() => {});
    }
  };

  const handleStartEdit = (u: AppUser) => {
    setEditingUser(u);
    setEditRole(u.role || 'sales_stock_only');
    setEditBranchId(u.branchId || 'main');
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setIsUpdating(true);
    try {
      await updateDoc(doc(db, 'users', editingUser.uid), {
        role: editRole,
        branchId: editRole === 'super_admin' ? null : editBranchId,
      });
      toast.success("User access permissions updated!");
      setEditingUser(null);
    } catch (err: any) {
      toast.error("Failed to update user: " + err.message);
    } finally {
      setIsUpdating(false);
    }
  };

  const handleDeleteRequest = (targetUserId: string, targetRole: string, targetName?: string) => {
    if (targetRole === 'super_admin' && user?.role !== 'super_admin') {
      toast.error('Only a Super Admin can delete another Super Admin.');
      return;
    }
    if (targetUserId === user?.uid) {
      toast.error('You cannot delete your own account.');
      return;
    }
    setDeleteTarget({ uid: targetUserId, role: targetRole, name: targetName });
  };

  const confirmDeleteUser = async () => {
    if (!deleteTarget) return;
    try {
      await deleteDoc(doc(db, 'users', deleteTarget.uid));
      toast.success('User profile deleted.');
    } catch (e: any) {
      toast.error('Failed to delete user profile: ' + e.message);
    } finally {
      setDeleteTarget(null);
    }
  };

  const getRoleLabel = (r: string) => {
    switch (r) {
      case 'super_admin': return 'Super Admin (Full Access)';
      case 'branch_admin': return 'Branch Admin';
      case 'staff': return 'Staff (Sales, Stock, Purchases, Vendors)';
      case 'sales_stock_only': return 'Sales/Bill, Inventory & Stock Transfer';
      case 'billing_only': return 'Billing, Inventory & Stock';
      case 'limited_access': return 'Stock, Inventory, Labour & Payroll';
      case 'online_team': return 'Online Team (Order Processing & Sales)';
      case 'online_sale_login': return 'Online Sale Login (Billing, Customers, Online Employees & Online Reports — No Dashboard)';
      case 'new_limited_access': return 'New Limited Access (Sales, Inventory, Labour & Payroll)';
      case 'cashier': return 'Casher Login (Dashboard, Inventory, Stock Transfer, Bills, Expenses, Purchase, Labour)';
      default: return r;
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center bg-white dark:bg-slate-900 p-4 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700">
        <div>
          <h2 className="text-xl font-semibold text-slate-800 dark:text-slate-100 flex items-center">
            <UserCog className="w-6 h-6 mr-3 text-sky-600" />
            System Logins & Access Control
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Create and manage branch staff logins. Staff with Sales & Stock access can perform Billing, Inventory, and Stock Transfers.
          </p>
        </div>
        <div className="flex gap-2">
          {user?.role === 'super_admin' && (
            <button
              onClick={() => setShowGenerateConfirm(true)}
              disabled={isSubmitting}
              className="flex items-center px-4 py-2 bg-amber-100 text-amber-700 font-medium rounded-md hover:bg-amber-200 transition shadow-sm text-sm cursor-pointer"
            >
              Generate Branch Logins
            </button>
          )}
          <button
            onClick={() => setShowAdd(!showAdd)}
            className="flex items-center px-4 py-2 bg-[#1e293b] text-sky-400 font-medium rounded-md hover:bg-slate-800 transition shadow-sm text-sm"
          >
            <Plus className="w-4 h-4 mr-1.5" />
            Create New Login
          </button>
        </div>
      </div>

      {showAdd && (
        <form onSubmit={handleAddUser} className="bg-white dark:bg-slate-900 p-6 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 space-y-4 max-w-3xl">
          <h3 className="text-lg font-medium text-slate-800 dark:text-slate-100 mb-4 border-b pb-2">Add New User Account</h3>
          
          {errorMsg && (
            <div className="bg-red-50 text-red-600 p-3 rounded text-sm border-l-4 border-red-500">
              {errorMsg}
            </div>
          )}
          
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200">Full Name</label>
              <input type="text" required value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Ali Ahmed" className="mt-1 block w-full rounded border-slate-300 dark:border-slate-600 py-2 px-3 bg-slate-50 dark:bg-slate-800/50 border focus:border-sky-500 dark:focus:border-sky-400 outline-none" />
            </div>
            
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200">Email Address</label>
              <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="user@branch.com" className="mt-1 block w-full rounded border-slate-300 dark:border-slate-600 py-2 px-3 bg-slate-50 dark:bg-slate-800/50 border focus:border-sky-500 dark:focus:border-sky-400 outline-none" />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200">Password</label>
              <input type="password" required minLength={6} value={password} onChange={e => setPassword(e.target.value)} className="mt-1 block w-full rounded border-slate-300 dark:border-slate-600 py-2 px-3 bg-slate-50 dark:bg-slate-800/50 border focus:border-sky-500 dark:focus:border-sky-400 outline-none" placeholder="Minimum 6 characters" />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200">System Role & Access</label>
              <select value={role} onChange={e => setRole(e.target.value as UserRole)} className="mt-1 block w-full rounded border-slate-300 dark:border-slate-600 py-2 px-3 bg-slate-50 dark:bg-slate-800/50 border outline-none font-medium">
                <option value="sales_stock_only">Sales/Bill, Inventory & Stock Transfer (Recommended)</option>
                <option value="online_sale_login">Online Sale Login (Billing, Customers, Online Employees & Online Reports — No Dashboard)</option>
                <option value="billing_only">Billing, Inventory & Stock</option>
                <option value="staff">Staff (Sales, Stock, Purchases, Vendors, Customers)</option>
                <option value="online_team">Online Team (Order Processing & Sales)</option>
                <option value="new_limited_access">New Limited Access (Sales, Inventory, Labour & Payroll)</option>
                <option value="cashier">Casher Login (Dashboard, Inventory, Stock Transfer, Bills, Expenses, Purchase, Labour)</option>
                <option value="limited_access">Limited Access (Stock, Inventory, Labour, Payroll)</option>
                {user?.role === 'super_admin' && <option value="branch_admin">Branch Admin (Full Branch Control)</option>}
                {user?.role === 'super_admin' && <option value="super_admin">Super Admin (All Branches & Full Access)</option>}
              </select>
            </div>

            {role !== 'super_admin' && (
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-200">Assign to Branch</label>
                <select 
                  required 
                  value={branchIdForNewUser} 
                  onChange={e => setBranchIdForNewUser(e.target.value)} 
                  disabled={user?.role === 'branch_admin'}
                  className="mt-1 block w-full rounded border-slate-300 dark:border-slate-600 py-2 px-3 bg-slate-50 dark:bg-slate-800/50 border outline-none disabled:bg-slate-100"
                >
                  <option value="main">Main Branch (HQ)</option>
                  {branches.map(b => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
          
          <div className="flex justify-end gap-3 mt-4">
            <button type="button" onClick={() => setShowAdd(false)} className="px-4 py-2 border border-slate-300 dark:border-slate-600 rounded text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/50">
              Cancel
            </button>
            <button type="submit" disabled={isSubmitting} className="px-4 py-2 bg-sky-600 text-white rounded text-sm font-medium hover:bg-sky-700 disabled:opacity-50 flex items-center">
              {isSubmitting ? 'Creating...' : (
                <>
                  <KeyRound className="w-4 h-4 mr-2" />
                  Create Login Account
                </>
              )}
            </button>
          </div>
        </form>
      )}

      {/* Edit User Modal */}
      {editingUser && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveEdit} className="bg-white dark:bg-slate-900 p-6 rounded-xl shadow-xl border border-slate-200 dark:border-slate-700 max-w-lg w-full space-y-4">
            <div className="flex justify-between items-center border-b pb-3">
              <h3 className="text-lg font-bold text-slate-800 dark:text-slate-100 flex items-center">
                <ShieldCheck className="w-5 h-5 mr-2 text-sky-600" />
                Edit Access Permissions
              </h3>
              <button type="button" onClick={() => setEditingUser(null)} className="text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1">User Account</label>
              <div className="p-2.5 bg-slate-50 dark:bg-slate-800 rounded text-sm font-medium text-slate-800 dark:text-slate-200">
                {editingUser.name} ({editingUser.email})
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">Role / Permissions</label>
              <select 
                value={editRole} 
                onChange={e => setEditRole(e.target.value as UserRole)}
                className="w-full rounded border-slate-300 dark:border-slate-600 py-2 px-3 bg-slate-50 dark:bg-slate-800 border outline-none font-medium"
              >
                <option value="sales_stock_only">Sales/Bill, Inventory & Stock Transfer (Recommended)</option>
                <option value="online_sale_login">Online Sale Login (Billing, Customers, Online Employees & Online Reports — No Dashboard)</option>
                <option value="billing_only">Billing, Inventory & Stock</option>
                <option value="staff">Staff (Sales, Stock, Purchases, Vendors, Customers)</option>
                <option value="online_team">Online Team (Order Processing & Sales)</option>
                <option value="new_limited_access">New Limited Access (Sales, Inventory, Labour & Payroll)</option>
                <option value="cashier">Casher Login (Dashboard, Inventory, Stock Transfer, Bills, Expenses, Purchase, Labour)</option>
                <option value="limited_access">Limited Access (Stock, Inventory, Labour & Payroll)</option>
                {user?.role === 'super_admin' && <option value="branch_admin">Branch Admin (Full Branch Control)</option>}
                {user?.role === 'super_admin' && <option value="super_admin">Super Admin (All Branches & Full Access)</option>}
              </select>
            </div>

            {editRole !== 'super_admin' && (
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-1">Assigned Branch</label>
                <select 
                  value={editBranchId} 
                  onChange={e => setEditBranchId(e.target.value)}
                  className="w-full rounded border-slate-300 dark:border-slate-600 py-2 px-3 bg-slate-50 dark:bg-slate-800 border outline-none"
                >
                  <option value="main">Main Branch (HQ)</option>
                  {branches.map(b => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
              </div>
            )}

            <div className="flex justify-end gap-3 pt-3 border-t">
              <button 
                type="button" 
                onClick={() => setEditingUser(null)} 
                className="px-4 py-2 border border-slate-300 dark:border-slate-600 rounded text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button 
                type="submit" 
                disabled={isUpdating} 
                className="px-4 py-2 bg-sky-600 text-white rounded text-sm font-medium hover:bg-sky-700 disabled:opacity-50 flex items-center"
              >
                {isUpdating ? 'Saving...' : (
                  <>
                    <Check className="w-4 h-4 mr-1.5" />
                    Save Permissions
                  </>
                )}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="bg-white dark:bg-slate-900 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 overflow-hidden">
        <table className="min-w-full divide-y divide-slate-200 dark:divide-slate-700">
          <thead className="bg-slate-50 dark:bg-slate-800/50">
            <tr>
              <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">Name</th>
              <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">Email</th>
              <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">Role & Permissions</th>
              <th className="px-6 py-3 text-left text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">Branch</th>
              <th className="px-6 py-3 text-right text-xs font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider">Actions</th>
            </tr>
          </thead>
          <tbody className="bg-white dark:bg-slate-900 divide-y divide-slate-200 dark:divide-slate-700">
            {users.map(u => (
              <tr key={u.uid} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-slate-900 dark:text-slate-50">
                  {u.name} {u.uid === user?.uid && <span className="text-xs text-sky-600 font-semibold">(You)</span>}
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-500 dark:text-slate-400">{u.email}</td>
                <td className="px-6 py-4 whitespace-nowrap text-sm">
                  <span className={`inline-flex items-center px-2.5 py-1 rounded text-xs font-semibold ${
                    u.role === 'super_admin' ? 'bg-purple-100 text-purple-800' : 
                    u.role === 'branch_admin' ? 'bg-blue-100 text-blue-800' :
                    u.role === 'online_team' ? 'bg-purple-100 text-purple-800' :
                    u.role === 'new_limited_access' ? 'bg-indigo-100 text-indigo-800' :
                    u.role === 'billing_only' ? 'bg-amber-100 text-amber-800' :
                    u.role === 'sales_stock_only' ? 'bg-emerald-100 text-emerald-800' :
                    'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100'
                  }`}>
                    {getRoleLabel(u.role)}
                  </span>
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-sm text-slate-500 dark:text-slate-400">
                  {u.role === 'super_admin' ? 'All Branches' : (u.branchId === 'main' ? 'Main Branch (HQ)' : branches.find(b => b.id === u.branchId)?.name || 'Main Branch (HQ)')}
                </td>
                <td className="px-6 py-4 whitespace-nowrap text-right text-sm flex items-center justify-end gap-3">
                  {(user?.role === 'super_admin' || user?.role === 'branch_admin') && (
                    <button 
                      onClick={() => handleStartEdit(u)} 
                      className="text-sky-600 hover:text-sky-800 font-medium inline-flex items-center text-xs bg-sky-50 px-2 py-1 rounded border border-sky-200 hover:bg-sky-100 transition"
                      title="Edit Permissions"
                    >
                      <Edit className="w-3.5 h-3.5 mr-1" />
                      Edit Access
                    </button>
                  )}
                  {u.uid !== user?.uid && user?.role === 'super_admin' && enableDeletion && (
                    <button onClick={() => handleDeleteRequest(u.uid, u.role, u.name)} className="text-red-500 hover:text-red-700 cursor-pointer" title="Delete User">
                      <Trash2 className="w-4 h-4 inline" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Confirm Generate Branch Logins Modal */}
      {showGenerateConfirm && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 p-6 rounded-xl shadow-xl border border-slate-200 dark:border-slate-700 max-w-md w-full space-y-4">
            <h3 className="text-lg font-bold text-slate-800 dark:text-slate-100">Generate Branch Admin Accounts</h3>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              This will generate branch administrator logins with unique random passwords for branches that do not yet have an account.
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setShowGenerateConfirm(false)}
                className="px-4 py-2 border border-slate-300 dark:border-slate-600 rounded text-sm font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleGenerateDefaults}
                className="px-4 py-2 bg-amber-600 text-white rounded text-sm font-medium hover:bg-amber-700 cursor-pointer"
              >
                Generate Now
              </button>
            </div>
          </div>
        </div>
      )}

      {/* One-time Generated Passwords Display Modal */}
      {generatedCreds.length > 0 && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 p-6 rounded-xl shadow-xl border border-slate-200 dark:border-slate-700 max-w-lg w-full space-y-4">
            <div className="flex justify-between items-center border-b pb-3">
              <h3 className="text-lg font-bold text-slate-800 dark:text-slate-100">Branch Login Credentials</h3>
              <button onClick={() => setGeneratedCreds([])} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-xs text-amber-600 dark:text-amber-400 font-medium">
              Copy and share these randomly generated passwords securely. They will not be shown again.
            </p>
            <div className="space-y-2 max-h-64 overflow-y-auto">
              {generatedCreds.map((c) => (
                <div key={c.email} className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-2 text-xs">
                  <div>
                    <div className="font-semibold text-slate-800 dark:text-slate-100">{c.branchName}</div>
                    <div className="font-mono text-slate-600 dark:text-slate-300">{c.email}</div>
                    <div className="font-mono font-bold text-emerald-600 dark:text-emerald-400">{c.password}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(`${c.email} / ${c.password}`);
                      toast.success('Copied credentials!');
                    }}
                    className="p-2 rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 hover:bg-slate-100 cursor-pointer"
                    title="Copy"
                  >
                    <Copy className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => setGeneratedCreds([])}
                className="px-4 py-2 bg-sky-600 text-white rounded text-sm font-medium hover:bg-sky-700 cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Delete User Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 p-6 rounded-xl shadow-xl border border-slate-200 dark:border-slate-700 max-w-md w-full space-y-4">
            <h3 className="text-lg font-bold text-slate-800 dark:text-slate-100">Remove User Profile</h3>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Are you sure you want to remove <strong>{deleteTarget.name || 'this user'}</strong> from the system?
            </p>
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 border border-slate-300 dark:border-slate-600 rounded text-sm font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmDeleteUser}
                className="px-4 py-2 bg-red-600 text-white rounded text-sm font-medium hover:bg-red-700 cursor-pointer"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
