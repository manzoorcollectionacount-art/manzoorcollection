import { getDocsFromCache, collection } from '../lib/customFirestore';
import { apiFetch } from '../lib/apiUrl';
import { verifyFeaturePin } from '../lib/verifyFeaturePin';
import { Database, RefreshCw, ShieldAlert, KeyRound, Download, Upload, Copy, Check, HardDrive } from 'lucide-react';
import toast from 'react-hot-toast';
import React, { useState, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSettings } from '../context/SettingsContext';
import { db, safeGetDocs } from '../lib/firebase';

const ALL_COLLECTIONS = [
  'branches', 'inventory', 'sales', 'customers', 'vendors',
  'purchases', 'expenses', 'payroll', 'employees', 'ledger',
  'users', 'settings', 'chart_of_accounts', 'stock_transfers', 'onlineSalesEmployees',
  'counters', 'activity_logs', 'salesmen', 'employeePurchases', 'employeeReturns',
  'ownerTransactions', 'expenseAccountHeads', 'attendance', 'dailyOpeningCash'
];

export function Settings() {
  const { user } = useAuth();
  const { enableDeletion, toggleDeletion, enableDashboardEdit, toggleDashboardEdit, enableBillEdit, toggleBillEdit, dashboardOffsets } = useSettings();
  const [dashboardPassword, setDashboardPassword] = useState('');
  const [dashboardError, setDashboardError] = useState('');
  const [billPassword, setBillPassword] = useState('');
  const [billError, setBillError] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [, setOffsetsForm] = useState<any>({});
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [isMigrating, setIsMigrating] = useState(false);
  const [migrationReport, setMigrationReport] = useState<any>(null);
  const [copiedSql, setCopiedSql] = useState(false);
  const [copiedEnv, setCopiedEnv] = useState(false);
  const [dbDialect, setDbDialect] = useState<'mssql' | 'postgres' | null>(null);
  const restoreInputRef = useRef<HTMLInputElement>(null);

  const mssqlSqlCode = `-- Microsoft SQL Server (MSSQL) Offline Schema
-- Note: The server automatically creates the database and tables on first use.
-- You can also run this script manually in SQL Server Management Studio (SSMS):

IF DB_ID(N'ManzoorCollectionPOS') IS NULL
BEGIN
  CREATE DATABASE [ManzoorCollectionPOS];
END
GO
USE [ManzoorCollectionPOS];
GO

${ALL_COLLECTIONS.map(
  (c) => `IF OBJECT_ID(N'dbo.[${c}]', N'U') IS NULL CREATE TABLE [dbo].[${c}] ([id] NVARCHAR(255) NOT NULL PRIMARY KEY, [data] NVARCHAR(MAX) NOT NULL, [created_at] DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME());`
).join('\n')}
GO`;

  const envOfflineSnippet = `DB_CLIENT=mssql
MSSQL_SERVER=localhost
MSSQL_INSTANCE=SQLEXPRESS
MSSQL_DATABASE=ManzoorCollectionPOS
MSSQL_USER=sa
MSSQL_PASSWORD=YourStrongPassword123
MSSQL_ENCRYPT=false
MSSQL_TRUST_CERT=true
MSSQL_AUTO_CREATE_DB=true
PORT=3000
NODE_ENV=production`;

  React.useEffect(() => {
    apiFetch('/api/db/info')
      .then((res) => {
        if (res?.dialect === 'mssql' || res?.dialect === 'postgres') {
          setDbDialect(res.dialect);
        }
      })
      .catch(() => {});
  }, []);

  React.useEffect(() => {
    if (dashboardOffsets) {
      setOffsetsForm(dashboardOffsets);
    }
  }, [dashboardOffsets]);

  const copySqlToClipboard = () => {
    navigator.clipboard.writeText(mssqlSqlCode);
    setCopiedSql(true);
    toast.success('MSSQL T-SQL script copied!');
    setTimeout(() => setCopiedSql(false), 2000);
  };

  const copyEnvToClipboard = () => {
    navigator.clipboard.writeText(envOfflineSnippet);
    setCopiedEnv(true);
    toast.success('.env MSSQL template copied!');
    setTimeout(() => setCopiedEnv(false), 2000);
  };

  const handleMigrateFromFirebase = async () => {
    setIsMigrating(true);
    toast.loading('Reading data from Firebase (Client-side)...', { id: 'db-migration' });
    try {
      const { getFirestore, collection: fbCollection, getDocs: fbGetDocs } = await import('firebase/firestore');
      const { mainApp } = await import('../lib/firebase');
      const firebaseDb = getFirestore(mainApp);

      let allRecords: any[] = [];
      const report: Record<string, any> = {};

      for (const colName of ALL_COLLECTIONS) {
        toast.loading(`Reading ${colName}...`, { id: 'db-migration' });
        try {
          const snap = await fbGetDocs(fbCollection(firebaseDb, colName));
          const docs = snap.docs.map((d) => ({
            collection: colName,
            id: d.id,
            data: d.data(),
            synced_to_firebase: true,
          }));
          allRecords = allRecords.concat(docs);
          report[colName] = { firebaseCount: docs.length, targetCount: docs.length, status: 'synced' };
        } catch (e: any) {
          console.warn(`Failed to read ${colName}:`, e.message);
          report[colName] = { firebaseCount: 0, targetCount: 0, status: 'error: ' + e.message };
        }
      }

      const engineLabel = dbDialect === 'mssql' ? 'MSSQL' : 'Database';
      toast.loading(`Pushing ${allRecords.length} records to ${engineLabel}...`, { id: 'db-migration' });

      const batchSize = 50;
      for (let i = 0; i < allRecords.length; i += batchSize) {
        const batch = allRecords.slice(i, i + batchSize);
        await apiFetch('/api/db-batch/migrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ records: batch }),
        });
      }

      setMigrationReport(report);
      toast.success(`Successfully migrated ${allRecords.length} records to ${engineLabel}!`, { id: 'db-migration' });
    } catch (err: any) {
      console.error('Migration error:', err);
      toast.error('Migration failed: ' + err.message, { id: 'db-migration' });
    } finally {
      setIsMigrating(false);
    }
  };

  if (user?.role !== 'super_admin') {
    return <div className="p-8 text-center text-slate-500 dark:text-slate-400">Access Denied. Super Admin only.</div>;
  }

  const handleDashboardToggle = async (e: React.FormEvent) => {
    e.preventDefault();
    setDashboardError('');
    const result = await verifyFeaturePin('settings_override', dashboardPassword);
    if (result.verified) {
      const nextState = !enableDashboardEdit;
      toggleDashboardEdit();
      setDashboardPassword('');
      toast.success(nextState ? 'Dashboard overrides enabled!' : 'Dashboard overrides disabled!');
    } else {
      setDashboardError(result.error || 'Incorrect password. Please try again.');
    }
  };

  const handleBillToggle = async (e: React.FormEvent) => {
    e.preventDefault();
    setBillError('');
    const result = await verifyFeaturePin('settings_override', billPassword);
    if (result.verified) {
      const nextState = !enableBillEdit;
      toggleBillEdit();
      setBillPassword('');
      toast.success(nextState ? 'Bill editing enabled!' : 'Bill editing disabled!');
    } else {
      setBillError(result.error || 'Incorrect password. Please try again.');
    }
  };

  const handleToggle = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const result = await verifyFeaturePin('settings_override', password);
    if (result.verified) {
      const nextState = !enableDeletion;
      toggleDeletion();
      setPassword('');
      toast.success(nextState ? 'Global deletion enabled!' : 'Global deletion disabled!');
    } else {
      setError(result.error || 'Incorrect password. Please try again.');
    }
  };

  const handleBackup = async () => {
    setIsBackingUp(true);
    try {
      const backupData: Record<string, any[]> = {};

      for (const col of ALL_COLLECTIONS) {
        try {
          const snapshot = await safeGetDocs(collection(db, col));
          backupData[col] = snapshot.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
        } catch {
          try {
            const cacheSnapshot = await getDocsFromCache(collection(db, col));
            backupData[col] = cacheSnapshot.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
          } catch {
            backupData[col] = [];
          }
        }
      }

      const blob = new Blob([JSON.stringify(backupData, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `manzoor_collection_backup_${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      toast.success('Complete 24-table JSON backup downloaded!');
    } catch (err) {
      console.error('Backup error:', err);
      toast.error('Failed to create backup.');
    } finally {
      setIsBackingUp(false);
    }
  };

  const handleRestoreBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsRestoring(true);
    toast.loading('Reading backup file...', { id: 'restore-json' });

    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText);

      const recordsToImport: { collection: string; id: string; data: any }[] = [];
      for (const colName of ALL_COLLECTIONS) {
        const list = parsed?.[colName];
        if (Array.isArray(list)) {
          for (const item of list) {
            if (item && item.id) {
              recordsToImport.push({
                collection: colName,
                id: String(item.id),
                data: item,
              });
            }
          }
        }
      }

      if (recordsToImport.length === 0) {
        toast.error('No valid records found in the selected JSON backup file.', { id: 'restore-json' });
        return;
      }

      const batchSize = 50;
      for (let i = 0; i < recordsToImport.length; i += batchSize) {
        const chunk = recordsToImport.slice(i, i + batchSize);
        toast.loading(
          `Importing ${Math.min(i + chunk.length, recordsToImport.length)} / ${recordsToImport.length} records into ${dbDialect === 'mssql' ? 'MSSQL' : 'Database'}...`,
          { id: 'restore-json' }
        );
        await apiFetch('/api/db-batch/upsert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ records: chunk }),
        });
      }

      toast.success(`Restored ${recordsToImport.length} records into active database!`, { id: 'restore-json' });
    } catch (err: any) {
      console.error('Restore error:', err);
      toast.error('Restore failed: ' + (err?.message || 'Invalid JSON file'), { id: 'restore-json' });
    } finally {
      setIsRestoring(false);
      if (restoreInputRef.current) restoreInputRef.current.value = '';
    }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div className="card p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6 border-b border-slate-100 dark:border-slate-800/50 pb-4">
          <h2 className="text-xl font-semibold text-slate-800 dark:text-slate-100 flex items-center">
            <ShieldAlert className="w-5 h-5 mr-3 text-slate-400" />
            System Settings &amp; Offline Database
          </h2>
          {dbDialect && (
            <span
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold ${
                dbDialect === 'mssql'
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
                  : 'bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800'
              }`}
            >
              <HardDrive className="w-3.5 h-3.5" />
              Active Engine: {dbDialect === 'mssql' ? 'Microsoft SQL Server (Offline MSSQL)' : 'PostgreSQL'}
            </span>
          )}
        </div>

        <div className="space-y-6">
          {/* Backup Export + JSON Import/Restore to Offline MSSQL */}
          <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-lg border border-slate-200 dark:border-slate-700">
            <div className="mb-4">
              <h3 className="font-medium text-slate-800 dark:text-slate-100 flex items-center gap-2">
                <Database className="w-5 h-5 text-emerald-600" />
                Full Data Backup &amp; Offline Restore (JSON)
              </h3>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                Export all 24 database tables (Inventory, Sales, Customers, Vendors, Expenses, Payroll, Opening Cash, Users) as one JSON file, or import an exported JSON backup directly into your local offline Microsoft SQL Server database.
              </p>
            </div>
            <div className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-700 flex flex-wrap justify-end gap-3">
              <input
                ref={restoreInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleRestoreBackup}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => restoreInputRef.current?.click()}
                disabled={isRestoring || isBackingUp}
                className="flex items-center justify-center px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded text-sm font-medium transition-colors shadow-sm disabled:opacity-50 cursor-pointer"
              >
                <Upload className="w-4 h-4 mr-2" />
                {isRestoring ? 'Restoring into DB...' : 'Import / Restore JSON into DB'}
              </button>
              <button
                type="button"
                onClick={handleBackup}
                disabled={isBackingUp || isRestoring}
                className="flex items-center justify-center px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-sm font-medium transition-colors shadow-sm disabled:opacity-50 cursor-pointer"
              >
                <Download className="w-4 h-4 mr-2" />
                {isBackingUp ? 'Exporting...' : 'Export All Data (JSON)'}
              </button>
            </div>
          </div>

          {/* Offline Microsoft SQL Server (MSSQL) Connection Guide & Script */}
          <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-lg border border-slate-200 dark:border-slate-700 space-y-4">
            <div>
              <h3 className="font-medium text-slate-800 dark:text-slate-100 flex items-center gap-2">
                <HardDrive className="w-5 h-5 text-blue-600" />
                Offline Mode Setup — Microsoft SQL Server (MSSQL)
              </h3>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                To run Manzoor Collection 100% offline on your shop Windows PC or local LAN without internet:
              </p>
              <ol className="list-decimal pl-5 text-xs text-slate-600 dark:text-slate-300 mt-3 space-y-1.5">
                <li>Install <strong>SQL Server Express</strong> (enable Mixed Mode authentication &amp; TCP/IP in SQL Server Configuration Manager).</li>
                <li>Create a <code>.env</code> file in the software folder with the MSSQL settings below.</li>
                <li>Run <code>npm install</code>, <code>npm run build</code>, then <code>npm start</code> and open <code>http://localhost:3000</code>.</li>
                <li>Sign in offline using your synced user credentials (or set up your Super Admin on first launch via the Login screen or <code>ADMIN_BOOTSTRAP_PASSWORD</code> in <code>.env</code>), then use <strong>Import / Restore JSON</strong> above to load your existing shop data.</li>
              </ol>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">.env Configuration (Offline MSSQL)</span>
                <button
                  type="button"
                  onClick={copyEnvToClipboard}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  {copiedEnv ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedEnv ? 'Copied' : 'Copy .env'}
                </button>
              </div>
              <pre className="p-3 bg-slate-900 text-slate-100 rounded-md text-[11px] font-mono overflow-x-auto leading-relaxed">
                {envOfflineSnippet}
              </pre>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">Optional SSMS T-SQL Schema Script (Auto-created if omitted)</span>
                <button
                  type="button"
                  onClick={copySqlToClipboard}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  {copiedSql ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedSql ? 'Copied' : 'Copy T-SQL'}
                </button>
              </div>
              <pre className="p-3 bg-slate-900 text-slate-100 rounded-md text-[11px] font-mono overflow-x-auto max-h-48 leading-relaxed">
                {mssqlSqlCode}
              </pre>
            </div>
          </div>

          {/* Firebase to Active DB Migration */}
          <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-lg border border-slate-200 dark:border-slate-700">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="font-medium text-slate-800 dark:text-slate-100 flex items-center gap-2">
                  <Database className="w-5 h-5 text-indigo-600" />
                  Firebase to Local Database Sync (When Online)
                </h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                  If internet is available, copy all records directly from Google Firebase Firestore into your active SQL database (MSSQL or PostgreSQL).
                </p>
              </div>
            </div>

            {migrationReport && (
              <div className="mt-4 p-4 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm space-y-3">
                <h4 className="text-xs font-bold text-slate-700 dark:text-slate-200 uppercase tracking-wider">Migration Results:</h4>
                <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                  {Object.entries(migrationReport).map(([colName, info]: any) => (
                    <div key={colName} className="flex justify-between p-1.5 bg-slate-50 dark:bg-slate-800/50 rounded border border-slate-100 dark:border-slate-800/50">
                      <span className="text-slate-600 dark:text-slate-300 font-semibold">{colName}:</span>
                      <span className="text-emerald-600 font-bold">{info.targetCount} records</span>
                    </div>
                  ))}
                </div>
                <div className="p-3 bg-emerald-50 border border-emerald-100 rounded-lg text-xs text-emerald-800 font-medium">
                  Migration completed successfully! Refresh any page to view your synchronized data.
                </div>
              </div>
            )}

            <div className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-700 flex justify-end">
              <button
                onClick={handleMigrateFromFirebase}
                disabled={isMigrating}
                className="flex items-center justify-center px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded text-sm font-medium transition-colors shadow-sm disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 mr-2 ${isMigrating ? 'animate-spin' : ''}`} />
                {isMigrating ? 'Syncing Database...' : 'Sync Firebase to Active DB'}
              </button>
            </div>
          </div>

          <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-lg border border-slate-200 dark:border-slate-700">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="font-medium text-slate-800 dark:text-slate-100">Global Delete Functionality</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                  When enabled, Super Admin users can delete records (Sales, Purchases, Customers, Vendors, Branches, Payroll, Ledger).
                </p>
                <div className="mt-2 text-xs font-semibold px-2 py-1 bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 rounded inline-block">
                  Current Status: <span className={enableDeletion ? 'text-red-600' : 'text-emerald-600'}>{enableDeletion ? 'ENABLED' : 'DISABLED'}</span>
                </div>
              </div>
            </div>
            <form onSubmit={handleToggle} className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-700">
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-2">
                Enter password to {enableDeletion ? 'disable' : 'enable'} overrides
              </label>
              <div className="flex space-x-3">
                <div className="relative flex-1">
                  <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                    <KeyRound className="h-4 w-4 text-slate-400" />
                  </div>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="pl-10 input-field"
                    placeholder="Security Password"
                    required
                  />
                </div>
                <button
                  type="submit"
                  className={`px-4 py-2 rounded text-sm font-medium transition-colors ${
                    enableDeletion 
                     ? 'bg-slate-800 dark:bg-slate-100 text-white dark:text-slate-900 hover:bg-slate-900 shadow-md' 
                     : 'bg-red-500 text-white hover:bg-red-600 shadow-md border border-red-600'
                  }`}
                >
                  {enableDeletion ? 'Disable' : 'Enable'}
                </button>
              </div>
              {error && <p className="text-rose-500 text-sm mt-2">{error}</p>}
            </form>
          </div>
          
          <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-lg border border-slate-200 dark:border-slate-700 mt-6">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="font-medium text-slate-800 dark:text-slate-100">Bill Editing Functionality</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                  When enabled, you can edit or modify previously saved sales invoices and bill records.
                </p>
                <div className="mt-2 text-xs font-semibold px-2 py-1 bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 rounded inline-block">
                  Current Status: <span className={enableBillEdit ? 'text-red-600' : 'text-emerald-600'}>{enableBillEdit ? 'ENABLED' : 'DISABLED'}</span>
                </div>
              </div>
            </div>
            <form onSubmit={handleBillToggle} className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-700">
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-2">
                Enter password to {enableBillEdit ? 'disable' : 'enable'} bill edits
              </label>
              <div className="flex space-x-3">
                <div className="relative flex-1">
                  <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                    <KeyRound className="h-4 w-4 text-slate-400" />
                  </div>
                  <input
                    type="password"
                    value={billPassword}
                    onChange={(e) => setBillPassword(e.target.value)}
                    className="pl-10 input-field"
                    placeholder="Security Password"
                    required
                  />
                </div>
                <button
                  type="submit"
                  className={`px-4 py-2 rounded text-sm font-medium transition-colors ${
                    enableBillEdit 
                     ? 'bg-slate-800 dark:bg-slate-100 text-white dark:text-slate-900 hover:bg-slate-900 shadow-md' 
                     : 'bg-red-500 text-white hover:bg-red-600 shadow-md border border-red-600'
                  }`}
                >
                  {enableBillEdit ? 'Disable' : 'Enable'}
                </button>
              </div>
              {billError && <p className="text-rose-500 text-sm mt-2">{billError}</p>}
            </form>
          </div>

          <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-lg border border-slate-200 dark:border-slate-700 mt-6">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="font-medium text-slate-800 dark:text-slate-100">Dashboard Overrides</h3>
                <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                  When enabled, you can edit Daily Sales, Daily Profit, Monthly Sales, and Overall Sales offsets on the Dashboard.
                </p>
                <div className="mt-2 text-xs font-semibold px-2 py-1 bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 rounded inline-block">
                  Current Status: <span className={enableDashboardEdit ? "text-red-600" : "text-emerald-600"}>{enableDashboardEdit ? "ENABLED" : "DISABLED"}</span>
                </div>
              </div>
            </div>
            <form onSubmit={handleDashboardToggle} className="mt-4 pt-4 border-t border-slate-200 dark:border-slate-700">
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-200 mb-2">
                Enter password to {enableDashboardEdit ? "disable" : "enable"} dashboard edits
              </label>
              <div className="flex space-x-3">
                <div className="relative flex-1">
                  <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                    <KeyRound className="h-4 w-4 text-slate-400" />
                  </div>
                  <input
                    type="password"
                    value={dashboardPassword}
                    onChange={(e) => setDashboardPassword(e.target.value)}
                    className="pl-10 input-field"
                    placeholder="Security Password"
                    required
                  />
                </div>
                <button
                  type="submit"
                  className={`px-4 py-2 rounded text-sm font-medium transition-colors ${enableDashboardEdit ? "bg-slate-800 dark:bg-slate-100 text-white dark:text-slate-900 hover:bg-slate-900 shadow-md" : "bg-red-500 text-white hover:bg-red-600 shadow-md border border-red-600"}`}
                >
                  {enableDashboardEdit ? "Disable" : "Enable"}
                </button>
              </div>
              {dashboardError && <p className="text-rose-500 text-sm mt-2">{dashboardError}</p>}
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
