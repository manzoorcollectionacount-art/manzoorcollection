/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router';
import { Toaster } from 'react-hot-toast';
import { AuthProvider, useAuth } from './context/AuthContext';
import { BranchProvider, useBranch } from './context/BranchContext';
import { SettingsProvider } from './context/SettingsContext';
import { Layout } from './components/Layout';
import { UnderDevelopment } from './components/UnderDevelopment';

import { MCLogo } from './components/MCLogo';
import { motion } from 'motion/react';

import { ThemeProvider } from './context/ThemeContext';

const Login = lazy(() => import('./pages/Login').then((m) => ({ default: m.Login })));
const Dashboard = lazy(() => import('./pages/Dashboard').then((m) => ({ default: m.Dashboard })));
const Branches = lazy(() => import('./pages/Branches').then((m) => ({ default: m.Branches })));
const Inventory = lazy(() => import('./pages/Inventory').then((m) => ({ default: m.Inventory })));
const Settings = lazy(() => import('./pages/Settings').then((m) => ({ default: m.Settings })));
const Sales = lazy(() => import('./pages/Sales').then((m) => ({ default: m.Sales })));
const Purchases = lazy(() => import('./pages/Purchases').then((m) => ({ default: m.Purchases })));
const Customers = lazy(() => import('./pages/Customers').then((m) => ({ default: m.Customers })));
const Vendors = lazy(() => import('./pages/Vendors').then((m) => ({ default: m.Vendors })));
const Employees = lazy(() => import('./pages/Employees').then((m) => ({ default: m.Employees })));
const Attendance = lazy(() => import('./pages/Attendance').then((m) => ({ default: m.Attendance })));
const Payroll = lazy(() => import('./pages/Payroll').then((m) => ({ default: m.Payroll })));
const Ledger = lazy(() => import('./pages/Ledger').then((m) => ({ default: m.Ledger })));
const Reports = lazy(() => import('./pages/Reports').then((m) => ({ default: m.Reports })));
const ProfitLossReport = lazy(() => import('./pages/ProfitLossReport').then((m) => ({ default: m.ProfitLossReport })));
const ChartOfAccounts = lazy(() => import('./pages/ChartOfAccounts').then((m) => ({ default: m.ChartOfAccounts })));
const Expenses = lazy(() => import('./pages/Expenses').then((m) => ({ default: m.Expenses })));
const Users = lazy(() => import('./pages/Users').then((m) => ({ default: m.Users })));
const StockTransfer = lazy(() => import('./pages/StockTransfer').then((m) => ({ default: m.StockTransfer })));
const OnlineSalesEmployees = lazy(() => import('./pages/OnlineSalesEmployees').then((m) => ({ default: m.OnlineSalesEmployees })));
const OnlineSalesReport = lazy(() => import('./pages/OnlineSalesReport').then((m) => ({ default: m.OnlineSalesReport })));
const Salesmen = lazy(() => import('./pages/Salesmen').then((m) => ({ default: m.Salesmen })));
const SalesmanReport = lazy(() => import('./pages/SalesmanReport').then((m) => ({ default: m.SalesmanReport })));
const CustomerDataReport = lazy(() => import('./pages/CustomerDataReport').then((m) => ({ default: m.CustomerDataReport })));
const ActivityLogs = lazy(() => import('./pages/ActivityLogs').then((m) => ({ default: m.ActivityLogs })));
const EmployeePurchases = lazy(() => import('./pages/EmployeePurchases').then((m) => ({ default: m.EmployeePurchases })));
const OwnerAccount = lazy(() => import('./pages/OwnerAccount').then((m) => ({ default: m.OwnerAccount })));

const IS_UNDER_MAINTENANCE = false;

function ScreenLoader() {
  return (
    <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-[#F4F6F9] dark:bg-[#090D16] relative overflow-hidden">
      <div
        className="absolute inset-0 pointer-events-none opacity-40 dark:opacity-20"
        style={{
          backgroundImage: 'radial-gradient(#94A3B8 1px, transparent 1px)',
          backgroundSize: '28px 28px',
        }}
      />
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
        className="flex flex-col items-center z-10"
      >
        <div className="mb-5">
          <MCLogo className="w-14 h-14 shadow-lg" />
        </div>
        <h1 className="font-display font-bold text-xl tracking-tight text-slate-900 dark:text-slate-100">
          Manzoor <span className="font-medium text-blue-600 dark:text-blue-400">Collection</span>
        </h1>
        <div className="mt-5 flex items-center gap-2.5 text-xs font-medium text-slate-500 dark:text-slate-400">
          <span className="w-4 h-4 rounded-full border-2 border-blue-600 border-t-transparent animate-spin" />
          <span>Loading workspace...</span>
        </div>
      </motion.div>
    </div>
  );
}

function RouteLoader() {
  return (
    <div className="min-h-[60vh] flex items-center justify-center">
      <div className="flex items-center gap-2.5 text-xs font-medium text-slate-500 dark:text-slate-400">
        <span className="w-4 h-4 rounded-full border-2 border-blue-600 border-t-transparent animate-spin" />
        <span>Loading module...</span>
      </div>
    </div>
  );
}

function ProtectedRoute({ children, allowedRoles }: { children: React.ReactNode, allowedRoles?: string[] }) {
  const { user, loading: authLoading } = useAuth();
  const { loading: branchLoading } = useBranch();
  
  if (authLoading) return <ScreenLoader />;
  if (!user) return <Navigate to="/login" replace />;
  if (branchLoading) return <ScreenLoader />;
  if (allowedRoles && !allowedRoles.includes(user.role)) {
    if (window.location.pathname === '/sales' || window.location.pathname === '/login') {
      return (
        <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-[#F4F6F9] dark:bg-[#090D16] p-4">
          <div className="bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 p-8 rounded-xl shadow-sm text-center max-w-md w-full">
            <h2 className="text-lg font-display font-semibold text-rose-600 dark:text-rose-400 mb-2">Access Denied</h2>
            <p className="text-sm text-slate-600 dark:text-slate-400 mb-5">
              Your account role (<span className="font-mono font-medium">{user.role}</span>) does not have permission to access this section. Please contact your administrator.
            </p>
            <a href="/" className="inline-flex items-center px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 transition-colors">
              Go to Home / Sales
            </a>
          </div>
        </div>
      );
    }
    return <Navigate to="/sales" replace />;
  }
  return children;
}

export default function App() {
  if (IS_UNDER_MAINTENANCE) {
    return <UnderDevelopment />;
  }

  return (
    <ThemeProvider defaultTheme="light" storageKey="app-theme">
      <AuthProvider>
        <BranchProvider>
          <SettingsProvider>
            <BrowserRouter>
              <Toaster position="top-right" />
              <Suspense fallback={<ScreenLoader />}>
                <Routes>
                  <Route path="/login" element={<Login />} />
                  
                  <Route path="/" element={<ProtectedRoute><Layout /></ProtectedRoute>}>
                    {/* Dashboard */}
                    <Route index element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'staff', 'limited_access', 'sales_stock_only', 'billing_only', 'new_limited_access', 'cashier']}><Suspense fallback={<RouteLoader />}><Dashboard /></Suspense></ProtectedRoute>} />
                    
                    {/* Core Retail / Billing / Inventory / Stock Transfer */}
                    <Route path="inventory" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'staff', 'limited_access', 'sales_stock_only', 'billing_only', 'new_limited_access', 'cashier']}><Suspense fallback={<RouteLoader />}><Inventory /></Suspense></ProtectedRoute>} />
                    <Route path="stock-transfer" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'staff', 'sales_stock_only', 'billing_only', 'new_limited_access', 'cashier']}><Suspense fallback={<RouteLoader />}><StockTransfer /></Suspense></ProtectedRoute>} />
                    <Route path="sales" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'staff', 'billing_only', 'limited_access', 'sales_stock_only', 'new_limited_access', 'cashier', 'online_sale_login', 'online_team']}><Suspense fallback={<RouteLoader />}><Sales /></Suspense></ProtectedRoute>} />
                    <Route path="customers" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'staff', 'billing_only', 'sales_stock_only', 'limited_access', 'new_limited_access', 'online_sale_login', 'online_team']}><Suspense fallback={<RouteLoader />}><Customers /></Suspense></ProtectedRoute>} />
                    
                    {/* Operations & Procurement */}
                    <Route path="purchases" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'staff', 'limited_access', 'new_limited_access', 'cashier']}><Suspense fallback={<RouteLoader />}><Purchases /></Suspense></ProtectedRoute>} />
                    <Route path="vendors" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'staff', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><Vendors /></Suspense></ProtectedRoute>} />
                    
                    {/* Higher level management */}
                    <Route path="chart-of-accounts" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><ChartOfAccounts /></Suspense></ProtectedRoute>} />
                    <Route path="expenses" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access', 'cashier']}><Suspense fallback={<RouteLoader />}><Expenses /></Suspense></ProtectedRoute>} />
                    <Route path="owner-account" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access', 'cashier', 'staff']}><Suspense fallback={<RouteLoader />}><OwnerAccount /></Suspense></ProtectedRoute>} />
                    <Route path="employees" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access', 'cashier']}><Suspense fallback={<RouteLoader />}><Employees /></Suspense></ProtectedRoute>} />
                    <Route path="attendance" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access', 'cashier', 'staff']}><Suspense fallback={<RouteLoader />}><Attendance /></Suspense></ProtectedRoute>} />
                    <Route path="employee-purchases" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'staff', 'billing_only', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><EmployeePurchases /></Suspense></ProtectedRoute>} />
                    <Route path="payroll" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><Payroll /></Suspense></ProtectedRoute>} />
                    <Route path="ledger" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><Ledger /></Suspense></ProtectedRoute>} />
                    <Route path="reports" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><Reports /></Suspense></ProtectedRoute>} />
                    <Route path="profit-loss" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><ProfitLossReport /></Suspense></ProtectedRoute>} />
                    
                    <Route path="online-sales-employees" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access', 'online_sale_login', 'online_team']}><Suspense fallback={<RouteLoader />}><OnlineSalesEmployees /></Suspense></ProtectedRoute>} />
                    <Route path="online-sales-report" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access', 'online_sale_login', 'online_team']}><Suspense fallback={<RouteLoader />}><OnlineSalesReport /></Suspense></ProtectedRoute>} />
                    <Route path="salesmen" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><Salesmen /></Suspense></ProtectedRoute>} />
                    <Route path="salesman-report" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><SalesmanReport /></Suspense></ProtectedRoute>} />
                    <Route path="customer-report" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin', 'staff', 'limited_access', 'new_limited_access']}><Suspense fallback={<RouteLoader />}><CustomerDataReport /></Suspense></ProtectedRoute>} />
                    
                    {/* Users/Logins Management */}
                    <Route path="users" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin']}><Suspense fallback={<RouteLoader />}><Users /></Suspense></ProtectedRoute>} />
                    <Route path="activity-logs" element={<ProtectedRoute allowedRoles={['super_admin', 'branch_admin']}><Suspense fallback={<RouteLoader />}><ActivityLogs /></Suspense></ProtectedRoute>} />

                    {/* Super Admin Only */}
                    <Route path="branches" element={<ProtectedRoute allowedRoles={['super_admin']}><Suspense fallback={<RouteLoader />}><Branches /></Suspense></ProtectedRoute>} />
                    <Route path="settings" element={<ProtectedRoute allowedRoles={['super_admin']}><Suspense fallback={<RouteLoader />}><Settings /></Suspense></ProtectedRoute>} />
                  </Route>
                </Routes>
              </Suspense>
            </BrowserRouter>
          </SettingsProvider>
        </BranchProvider>
      </AuthProvider>
    </ThemeProvider>
  );
}
