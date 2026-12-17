import React, { useState, useEffect, useRef } from 'react';
import { useBranch } from '../context/BranchContext';
import { useAuth } from '../context/AuthContext';
import { useSettings } from '../context/SettingsContext';
import { collection, query, where, Timestamp, doc, setDoc, addDoc, updateDoc, deleteDoc } from '../lib/customFirestore';
import { db, safeGetDocs, safeCollectionSnapshot } from '../lib/firebase';
import {
  BookText, Plus, Filter, Printer, Trash2, Edit, RefreshCw,
  Landmark, Store, CheckCircle2, AlertTriangle, X, ArrowLeft, ArrowRight,
  Receipt, Building2, Smartphone, Banknote, Users, ShieldCheck
} from 'lucide-react';
import { printInvoice } from '../lib/print';
import { useLocation } from 'react-router';
import { format, startOfDay, endOfDay, isValid } from 'date-fns';
import { subscribeMidnightOrResume } from '../lib/utils';
import toast from 'react-hot-toast';
import { recordActivityLog } from '../lib/activityLogger';

const safeFormat = (date: any, formatStr: string) => {
  if (!date) return '';
  const d = new Date(date);
  if (!isValid(d)) return '';
  try {
    return format(d, formatStr);
  } catch (e) {
    return '';
  }
};

const numberToWords = (num: number): string => {
  if (!num || isNaN(num)) return 'Zero Rupees Only';
  const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

  function inWords(n: number): string {
    if (n < 20) return a[n];
    if (n < 100) return b[Math.floor(n / 10)] + (n % 10 !== 0 ? ' ' + a[n % 10] : '');
    if (n < 1000) return a[Math.floor(n / 100)] + ' Hundred' + (n % 100 !== 0 ? ' ' + inWords(n % 100) : '');
    if (n < 100000) return inWords(Math.floor(n / 1000)) + ' Thousand' + (n % 1000 !== 0 ? ' ' + inWords(n % 1000) : '');
    if (n < 10000000) return inWords(Math.floor(n / 100000)) + ' Lakh' + (n % 100000 !== 0 ? ' ' + inWords(n % 100000) : '');
    return inWords(Math.floor(n / 10000000)) + ' Crore' + (n % 10000000 !== 0 ? ' ' + inWords(n % 10000000) : '');
  }

  return inWords(Math.floor(Math.abs(num))).trim() + ' Rupees Only';
};

const OWNER_ACCOUNT_HEADS = ['Owner Account', 'Meezan Bank', 'UBL Bank', 'JazzCash', 'EasyPaisa'] as const;

import { LedgerEntry } from '../types';

export function Ledger() {
  const { user } = useAuth();
  const { activeBranchId, branches } = useBranch();
  const { enableDeletion } = useSettings();
  const location = useLocation();
  const [entries, setEntries] = useState<LedgerEntry[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [voucherStep, setVoucherStep] = useState<'form' | 'review'>('form');
  const [editEntryId, setEditEntryId] = useState<string | null>(null);
  const [editingEntry, setEditingEntry] = useState<LedgerEntry | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [filterType, setFilterType] = useState<'ALL' | 'IN' | 'OUT'>('ALL');
  const [saleTypeFilter, setSaleTypeFilter] = useState<'ALL' | 'Online' | 'In-Store'>('ALL');
  const [sourceFilter, setSourceFilter] = useState<'ALL' | 'galla' | 'owner_account'>('ALL');
  const [searchQuery, setSearchQuery] = useState((location.state as any)?.searchCustomer || '');
  const [customers, setCustomers] = useState<{id: string, name: string}[]>([]);
  const [vendors, setVendors] = useState<{id: string, name: string}[]>([]);

  // Print Voucher & Delete Modal state
  const [printVoucherEntry, setPrintVoucherEntry] = useState<LedgerEntry | null>(null);
  const [voucherPrintFormat, setVoucherPrintFormat] = useState<'thermal' | 'a4'>('thermal');
  const [deleteConfirmEntry, setDeleteConfirmEntry] = useState<LedgerEntry | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // View modes
  const [viewMode, setViewMode] = useState<'general' | 'customer' | 'vendor' | 'stock_transfer'>((location.state as any)?.viewMode || 'general');
  const [selectedCustomerIdFilter, setSelectedCustomerIdFilter] = useState((location.state as any)?.customerId || '');
  const [selectedVendorIdFilter, setSelectedVendorIdFilter] = useState((location.state as any)?.vendorId || '');
  const [selectedStockTransferBranchId, setSelectedStockTransferBranchId] = useState<string>(activeBranchId || 'ALL');

  useEffect(() => {
    if (activeBranchId && selectedStockTransferBranchId === 'ALL') {
      setSelectedStockTransferBranchId(activeBranchId);
    }
  }, [activeBranchId]);
  
  // Date filters
  const [startDate, setStartDate] = useState(format(startOfDay(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)), 'yyyy-MM-dd'));
  const [endDate, setEndDate] = useState(format(endOfDay(new Date()), 'yyyy-MM-dd'));

  // Form state (Voucher-based)
  const [targetBranchId, setTargetBranchId] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [selectedVendorId, setSelectedVendorId] = useState('');
  const [description, setDescription] = useState('');
  const [referenceInput, setReferenceInput] = useState('');
  const [voucherNo, setVoucherNo] = useState('');
  const [voucherManuallyEdited, setVoucherManuallyEdited] = useState(false);
  const [accountType, setAccountType] = useState<'customer' | 'vendor' | 'general' | 'owner'>('customer');
  const [ownerName, setOwnerName] = useState('');
  const [paymentSource, setPaymentSource] = useState<'galla' | 'owner_account' | 'vendor_direct'>('galla');
  const [ownerAccountHead, setOwnerAccountHead] = useState<string>('Owner Account');
  const [customOwnerAccountHead, setCustomOwnerAccountHead] = useState<string>('');
  const [paidByVendorId, setPaidByVendorId] = useState('');
  const [type, setType] = useState<'IN' | 'OUT'>('OUT');
  const [amount, setAmount] = useState<number | ''>('');
  const [transactionDate, setTransactionDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const ledgerTodayRef = React.useRef(format(new Date(), 'yyyy-MM-dd'));

  useEffect(() => {
    return subscribeMidnightOrResume(() => {
      const curToday = format(new Date(), 'yyyy-MM-dd');
      if (curToday !== ledgerTodayRef.current) {
        const prevToday = ledgerTodayRef.current;
        ledgerTodayRef.current = curToday;
        setEndDate((prev) => (prev === prevToday ? curToday : prev));
        setTransactionDate((prev) => (prev === prevToday ? curToday : prev));
      }
    });
  }, []);

  useEffect(() => {
    if (!activeBranchId && viewMode !== 'stock_transfer') return;

    let q: any = collection(db, 'ledger');
    let custQ: any = collection(db, 'customers');
    let vendQ: any = collection(db, 'vendors');
    
    if (viewMode === 'stock_transfer') {
      if (selectedStockTransferBranchId && selectedStockTransferBranchId !== 'ALL') {
        q = query(q, where('branchId', '==', selectedStockTransferBranchId));
      } else {
        q = query(q, where('category', '==', 'Stock Transfer'));
      }
    } else if (activeBranchId) {
      q = query(q, where('branchId', '==', activeBranchId));
    }

    const tenantId = user?.tenantId || user?.uid;

    const unsubscribe = safeCollectionSnapshot(q, (snap) => {
      const rawData = snap.docs.map(d => { 
        const dt = d.data() as any; 
        let t = dt.type; 
        let dDate = dt.date; 
        if (!dDate) dDate = dt.createdAt?.toMillis ? dt.createdAt.toMillis() : (dt.createdAt?.seconds ? dt.createdAt.seconds * 1000 : 0); 
        return { id: d.id, ...dt, type: t, date: dDate } as LedgerEntry; 
      });

      // Deduplicate entries by unique document ID
      const seenDocIds = new Set<string>();
      const dedupedData: LedgerEntry[] = [];

      for (const item of rawData) {
        if (!seenDocIds.has(item.id)) {
          seenDocIds.add(item.id);
          dedupedData.push(item);
        }
      }

      // Sort by date ascending (oldest first) to calculate running balance properly downward
      dedupedData.sort((a, b) => {
        if (a.date !== b.date) return a.date - b.date;
        const aTime = a.createdAt?.toMillis ? a.createdAt.toMillis() : (a.createdAt?.seconds ? a.createdAt.seconds * 1000 : 0);
        const bTime = b.createdAt?.toMillis ? b.createdAt.toMillis() : (b.createdAt?.seconds ? b.createdAt.seconds * 1000 : 0);
        return aTime - bTime;
      });

      setEntries(dedupedData);
    });

    const unsubCust = safeCollectionSnapshot(custQ, (snap) => {
      let list = snap.docs.map(d => ({ id: d.id, ...d.data() as any }));
      if (tenantId) {
        list = list.filter(c => !c.tenantId || c.tenantId === tenantId);
      }
      if (activeBranchId) {
        list = list.filter(c => !c.branchId || c.branchId === activeBranchId || (activeBranchId === 'main' && !c.branchId));
      }
      setCustomers(list.map(d => ({ id: d.id, name: d.name })));
    });

    const unsubVend = safeCollectionSnapshot(vendQ, (snap) => {
      let list = snap.docs.map(d => ({ id: d.id, ...d.data() as any }));
      if (tenantId) {
        list = list.filter(v => !v.tenantId || v.tenantId === tenantId);
      }
      if (activeBranchId) {
        list = list.filter(v => !v.branchId || v.branchId === activeBranchId || (activeBranchId === 'main' && !v.branchId) || v.isCourier || v.isGlobal);
      }
      setVendors(list.map(d => ({ id: d.id, name: d.name })));
    });
    
    return () => { unsubscribe(); unsubCust(); unsubVend(); };
  }, [activeBranchId, user, viewMode, selectedStockTransferBranchId]);

  // Helper to extract timestamp from any ledger entry format
  const getEntryTime = (e: any): number => {
    if (typeof e.date === 'number' && !isNaN(e.date) && e.date > 0) return e.date;
    if (typeof e.date === 'string') {
      const num = Number(e.date);
      if (!isNaN(num) && num > 1000000000) return num;
      const p = new Date(e.date).getTime();
      if (!isNaN(p) && p > 0) return p;
    }
    if (e.createdAt?.toMillis && typeof e.createdAt.toMillis === 'function') return e.createdAt.toMillis();
    if (e.createdAt?.toDate && typeof e.createdAt.toDate === 'function') return e.createdAt.toDate().getTime();
    if (typeof e.createdAt?.seconds === 'number') return e.createdAt.seconds * 1000;
    if (typeof e.createdAt === 'number' && e.createdAt > 0) return e.createdAt;
    if (typeof e.createdAt === 'string') {
      const p = new Date(e.createdAt).getTime();
      if (!isNaN(p) && p > 0) return p;
    }
    return 0;
  };

  // Find the exact earliest (first) entry date for a vendor or customer
  const getPartyFirstEntryDate = (partyId: string, partyType: 'vendor' | 'customer'): string | null => {
    if (!partyId) return null;
    const pEntries = entries.filter(e => partyType === 'vendor' ? e.vendorId === partyId : e.customerId === partyId);
    if (pEntries.length === 0) return null;
    const timestamps = pEntries.map(e => getEntryTime(e)).filter(t => t > 0);
    if (timestamps.length === 0) return null;
    const minTime = Math.min(...timestamps);
    return format(new Date(minTime), 'yyyy-MM-dd');
  };

  const lastAutoFilteredVendorRef = useRef<string | null>(null);
  const lastAutoFilteredCustomerRef = useRef<string | null>(null);

  // Auto-filter date from vendor's first entry when vendor is selected or entries load
  useEffect(() => {
    if (viewMode === 'vendor' && selectedVendorIdFilter) {
      if (lastAutoFilteredVendorRef.current !== selectedVendorIdFilter) {
        const firstDate = getPartyFirstEntryDate(selectedVendorIdFilter, 'vendor');
        if (firstDate) {
          setStartDate(firstDate);
          setEndDate(format(new Date(), 'yyyy-MM-dd'));
          lastAutoFilteredVendorRef.current = selectedVendorIdFilter;
        } else if (entries.length > 0) {
          lastAutoFilteredVendorRef.current = selectedVendorIdFilter;
        }
      }
    } else if (!selectedVendorIdFilter) {
      lastAutoFilteredVendorRef.current = null;
    }
  }, [viewMode, selectedVendorIdFilter, entries]);

  // Auto-filter date from customer's first entry when customer is selected
  useEffect(() => {
    if (viewMode === 'customer' && selectedCustomerIdFilter) {
      if (lastAutoFilteredCustomerRef.current !== selectedCustomerIdFilter) {
        const firstDate = getPartyFirstEntryDate(selectedCustomerIdFilter, 'customer');
        if (firstDate) {
          setStartDate(firstDate);
          setEndDate(format(new Date(), 'yyyy-MM-dd'));
          lastAutoFilteredCustomerRef.current = selectedCustomerIdFilter;
        } else if (entries.length > 0) {
          lastAutoFilteredCustomerRef.current = selectedCustomerIdFilter;
        }
      }
    } else if (!selectedCustomerIdFilter) {
      lastAutoFilteredCustomerRef.current = null;
    }
  }, [viewMode, selectedCustomerIdFilter, entries]);

  useEffect(() => {
    const st = location.state as any;
    if (st) {
      if (st.viewMode) setViewMode(st.viewMode);
      if (st.customerId) {
        setSelectedCustomerIdFilter(st.customerId);
        lastAutoFilteredCustomerRef.current = null;
      }
      if (st.vendorId) {
        setSelectedVendorIdFilter(st.vendorId);
        lastAutoFilteredVendorRef.current = null;
      }
      if (st.searchCustomer) setSearchQuery(st.searchCustomer);
    }
  }, [location.state]);

  const generateNextVoucherNo = (txDir: 'IN' | 'OUT', dateStr: string) => {
    const prefix = txDir === 'IN' ? 'RV' : 'PV';
    const [yy, mm, dd] = (dateStr || format(new Date(), 'yyyy-MM-dd')).split('-');
    const datePart = `${(yy || '26').slice(-2)}${mm || '01'}${dd || '01'}`;
    const vPrefix = `${prefix}-${datePart}-`;
    let maxSeq = 0;
    entries.forEach((entry) => {
      const v = String(entry.voucherNo || '').trim().toUpperCase();
      if (v.startsWith(vPrefix)) {
        const seqPart = parseInt(v.slice(vPrefix.length), 10);
        if (!isNaN(seqPart) && seqPart > maxSeq) maxSeq = seqPart;
      }
    });
    return `${vPrefix}${String(maxSeq + 1).padStart(3, '0')}`;
  };

  useEffect(() => {
    if (showAdd && !editEntryId && !voucherManuallyEdited) {
      setVoucherNo(generateNextVoucherNo(type, transactionDate));
    }
  }, [showAdd, editEntryId, type, transactionDate, voucherManuallyEdited, entries.length]);

  const resolveEntrySource = (entry: LedgerEntry): {
    source: 'galla' | 'owner_account' | 'vendor_direct' | 'system';
    label: string;
    head?: string;
  } => {
    if (entry.paymentSource === 'owner_account') {
      const head = entry.ownerAccountHead || entry.accountName || 'Owner Account';
      return { source: 'owner_account', label: `Owner Account (${head})`, head };
    }
    if (entry.paymentSource === 'vendor_direct' || entry.paidByVendorId) {
      const vName = entry.paidByVendorId ? vendors.find(v => v.id === entry.paidByVendorId)?.name : '';
      return { source: 'vendor_direct', label: vName ? `Direct: ${vName}` : 'Direct Vendor' };
    }
    if (entry.paymentSource === 'galla') {
      return { source: 'galla', label: 'Shop Galla' };
    }
    // Infer for legacy OwnerAccount mirrored entries
    const accName = String(entry.accountName || entry.ownerAccountHead || '').trim();
    const lowerAcc = accName.toLowerCase();
    if (
      entry.ownerTxId &&
      (lowerAcc.includes('meezan') || lowerAcc.includes('ubl') || lowerAcc.includes('jazzcash') || lowerAcc.includes('easypaisa') || lowerAcc.includes('owner') || entry.category === 'Online Received')
    ) {
      return { source: 'owner_account', label: `Owner Account (${accName || 'Bank'})`, head: accName };
    }
    if (entry.ownerTxId && (entry.category === 'Owner Withdrawal' || entry.category === 'Owner Capital' || entry.category === 'Cash Handover')) {
      return { source: 'galla', label: 'Shop Galla' };
    }
    return { source: 'system', label: '' };
  };

  const getPartyBalance = (partyMode: 'customer' | 'vendor', partyId: string, excludeId?: string | null) => {
    if (!partyId) return 0;
    return entries.reduce((acc, item) => {
      if (excludeId && item.id === excludeId) return acc;
      const match = partyMode === 'customer' ? item.customerId === partyId : item.vendorId === partyId;
      if (!match) return acc;
      return item.type === 'IN' ? acc + (Number(item.amount) || 0) : acc - (Number(item.amount) || 0);
    }, 0);
  };

  const resetVoucherForm = (defaultPartyMode?: 'customer' | 'vendor' | 'general' | 'owner') => {
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    setEditEntryId(null);
    setEditingEntry(null);
    setVoucherStep('form');
    setVoucherManuallyEdited(false);
    setDescription('');
    setReferenceInput('');
    setAmount('');
    setTransactionDate(todayStr);
    const nextType: 'IN' | 'OUT' = defaultPartyMode === 'customer' ? 'IN' : 'OUT';
    setType(nextType);
    const resolvedAccountType = defaultPartyMode || (viewMode === 'customer' ? 'customer' : viewMode === 'vendor' ? 'vendor' : 'vendor');
    setAccountType(resolvedAccountType);
    setSelectedCustomerId(resolvedAccountType === 'customer' && selectedCustomerIdFilter ? selectedCustomerIdFilter : '');
    setSelectedVendorId(resolvedAccountType === 'vendor' && selectedVendorIdFilter ? selectedVendorIdFilter : '');
    setOwnerName('');
    setPaymentSource('galla');
    setOwnerAccountHead('Owner Account');
    setCustomOwnerAccountHead('');
    setPaidByVendorId('');
    setTargetBranchId(activeBranchId || '');
    setVoucherNo(generateNextVoucherNo(nextType, todayStr));
  };

  const openNewVoucherModal = () => {
    const defaultMode: 'customer' | 'vendor' | 'general' =
      viewMode === 'customer' ? 'customer' : viewMode === 'vendor' ? 'vendor' : 'general';
    resetVoucherForm(defaultMode);
    setShowAdd(true);
  };

  const duplicateVoucherEntry = React.useMemo(() => {
    const v = voucherNo.trim().toUpperCase();
    if (!v) return null;
    return entries.find(e => e.id !== editEntryId && String(e.voucherNo || '').trim().toUpperCase() === v) || null;
  }, [voucherNo, entries, editEntryId]);

  const validateVoucherStep1 = (): boolean => {
    const branchToUse = activeBranchId || targetBranchId;
    if (!branchToUse) {
      toast.error('Please select a branch first');
      return false;
    }
    if (!voucherNo.trim()) {
      toast.error('Voucher number is required');
      return false;
    }
    if (accountType === 'customer' && !selectedCustomerId) {
      toast.error('Please select a Customer account');
      return false;
    }
    if (accountType === 'vendor' && !selectedVendorId) {
      toast.error('Please select a Vendor account');
      return false;
    }
    if (accountType === 'owner' && !ownerName.trim()) {
      toast.error('Please enter Owner / Partner name');
      return false;
    }
    if (accountType !== 'owner' && paymentSource === 'owner_account' && ownerAccountHead === 'custom' && !customOwnerAccountHead.trim()) {
      toast.error('Please enter the custom Owner Account / Bank name');
      return false;
    }
    if (accountType !== 'owner' && paymentSource === 'vendor_direct' && !paidByVendorId) {
      toast.error('Please select the Direct Vendor / Courier account');
      return false;
    }
    if (!description.trim()) {
      toast.error('Please enter narration / description');
      return false;
    }
    if (!amount || Number(amount) <= 0) {
      toast.error('Please enter a valid amount greater than 0');
      return false;
    }
    return true;
  };

  const handleProceedToReview = (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateVoucherStep1()) return;
    setVoucherStep('review');
  };

  const handleSaveVoucher = async (shouldPrintAfter = false) => {
    if (isSubmitting) return;
    if (!validateVoucherStep1()) return;

    const branchToUse = activeBranchId || targetBranchId;
    if (!branchToUse) return;

    setIsSubmitting(true);
    try {
      const tenantId = user?.tenantId || user?.uid;
      const numAmount = Number(amount);
      const [py, pm, pd] = transactionDate.split('-');
      const now = new Date();
      const txTimestamp = new Date(
        Number(py),
        Number(pm) - 1,
        Number(pd),
        now.getHours(),
        now.getMinutes(),
        now.getSeconds()
      ).getTime();

      let category = 'Other';
      if (type === 'IN') {
        if (accountType === 'customer') category = 'Customer Payment';
        else if (accountType === 'vendor') category = 'Vendor Receipt';
        else if (accountType === 'owner') category = 'Owner Capital';
        else category = 'Receipt';
      } else {
        if (accountType === 'vendor') category = 'Vendor Payment';
        else if (accountType === 'customer') category = 'Customer Refund';
        else if (accountType === 'owner') category = 'Owner Withdrawal';
        else category = 'Expense';
      }

      const custId = accountType === 'customer' ? selectedCustomerId : null;
      const vendId = accountType === 'vendor' ? selectedVendorId : null;
      const partyName = custId
        ? (customers.find(c => c.id === custId)?.name || 'Customer')
        : vendId
          ? (vendors.find(v => v.id === vendId)?.name || 'Vendor')
          : (accountType === 'owner' ? (ownerName.trim() || 'Manzoor Ahmed (Owner)') : '');

      const finalVoucherNo = voucherNo.trim().toUpperCase();
      const effectiveSource: 'galla' | 'owner_account' | 'vendor_direct' =
        accountType === 'owner' ? 'galla' : paymentSource;

      const resolvedOwnerAccHead =
        effectiveSource === 'owner_account'
          ? (ownerAccountHead === 'custom' ? customOwnerAccountHead.trim() : ownerAccountHead)
          : (accountType === 'owner' ? 'Cash by Hand' : '');

      const needsOwnerTx = effectiveSource === 'owner_account' || accountType === 'owner';
      const needsVendorMirror = effectiveSource === 'vendor_direct' && !!paidByVendorId;

      const ledgerId = editEntryId || doc(collection(db, 'ledger')).id;
      let nextOwnerTxId: string | null = editingEntry?.ownerTxId || null;
      let nextLinkedLedgerId: string | null = editingEntry?.linkedLedgerId || null;

      // 1. Sync OwnerTransaction if Owner Account source OR Owner Capital/Withdrawal
      if (needsOwnerTx) {
        const ownerTxId = nextOwnerTxId || doc(collection(db, 'ownerTransactions')).id;
        nextOwnerTxId = ownerTxId;

        const isBankWalletHead = ['Meezan Bank', 'UBL Bank', 'JazzCash', 'EasyPaisa'].some(b =>
          resolvedOwnerAccHead.toLowerCase().includes(b.toLowerCase().split(' ')[0])
        );

        let ownerTxCategory: any = 'Cash Handover';
        let ownerTxType: 'IN' | 'OUT' = 'OUT';

        if (accountType === 'owner') {
          ownerTxCategory = type === 'OUT' ? 'Cash Handover' : 'Owner Capital';
          ownerTxType = type;
        } else if (type === 'OUT') {
          // Paid OUT from Owner Account to Vendor / Expense / Customer -> reduces Owner held balance
          ownerTxCategory = 'Ledger Payment';
          ownerTxType = 'IN';
        } else {
          // Received IN into Owner Account from Customer / Vendor / Receipt -> increases Owner held balance
          ownerTxCategory = isBankWalletHead ? 'Online Received' : 'Ledger Receipt';
          ownerTxType = isBankWalletHead ? 'IN' : 'OUT';
        }

        const ownerTxData: any = {
          branchId: branchToUse,
          date: txTimestamp,
          type: ownerTxType,
          amount: numAmount,
          ownerName: accountType === 'owner' ? (ownerName.trim() || 'Manzoor Ahmed (Owner)') : 'Manzoor Ahmed (Owner)',
          handledBy: user?.name || 'Staff',
          paymentMode: resolvedOwnerAccHead || 'Owner Account',
          accountHead: resolvedOwnerAccHead || 'Owner Account',
          paymentSource: effectiveSource,
          category: ownerTxCategory,
          senderName: partyName || undefined,
          trxId: referenceInput.trim() || undefined,
          description: partyName ? `${partyName} | ${description.trim()}` : description.trim(),
          voucherNo: finalVoucherNo,
          ledgerId,
          tenantId,
          updatedAt: Timestamp.now(),
        };

        if (editingEntry?.ownerTxId) {
          await updateDoc(doc(db, 'ownerTransactions', ownerTxId), ownerTxData);
        } else {
          await setDoc(doc(db, 'ownerTransactions', ownerTxId), {
            ...ownerTxData,
            createdAt: Timestamp.now(),
          });
        }
      } else if (editingEntry?.ownerTxId) {
        try {
          await deleteDoc(doc(db, 'ownerTransactions', editingEntry.ownerTxId));
        } catch (err) {
          console.warn('Could not delete old ownerTransactions link:', err);
        }
        nextOwnerTxId = null;
      }

      // 2. Sync Direct Vendor Mirror Ledger Entry if Direct Vendor source
      if (needsVendorMirror) {
        const pairedId = nextLinkedLedgerId || doc(collection(db, 'ledger')).id;
        nextLinkedLedgerId = pairedId;
        const mirrorVendorName = vendors.find(v => v.id === paidByVendorId)?.name || 'Vendor';

        const mirrorPayload: any = {
          branchId: branchToUse,
          vendorId: paidByVendorId,
          date: txTimestamp,
          description:
            type === 'OUT'
              ? `Direct Payment via ${mirrorVendorName}: ${description.trim()}`
              : `Direct Receipt via ${mirrorVendorName}: ${description.trim()}`,
          category: type === 'OUT' ? 'Vendor Receipt' : 'Vendor Payment',
          type: type === 'OUT' ? 'IN' : 'OUT',
          amount: numAmount,
          voucherNo: `${finalVoucherNo}-D`,
          paymentSource: 'vendor_direct',
          paidByVendorId,
          linkedLedgerId: ledgerId,
          reference:
            type === 'OUT'
              ? `Direct Payment by ${mirrorVendorName} (${finalVoucherNo})`
              : `Directly Received by ${mirrorVendorName} (${finalVoucherNo})`,
          tenantId,
        };

        if (editingEntry?.linkedLedgerId) {
          await updateDoc(doc(db, 'ledger', pairedId), mirrorPayload);
        } else {
          await setDoc(doc(db, 'ledger', pairedId), {
            ...mirrorPayload,
            createdAt: Timestamp.now(),
          });
        }
      } else if (editingEntry?.linkedLedgerId) {
        try {
          await deleteDoc(doc(db, 'ledger', editingEntry.linkedLedgerId));
        } catch (err) {
          console.warn('Could not delete old linked vendor ledger entry:', err);
        }
        nextLinkedLedgerId = null;
      }

      // 3. Save Primary Ledger Entry
      const referenceDisplay =
        accountType === 'owner'
          ? ownerName.trim()
          : (referenceInput.trim() || finalVoucherNo);

      const ledgerPayload: any = {
        branchId: branchToUse,
        customerId: custId || null,
        vendorId: vendId || null,
        date: txTimestamp,
        description: description.trim(),
        category,
        type,
        amount: numAmount,
        reference: referenceDisplay,
        voucherNo: finalVoucherNo,
        paymentSource: effectiveSource,
        ownerAccountHead: resolvedOwnerAccHead || null,
        accountName: resolvedOwnerAccHead || (effectiveSource === 'galla' ? 'Shop Galla' : null),
        ownerName: accountType === 'owner' ? ownerName.trim() : null,
        ownerTxId: nextOwnerTxId || null,
        paidByVendorId: needsVendorMirror ? paidByVendorId : null,
        linkedLedgerId: nextLinkedLedgerId || null,
        tenantId,
      };

      if (editEntryId) {
        await updateDoc(doc(db, 'ledger', ledgerId), ledgerPayload);
      } else {
        await setDoc(doc(db, 'ledger', ledgerId), {
          ...ledgerPayload,
          createdAt: Timestamp.now(),
        });
      }

      const savedRecord: LedgerEntry = {
        id: ledgerId,
        ...ledgerPayload,
        createdAt: editingEntry?.createdAt || Timestamp.now(),
      };

      recordActivityLog({
        action: editEntryId ? 'Edit Voucher' : 'Create Voucher',
        category: 'Ledger',
        details: `${finalVoucherNo} (${type === 'IN' ? 'Receipt IN' : 'Payment OUT'}) — PKR ${numAmount.toLocaleString()} | Source: ${
          effectiveSource === 'owner_account' ? `Owner Account (${resolvedOwnerAccHead})` : effectiveSource === 'vendor_direct' ? 'Direct Vendor' : 'Shop Galla'
        }${partyName ? ` | Party: ${partyName}` : ''}`,
        branchId: branchToUse,
        user,
      }).catch(() => {});

      toast.success(
        editEntryId
          ? `Voucher ${finalVoucherNo} updated successfully!`
          : `Voucher ${finalVoucherNo} posted (${effectiveSource === 'owner_account' ? `Owner Account: ${resolvedOwnerAccHead}` : effectiveSource === 'vendor_direct' ? 'Direct Vendor' : 'Shop Galla'})!`
      );

      setShowAdd(false);
      resetVoucherForm();
      if (shouldPrintAfter) {
        setPrintVoucherEntry(savedRecord);
        setVoucherPrintFormat('thermal');
      }
    } catch (error: any) {
      console.error(error);
      toast.error('Failed to save voucher: ' + (error?.message || 'Unknown error'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteEntry = (entry: LedgerEntry, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!enableDeletion) return;
    setDeleteConfirmEntry(entry);
  };

  const confirmDeleteEntry = async () => {
    if (!deleteConfirmEntry || isDeleting) return;
    setIsDeleting(true);
    const target = deleteConfirmEntry;
    try {
      await deleteDoc(doc(db, 'ledger', target.id));
      if (target.ownerTxId) {
        try {
          await deleteDoc(doc(db, 'ownerTransactions', target.ownerTxId));
        } catch (err) {
          console.warn('Could not delete linked ownerTransaction:', err);
        }
      }
      if (target.linkedLedgerId) {
        try {
          await deleteDoc(doc(db, 'ledger', target.linkedLedgerId));
        } catch (err) {
          console.warn('Could not delete linked vendor ledger entry:', err);
        }
      }
      recordActivityLog({
        action: 'Delete Voucher',
        category: 'Ledger',
        details: `Deleted ${target.voucherNo || 'Ledger Entry'} — PKR ${Number(target.amount || 0).toLocaleString()} (${target.description})`,
        branchId: target.branchId,
        user,
      }).catch(() => {});
      toast.success('Voucher deleted successfully!');
      setDeleteConfirmEntry(null);
    } catch (err: any) {
      toast.error('Failed to delete entry: ' + (err?.message || ''));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleEditClick = (e: LedgerEntry, ev: React.MouseEvent) => {
    ev.stopPropagation();
    setEditEntryId(e.id);
    setEditingEntry(e);
    setVoucherStep('form');
    setDescription(e.description);
    setAmount(e.amount);
    setType(e.type);
    setTransactionDate(format(new Date(e.date), 'yyyy-MM-dd'));
    setVoucherNo(e.voucherNo || e.reference || `VCH-${e.id.slice(0, 6).toUpperCase()}`);
    setVoucherManuallyEdited(true);

    if (e.customerId) {
      setAccountType('customer');
      setSelectedCustomerId(e.customerId);
      setSelectedVendorId('');
      setReferenceInput(e.reference || '');
    } else if (e.vendorId) {
      setAccountType('vendor');
      setSelectedVendorId(e.vendorId);
      setSelectedCustomerId('');
      setReferenceInput(e.reference || '');
    } else if (e.category?.includes('Owner')) {
      setAccountType('owner');
      setOwnerName(e.ownerName || e.reference || '');
      setSelectedCustomerId('');
      setSelectedVendorId('');
      setReferenceInput('');
    } else {
      setAccountType('general');
      setSelectedCustomerId('');
      setSelectedVendorId('');
      setReferenceInput(e.reference || '');
    }

    const srcInfo = resolveEntrySource(e);
    if (srcInfo.source === 'owner_account') {
      setPaymentSource('owner_account');
      const head = e.ownerAccountHead || e.accountName || 'Owner Account';
      if ((OWNER_ACCOUNT_HEADS as readonly string[]).includes(head)) {
        setOwnerAccountHead(head);
        setCustomOwnerAccountHead('');
      } else {
        setOwnerAccountHead('custom');
        setCustomOwnerAccountHead(head);
      }
      setPaidByVendorId('');
    } else if (srcInfo.source === 'vendor_direct' && e.paidByVendorId) {
      setPaymentSource('vendor_direct');
      setPaidByVendorId(e.paidByVendorId);
    } else {
      setPaymentSource('galla');
      setPaidByVendorId('');
    }

    setTargetBranchId(e.branchId);
    setShowAdd(true);
  };

  const [syncing, setSyncing] = useState(false);

  const handleSyncSalesToLedger = async () => {
    if (!activeBranchId) return;
    setSyncing(true);
    try {
      let salesQ = query(collection(db, 'sales'), where('branchId', '==', activeBranchId));
      const salesSnap = await safeGetDocs(salesQ);
      
      let ledgerQ = query(collection(db, 'ledger'), where('branchId', '==', activeBranchId));
      const ledgerSnap = await safeGetDocs(ledgerQ);
      
      const existingLedgerDocs = ledgerSnap.docs.map(d => ({ id: d.id, ...d.data() as any }));
      let syncedCount = 0;

      for (const sDoc of salesSnap.docs) {
        const sale = { id: sDoc.id, ...sDoc.data() as any };
        const shortId = String(sale.invoiceNo || sale.id.substring(0,6)).toUpperCase();
        const invoiceNoRef = shortId;
        const advanceAmt = Number(sale.advanceAmount !== undefined && sale.advanceAmount !== null ? sale.advanceAmount : (sale.saleType === 'Online' ? sale.received : 0)) || 0;
        const finalReceived = sale.saleType === 'Online' 
          ? advanceAmt 
          : (sale.paymentMethod === 'Split' ? (Number(sale.splitCashAmount) || 0) + (Number(sale.splitOnlineAmount) || 0) : (sale.received !== undefined ? Number(sale.received) : Number(sale.total || 0)));

        const saleTimestamp = sale.date || (sale.createdAt?.toMillis ? sale.createdAt.toMillis() : Date.now());

        if (sale.saleType === 'Online' && advanceAmt > 0) {
          const hasAdvanceEntry = existingLedgerDocs.some(l => 
            (l.saleId && l.saleId === sale.id && (l.category === 'Advance Payment' || l.category === 'Sale Payment')) ||
            (l.reference && l.reference.includes(shortId) && (l.category === 'Advance Payment' || l.category === 'Sale Payment'))
          );

          if (!hasAdvanceEntry) {
            const vendorId = sale.advanceDirectVendorPaymentId || sale.directVendorPaymentId || null;
            const vendorObj = vendorId ? vendors.find(v => v.id === vendorId) : null;
            const partyRef = vendorObj ? vendorObj.name : (sale.advancePaymentAccount || sale.paymentAccount || sale.advancePaymentMethod || 'Online Advance');

            await addDoc(collection(db, 'ledger'), {
              branchId: sale.branchId || activeBranchId,
              customerId: sale.customerId || null,
              vendorId: vendorId || null,
              date: saleTimestamp,
              description: `Advance Payment: ${sale.customerName || 'Walk-in'}${sale.advanceDescription ? ` (${sale.advanceDescription})` : ''}`,
              category: 'Advance Payment',
              saleType: 'Online',
              type: 'IN',
              amount: advanceAmt,
              reference: `Inv #${invoiceNoRef} - Advance: ${partyRef}`,
              createdAt: Timestamp.now(),
              tenantId: user?.tenantId || user?.uid,
              saleId: sale.id
            });
            syncedCount++;
          }
        } else if (sale.saleType !== 'Online' && finalReceived > 0) {
          const hasPaymentEntry = existingLedgerDocs.some(l => 
            (l.saleId && l.saleId === sale.id && (l.category === 'Sale Payment' || l.category === 'Sale Return')) ||
            (l.reference && l.reference.includes(shortId) && (l.category === 'Sale Payment' || l.category === 'Sale Return'))
          );

          if (!hasPaymentEntry) {
            if (sale.paymentMethod === 'Split') {
              const cashAmt = Number(sale.splitCashAmount) || 0;
              const onlineAmt = Number(sale.splitOnlineAmount) || 0;
              if (cashAmt > 0) {
                await addDoc(collection(db, 'ledger'), {
                  branchId: sale.branchId || activeBranchId,
                  customerId: sale.customerId || null,
                  date: saleTimestamp,
                  description: `Sale Payment (Cash): ${sale.customerName || 'Walk-in'}`,
                  category: 'Sale Payment',
                  saleType: 'In-Store',
                  type: 'IN',
                  amount: cashAmt,
                  reference: `Inv #${invoiceNoRef} - Cash`,
                  createdAt: Timestamp.now(),
                  tenantId: user?.tenantId || user?.uid,
                  saleId: sale.id
                });
                syncedCount++;
              }
              if (onlineAmt > 0) {
                await addDoc(collection(db, 'ledger'), {
                  branchId: sale.branchId || activeBranchId,
                  customerId: sale.customerId || null,
                  date: saleTimestamp,
                  description: `Sale Payment (Online): ${sale.customerName || 'Walk-in'}`,
                  category: 'Sale Payment',
                  saleType: 'In-Store',
                  type: 'IN',
                  amount: onlineAmt,
                  reference: `Inv #${invoiceNoRef} - Online (${sale.paymentAccount || 'Bank'})`,
                  createdAt: Timestamp.now(),
                  tenantId: user?.tenantId || user?.uid,
                  saleId: sale.id
                });
                if (sale.directVendorPaymentId) {
                  await addDoc(collection(db, 'ledger'), {
                    branchId: sale.branchId || activeBranchId,
                    vendorId: sale.directVendorPaymentId,
                    date: saleTimestamp,
                    description: `Sale Payment (Online): ${sale.customerName || 'Walk-in'}`,
                    category: 'Sale Payment',
                    saleType: 'In-Store',
                    type: 'OUT',
                    amount: onlineAmt,
                    reference: `Inv #${invoiceNoRef} - Online (${sale.paymentAccount || 'Bank'})`,
                    createdAt: Timestamp.now(),
                    tenantId: user?.tenantId || user?.uid,
                    saleId: sale.id
                  });
                }
                syncedCount++;
              }
            } else {
              const vendorId = sale.directVendorPaymentId || null;
              const vendorObj = vendorId ? vendors.find(v => v.id === vendorId) : null;
              const partyRef = vendorObj ? vendorObj.name : (sale.paymentAccount || sale.paymentMethod || 'Cash');

              await addDoc(collection(db, 'ledger'), {
                branchId: sale.branchId || activeBranchId,
                customerId: sale.customerId || null,
                date: saleTimestamp,
                description: `Sale Payment: ${sale.customerName || 'Walk-in'}`,
                category: 'Sale Payment',
                saleType: sale.saleType || 'In-Store',
                type: 'IN',
                amount: finalReceived,
                reference: `Inv #${invoiceNoRef} - ${partyRef}`,
                createdAt: Timestamp.now(),
                tenantId: user?.tenantId || user?.uid,
                saleId: sale.id
              });
              if (vendorId) {
                await addDoc(collection(db, 'ledger'), {
                  branchId: sale.branchId || activeBranchId,
                  vendorId: vendorId,
                  date: saleTimestamp,
                  description: `Sale Payment: ${sale.customerName || 'Walk-in'}`,
                  category: 'Sale Payment',
                  saleType: sale.saleType || 'In-Store',
                  type: 'OUT',
                  amount: finalReceived,
                  reference: `Inv #${invoiceNoRef} - ${partyRef}`,
                  createdAt: Timestamp.now(),
                  tenantId: user?.tenantId || user?.uid,
                  saleId: sale.id
                });
              }
              syncedCount++;
            }
          }
        }

        // Check customer invoice
        if (sale.customerId) {
          const hasInvoiceEntry = existingLedgerDocs.some(l => 
            (l.saleId && l.saleId === sale.id && (l.category === 'Sale Invoice' || l.category === 'Sale Return Invoice')) ||
            (l.reference && l.reference.includes(shortId) && (l.category === 'Sale Invoice' || l.category === 'Sale Return Invoice'))
          );
          if (!hasInvoiceEntry && sale.total) {
            await addDoc(collection(db, 'ledger'), {
              branchId: sale.branchId || activeBranchId,
              customerId: sale.customerId,
              date: saleTimestamp,
              description: `Sale Invoice: ${sale.customerName || ''}`,
              category: 'Sale Invoice',
              saleType: sale.saleType || 'In-Store',
              type: 'OUT',
              amount: Math.abs(Number(sale.total)),
              reference: `Inv #${invoiceNoRef}`,
              createdAt: Timestamp.now(),
              tenantId: user?.tenantId || user?.uid,
              saleId: sale.id
            });
            syncedCount++;
          }
        }
      }

      if (syncedCount > 0) {
        alert(`Successfully synced ${syncedCount} missing invoice payment(s) to Ledger.`);
      } else {
        alert("All invoice payments are already present in the Ledger!");
      }
    } catch (e: any) {
      console.error(e);
      alert("Sync error: " + e.message);
    } finally {
      setSyncing(false);
    }
  };

  const setDateShortcut = (preset: 'today' | 'yesterday' | 'week' | 'month' | 'all') => {
    const today = new Date();
    const todayStr = format(today, 'yyyy-MM-dd');
    if (preset === 'today') {
      setStartDate(todayStr);
      setEndDate(todayStr);
    } else if (preset === 'yesterday') {
      const y = new Date();
      y.setDate(y.getDate() - 1);
      const yStr = format(y, 'yyyy-MM-dd');
      setStartDate(yStr);
      setEndDate(yStr);
    } else if (preset === 'week') {
      const w = new Date();
      w.setDate(w.getDate() - 7);
      setStartDate(format(w, 'yyyy-MM-dd'));
      setEndDate(todayStr);
    } else if (preset === 'month') {
      const m = new Date(today.getFullYear(), today.getMonth(), 1);
      setStartDate(format(m, 'yyyy-MM-dd'));
      setEndDate(todayStr);
    } else if (preset === 'all') {
      setStartDate('');
      setEndDate('');
    }
  };

  const filteredEntries = entries.filter(e => {
    // Date filter
    const d = new Date(e.date || (e.createdAt?.toMillis ? e.createdAt.toMillis() : (e.createdAt?.seconds ? e.createdAt.seconds * 1000 : 0)));
    if (startDate) {
      const [sy, sm, sd] = startDate.split('-');
      const start = new Date(Number(sy), Number(sm) - 1, Number(sd), 0, 0, 0, 0);
      if (d < start) return false;
    }
    if (endDate) {
      const [ey, em, ed] = endDate.split('-');
      const end = new Date(Number(ey), Number(em) - 1, Number(ed), 23, 59, 59, 999);
      if (d > end) return false;
    }

    if (saleTypeFilter !== 'ALL') {
      if (e.category === 'Sale Payment' || e.category === 'Advance Payment' || e.category === 'Sale Return') { const sType = e.saleType || 'In-Store'; if (sType !== saleTypeFilter) return false; }
    }

    // Strict category filtering for General Ledger view
    if (viewMode === 'general') {
      const cat = e.category || '';
      if (cat === 'Sale Invoice' || cat === 'Sale Return Invoice' || cat === 'Purchase Invoice' || cat === 'Purchase Return Invoice' || cat === 'Stock Transfer' || cat === 'Online Bank Transfer') {
        return false;
      }
    }
    if (viewMode === 'stock_transfer') {
      if (e.category !== 'Stock Transfer') {
        return false;
      }
      if (selectedStockTransferBranchId && selectedStockTransferBranchId !== 'ALL') {
        if (e.branchId !== selectedStockTransferBranchId) return false;
      }
    }

    // Mode filters
    if (viewMode === 'customer') {
      if (selectedCustomerIdFilter) {
        if (e.customerId !== selectedCustomerIdFilter) return false;
      } else {
        if (!e.customerId && !e.category?.includes('Customer')) return false;
      }
    }
    if (viewMode === 'vendor') {
      if (selectedVendorIdFilter) {
        if (e.vendorId !== selectedVendorIdFilter) return false;
      } else {
        if (!e.vendorId && !e.category?.includes('Vendor') && e.category !== 'Courier COD') return false;
      }
    }

    // Type filters
    const typeMatch = filterType === 'ALL' || e.type === filterType;

    // Source filter (Galla vs Owner Account)
    const srcInfo = resolveEntrySource(e);
    const sourceMatch =
      sourceFilter === 'ALL' ||
      (sourceFilter === 'galla' && srcInfo.source === 'galla') ||
      (sourceFilter === 'owner_account' && srcInfo.source === 'owner_account');
    
    // Search filter
    const searchMatch = (() => {
      if (!searchQuery) return true;
      const q = searchQuery.toLowerCase().trim();
      const inDesc = e.description.toLowerCase().includes(q);
      const inRef = e.reference?.toLowerCase().includes(q);
      const inVoucher = e.voucherNo?.toLowerCase().includes(q);
      const inSource = srcInfo.label.toLowerCase().includes(q);
      const inAmount = String(e.amount || '').includes(q) || String(Math.round(e.amount || 0)).includes(q) || (!isNaN(Number(q)) && Math.abs(e.amount - Number(q)) < 0.01);
      
      let inCustomer = false;
      if (e.customerId) {
        const c = customers.find(c => c.id === e.customerId);
        if (c && c.name.toLowerCase().includes(q)) inCustomer = true;
      }
      
      let inVendor = false;
      if (e.vendorId) {
        const v = vendors.find(v => v.id === e.vendorId);
        if (v && v.name.toLowerCase().includes(q)) inVendor = true;
      }

      return inDesc || (!!e.reference && inRef) || (!!e.voucherNo && inVoucher) || inSource || inCustomer || inVendor || inAmount;
    })();
    
    return typeMatch && sourceMatch && searchMatch;
  }).sort((a, b) => {
    const getVal = (v: any) => {
      if (v?.date && typeof v.date === 'number') return v.date;
      if (v?.date && typeof v.date === 'string') return new Date(v.date).getTime();
      if (v?.createdAt?.seconds) return v.createdAt.seconds * 1000;
      if (v?.createdAt && typeof v.createdAt === 'string') return new Date(v.createdAt).getTime();
      if (v?.createdAt && typeof v.createdAt === 'number') return v.createdAt;
      return 0;
    };
    const diff = getVal(a) - getVal(b);
    if (diff !== 0) return diff;
    const aTime = a.createdAt?.toMillis ? a.createdAt.toMillis() : (a.createdAt?.seconds ? a.createdAt.seconds * 1000 : 0);
    const bTime = b.createdAt?.toMillis ? b.createdAt.toMillis() : (b.createdAt?.seconds ? b.createdAt.seconds * 1000 : 0);
    return aTime - bTime;
  });
  const totalIn = filteredEntries.filter(e => e.type === 'IN').reduce((acc, curr) => acc + curr.amount, 0);
  const totalOut = filteredEntries.filter(e => e.type === 'OUT').reduce((acc, curr) => acc + curr.amount, 0);
  const balance = totalIn - totalOut;
  const netTotal = balance;

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center card p-4 print:hidden">
        <h2 className="text-xl font-semibold text-slate-800 dark:text-slate-100 flex items-center">
          Ledger
        </h2>
        
        <div className="flex items-center space-x-3">
          <button 
            disabled={syncing}
            onClick={handleSyncSalesToLedger} 
            title="Sync any missing Online Advance or Invoice payments into Ledger"
            className="flex items-center px-3 py-2 bg-sky-50 dark:bg-sky-950/40 border border-sky-300 dark:border-sky-700 text-sky-700 dark:text-sky-300 rounded-md hover:bg-sky-100 dark:hover:bg-sky-900/50 transition shadow-sm text-sm font-medium disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 mr-1.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Syncing...' : 'Sync Invoices'}
          </button>
          <button onClick={() => printInvoice('ledger-print-content', 'Ledger Report', 'a4')} className="flex items-center px-4 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-md hover:bg-slate-50 dark:hover:bg-slate-800/50 transition shadow-sm">
            <Printer className="w-5 h-5 mr-2" /> Print
          </button>
          <button onClick={openNewVoucherModal} className="flex items-center px-4 py-2 bg-[#1e293b] text-sky-400 rounded-md hover:bg-slate-800 transition shadow-sm font-semibold">
            <Receipt className="w-5 h-5 mr-2" /> New Voucher
          </button>
        </div>
      </div>

      <div id="ledger-print-content" className="space-y-6 print:space-y-0 print:bg-white print:w-full print:block print:m-0 print:p-0">
        {/* Print Header inside content */}
        <div className="hidden print:flex flex-col mb-4">
          <div className="flex justify-between items-start border-b-[3px] border-black pb-2 mb-4">
            <div>
              <h1 className="text-2xl font-bold uppercase tracking-wider text-black font-sans">
                {activeBranchId === 'main' ? 'MAIN BRANCH' : (branches.find(b => b.id === activeBranchId)?.name?.toUpperCase() || 'BRANCH')}
              </h1>
              {(branches.find(b => b.id === activeBranchId)?.phone || branches.find(b => b.id === activeBranchId)?.phone2) && (
                <p className="text-sm font-semibold text-black mb-0.5">
                  {branches.find(b => b.id === activeBranchId)?.phone && <span>Phone 1: {branches.find(b => b.id === activeBranchId)?.phone}</span>}
                  {branches.find(b => b.id === activeBranchId)?.phone && branches.find(b => b.id === activeBranchId)?.phone2 && <span> | </span>}
                  {branches.find(b => b.id === activeBranchId)?.phone2 && <span>Phone 2: {branches.find(b => b.id === activeBranchId)?.phone2}</span>}
                </p>
              )}
              {branches.find(b => b.id === activeBranchId)?.address && (
                <p className="text-sm font-semibold text-black mb-1">
                  {branches.find(b => b.id === activeBranchId)?.address}
                </p>
              )}
              {branches.find(b => b.id === activeBranchId)?.onlinePhone && (
                <p className="text-sm font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Online Support: {branches.find(b => b.id === activeBranchId)?.onlinePhone}
                </p>
              )}
              <p className="text-sm font-semibold text-black uppercase">
                Ledger Account Statement
              </p>
            </div>
            <div className="text-right">
              <p className="text-sm font-bold text-black">Printed On: {new Date().toLocaleDateString()}</p>
              <p className="text-sm text-black">{new Date().toLocaleTimeString()}</p>
            </div>
          </div>

          <div className="text-center mb-4">
            <h2 className="text-xl font-bold text-black uppercase tracking-widest border border-black border-2 px-6 py-1.5 inline-block print:bg-transparent">
              {viewMode === 'general' ? 'GENERAL LEDGER' : viewMode === 'customer' ? 'CUSTOMER LEDGER' : viewMode === 'vendor' ? 'VENDOR LEDGER' : 'STOCK TRANSFER LEDGER'}
            </h2>
          </div>

          <div className="flex justify-between items-end border-b-2 border-black p-3 mb-4">
            <div>
              <span className="text-sm font-bold text-black uppercase print:text-black">Account Title:</span>
              <span className="ml-3 text-lg font-bold text-black uppercase">
                {viewMode === 'customer' 
                  ? (customers.find(c => c.id === selectedCustomerIdFilter)?.name || 'ALL CUSTOMERS LEDGER') 
                  : viewMode === 'vendor' 
                    ? (vendors.find(v => v.id === selectedVendorIdFilter)?.name || 'ALL VENDORS LEDGER')
                    : viewMode === 'stock_transfer'
                      ? (selectedStockTransferBranchId === 'ALL' ? 'ALL BRANCHES - STOCK TRANSFER LEDGER' : `${branches.find(b => b.id === selectedStockTransferBranchId)?.name || 'BRANCH'} - STOCK TRANSFER LEDGER`)
                      : 'GENERAL LEDGER'}
              </span>
            </div>
            <div>
              <span className="text-sm font-bold text-black uppercase print:text-black">Period:</span>
              <span className="ml-2 text-sm text-black font-medium">{safeFormat(startDate, 'dd MMM yyyy')} to {safeFormat(endDate, 'dd MMM yyyy')}</span>
            </div>
          </div>
        </div>

      {showAdd && (
        <div className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 print:hidden">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden">
            {/* Voucher Modal Header */}
            <div className={`px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between ${
              type === 'IN'
                ? 'bg-emerald-50/80 dark:bg-emerald-950/30'
                : 'bg-rose-50/80 dark:bg-rose-950/30'
            }`}>
              <div className="flex items-center gap-3">
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center shadow-xs ${
                  type === 'IN' ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
                }`}>
                  <Receipt className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="font-bold text-base text-slate-900 dark:text-slate-100">
                      {editEntryId ? 'Edit Ledger Voucher' : (type === 'IN' ? 'Receipt Voucher (وصولی واؤچر)' : 'Payment Voucher (ادائیگی واؤچر)')}
                    </h3>
                    <span className="font-mono text-xs font-bold px-2 py-0.5 rounded bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 text-slate-800 dark:text-slate-100">
                      {voucherNo || 'VCH'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {voucherStep === 'form'
                      ? 'Step 1 of 2: Enter voucher details & select Galla or Owner Account'
                      : 'Step 2 of 2: Verify every detail carefully before posting to prevent wrong entries'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => { setShowAdd(false); resetVoucherForm(); }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-white/70 dark:hover:bg-slate-800 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {voucherStep === 'form' ? (
              <form onSubmit={handleProceedToReview} className="overflow-y-auto p-5 space-y-4 flex-1">
                {/* Voucher Type Switch */}
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setType('OUT')}
                    className={`p-3 rounded-xl border-2 text-left transition flex items-center justify-between ${
                      type === 'OUT'
                        ? 'border-rose-500 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 shadow-xs'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/40 text-slate-600 dark:text-slate-300 hover:border-slate-300'
                    }`}
                  >
                    <div>
                      <div className="text-xs font-bold uppercase tracking-wider">Payment Voucher (OUT)</div>
                      <div className="text-[11px] font-urdu mt-0.5 opacity-85">رقم ادائیگی (وینڈر / خرچہ)</div>
                    </div>
                    <div className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${type === 'OUT' ? 'border-rose-600 bg-rose-600' : 'border-slate-300'}`}>
                      {type === 'OUT' && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setType('IN')}
                    className={`p-3 rounded-xl border-2 text-left transition flex items-center justify-between ${
                      type === 'IN'
                        ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 shadow-xs'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/40 text-slate-600 dark:text-slate-300 hover:border-slate-300'
                    }`}
                  >
                    <div>
                      <div className="text-xs font-bold uppercase tracking-wider">Receipt Voucher (IN)</div>
                      <div className="text-[11px] font-urdu mt-0.5 opacity-85">رقم وصولی (کسٹمر / آمدن)</div>
                    </div>
                    <div className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${type === 'IN' ? 'border-emerald-600 bg-emerald-600' : 'border-slate-300'}`}>
                      {type === 'IN' && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
                    </div>
                  </button>
                </div>

                {/* Voucher # & Date */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                      Voucher No (واؤچر نمبر)
                    </label>
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        required
                        value={voucherNo}
                        onChange={(e) => {
                          setVoucherNo(e.target.value.toUpperCase());
                          setVoucherManuallyEdited(true);
                        }}
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 font-mono font-bold text-sm"
                        placeholder="PV-261126-001"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setVoucherManuallyEdited(false);
                          setVoucherNo(generateNextVoucherNo(type, transactionDate));
                        }}
                        title="Auto-generate next voucher number"
                        className="px-2.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 text-slate-600 dark:text-slate-300 text-xs font-semibold shrink-0"
                      >
                        Auto
                      </button>
                    </div>
                    {duplicateVoucherEntry && (
                      <p className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold mt-1 flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>Voucher # already exists! Consider clicking Auto.</span>
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                      Voucher Date (تاریخ)
                    </label>
                    <input
                      type="date"
                      required
                      value={transactionDate}
                      onChange={(e) => setTransactionDate(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 text-sm"
                    />
                  </div>
                </div>

                {/* Ledger Account Type & Party Selection */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                      Ledger Account Type (کھاتہ قسم)
                    </label>
                    <select
                      value={accountType}
                      onChange={(e: any) => {
                        const next = e.target.value;
                        setAccountType(next);
                        setSelectedCustomerId('');
                        setSelectedVendorId('');
                        setOwnerName('');
                        if (next === 'owner') {
                          setPaymentSource('galla');
                          setPaidByVendorId('');
                        }
                      }}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 text-sm font-medium"
                    >
                      <option value="vendor">Vendor (سپلائر / وینڈر)</option>
                      <option value="customer">Customer (کسٹمر / گاہک)</option>
                      <option value="owner">Owner Cash Handover / Capital</option>
                      <option value="general">Other / General Ledger</option>
                    </select>
                  </div>

                  {accountType === 'customer' && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                        Customer Account (کسٹمر نام)
                      </label>
                      <select
                        required
                        value={selectedCustomerId}
                        onChange={(e) => setSelectedCustomerId(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 text-sm font-semibold"
                      >
                        <option value="" disabled>Select Customer...</option>
                        {customers.map(c => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  {accountType === 'vendor' && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                        Vendor Account (وینڈر نام)
                      </label>
                      <select
                        required
                        value={selectedVendorId}
                        onChange={(e) => setSelectedVendorId(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 text-sm font-semibold"
                      >
                        <option value="" disabled>Select Vendor...</option>
                        {vendors.map(v => (
                          <option key={v.id} value={v.id}>{v.name}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  {accountType === 'owner' && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                        Owner / Partner Name
                      </label>
                      <input
                        type="text"
                        required
                        placeholder="e.g. Manzoor Ahmed (Owner)"
                        value={ownerName}
                        onChange={(e) => setOwnerName(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 text-sm"
                      />
                    </div>
                  )}

                  {accountType === 'general' && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                        Bill / Reference # (اختیاری)
                      </label>
                      <input
                        type="text"
                        value={referenceInput}
                        onChange={(e) => setReferenceInput(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 text-sm"
                        placeholder="e.g. Bill #1234, Cheque #987"
                      />
                    </div>
                  )}
                </div>

                {/* Live Party Balance Preview Banner */}
                {((accountType === 'customer' && selectedCustomerId) || (accountType === 'vendor' && selectedVendorId)) && (() => {
                  const pId = accountType === 'customer' ? selectedCustomerId : selectedVendorId;
                  const pBal = getPartyBalance(accountType, pId, editEntryId);
                  const numAmt = Number(amount) || 0;
                  const afterBal = type === 'IN' ? pBal + numAmt : pBal - numAmt;
                  return (
                    <div className="px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div>
                        <span className="text-slate-500 dark:text-slate-400">Current Ledger Balance: </span>
                        <span className="font-mono font-bold text-slate-800 dark:text-slate-100">
                          PKR {pBal.toLocaleString()}
                        </span>
                      </div>
                      {numAmt > 0 && (
                        <div>
                          <span className="text-slate-500 dark:text-slate-400">After This Voucher: </span>
                          <span className={`font-mono font-bold ${afterBal < 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                            PKR {afterBal.toLocaleString()}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Payment / Receipt Source Selector: GALLA vs OWNER ACCOUNT vs DIRECT VENDOR */}
                <div className="p-3.5 rounded-xl border-2 border-sky-200 dark:border-sky-800/70 bg-sky-50/40 dark:bg-sky-950/20 space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                      {type === 'OUT'
                        ? 'Payment Source — ادائیگی کہاں سے کی؟'
                        : 'Receipt Destination — رقم کہاں وصول ہوئی؟'}
                    </label>
                    <span className="text-[11px] font-bold text-sky-700 dark:text-sky-300">Required Selection</span>
                  </div>

                  {accountType === 'owner' ? (
                    <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-300 font-medium flex items-center gap-2">
                      <Store className="w-4 h-4 shrink-0" />
                      <span>
                        Shop Galla (دکان کا گلہ) — Owner {type === 'OUT' ? 'Cash Handover' : 'Capital'} directly updates both Shop Galla and Owner Account.
                      </span>
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <button
                          type="button"
                          onClick={() => { setPaymentSource('galla'); setPaidByVendorId(''); }}
                          className={`p-2.5 rounded-xl border-2 text-left transition flex items-start gap-2.5 ${
                            paymentSource === 'galla'
                              ? 'border-emerald-600 bg-white dark:bg-slate-900 shadow-sm ring-1 ring-emerald-500/30'
                              : 'border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-900/40 hover:border-slate-300'
                          }`}
                        >
                          <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${
                            paymentSource === 'galla' ? 'bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                          }`}>
                            <Store className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-xs font-bold text-slate-900 dark:text-slate-100">Shop Galla</div>
                            <div className="text-[11px] font-urdu text-slate-500 dark:text-slate-400">دکان کا گلہ (نقد)</div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => { setPaymentSource('owner_account'); setPaidByVendorId(''); }}
                          className={`p-2.5 rounded-xl border-2 text-left transition flex items-start gap-2.5 ${
                            paymentSource === 'owner_account'
                              ? 'border-purple-600 bg-white dark:bg-slate-900 shadow-sm ring-1 ring-purple-500/30'
                              : 'border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-900/40 hover:border-slate-300'
                          }`}
                        >
                          <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${
                            paymentSource === 'owner_account' ? 'bg-purple-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                          }`}>
                            <Landmark className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-xs font-bold text-slate-900 dark:text-slate-100">Owner Account</div>
                            <div className="text-[11px] font-urdu text-slate-500 dark:text-slate-400">مالک کا اکاؤنٹ / بینک</div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => setPaymentSource('vendor_direct')}
                          className={`p-2.5 rounded-xl border-2 text-left transition flex items-start gap-2.5 ${
                            paymentSource === 'vendor_direct'
                              ? 'border-amber-600 bg-white dark:bg-slate-900 shadow-sm ring-1 ring-amber-500/30'
                              : 'border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-900/40 hover:border-slate-300'
                          }`}
                        >
                          <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${
                            paymentSource === 'vendor_direct' ? 'bg-amber-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                          }`}>
                            <Users className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="text-xs font-bold text-slate-900 dark:text-slate-100">Direct Vendor</div>
                            <div className="text-[11px] font-urdu text-slate-500 dark:text-slate-400">براہ راست وینڈر</div>
                          </div>
                        </button>
                      </div>

                      {paymentSource === 'galla' && (
                        <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800">
                          {type === 'OUT'
                            ? '✓ Shop Galla (دراز کیش) se yeh raqam kam hogi aur Actual Galla mein entry dikhegi.'
                            : '✓ Shop Galla (دراز کیش) mein yeh raqam jama hogi aur Actual Galla mein shamil hogi.'}
                        </p>
                      )}

                      {paymentSource === 'owner_account' && (
                        <div className="space-y-2.5 pt-1">
                          <div>
                            <label className="block text-[11px] font-bold text-purple-800 dark:text-purple-300 mb-1.5">
                              Select Owner Account / Bank Head (اکاؤنٹ منتخب کریں)
                            </label>
                            <div className="flex flex-wrap gap-1.5">
                              {OWNER_ACCOUNT_HEADS.map((head) => (
                                <button
                                  key={head}
                                  type="button"
                                  onClick={() => { setOwnerAccountHead(head); setCustomOwnerAccountHead(''); }}
                                  className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition ${
                                    ownerAccountHead === head
                                      ? 'bg-purple-600 text-white border-purple-600 shadow-xs'
                                      : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-purple-400'
                                  }`}
                                >
                                  {head}
                                </button>
                              ))}
                              <button
                                type="button"
                                onClick={() => setOwnerAccountHead('custom')}
                                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition ${
                                  ownerAccountHead === 'custom'
                                    ? 'bg-purple-600 text-white border-purple-600 shadow-xs'
                                    : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-purple-400'
                                }`}
                              >
                                + Other Bank / Account
                              </button>
                            </div>
                          </div>

                          {ownerAccountHead === 'custom' && (
                            <input
                              type="text"
                              required
                              value={customOwnerAccountHead}
                              onChange={(e) => setCustomOwnerAccountHead(e.target.value)}
                              placeholder="Enter Bank or Owner Account name (e.g. HBL, SadaPay)..."
                              className="w-full rounded-lg border border-purple-300 dark:border-purple-700 px-3 py-2 bg-white dark:bg-slate-900 text-sm"
                            />
                          )}

                          <p className="text-[11px] font-medium text-purple-800 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/40 px-3 py-1.5 rounded-lg border border-purple-200 dark:border-purple-800">
                            ✓ Shop Galla par koi asar nahi hoga — yeh entry automatically Owner Account ({ownerAccountHead === 'custom' ? (customOwnerAccountHead || 'Custom') : ownerAccountHead}) mein record hogi.
                          </p>
                        </div>
                      )}

                      {paymentSource === 'vendor_direct' && (
                        <div>
                          <label className="block text-[11px] font-bold text-amber-800 dark:text-amber-300 mb-1">
                            {type === 'OUT' ? 'Paid Directly By Vendor / Courier' : 'Received Directly By Vendor / Courier'}
                          </label>
                          <select
                            required
                            value={paidByVendorId}
                            onChange={(e) => setPaidByVendorId(e.target.value)}
                            className="w-full rounded-lg border border-amber-300 dark:border-amber-700 px-3 py-2 bg-white dark:bg-slate-900 text-sm"
                          >
                            <option value="" disabled>Select Vendor / Courier Account...</option>
                            {vendors.map(v => (
                              <option key={v.id} value={v.id}>{v.name}</option>
                            ))}
                          </select>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Amount & Narration */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                      Amount (PKR) (رقم)
                    </label>
                    <input
                      type="number"
                      required
                      min="1"
                      step="any"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value === '' ? '' : Number(e.target.value))}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 font-mono font-bold text-base"
                      placeholder="0"
                    />
                    {Number(amount) > 0 && (
                      <div className="text-[11px] font-medium text-sky-700 dark:text-sky-300 mt-1">
                        PKR {Number(amount).toLocaleString()} — {numberToWords(Number(amount))}
                      </div>
                    )}
                  </div>
                  {accountType !== 'general' && accountType !== 'owner' && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                        Reference / Trx ID / Slip # (اختیاری)
                      </label>
                      <input
                        type="text"
                        value={referenceInput}
                        onChange={(e) => setReferenceInput(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 text-sm"
                        placeholder="e.g. Trx #8892, Inv #104"
                      />
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                    Particulars / Description (تفصیل)
                  </label>
                  <input
                    type="text"
                    required
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-600 px-3 py-2 bg-white dark:bg-slate-800 text-sm"
                    placeholder="Enter complete voucher narration..."
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                  <button
                    type="button"
                    onClick={() => { setShowAdd(false); resetVoucherForm(); }}
                    className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-600 text-sm font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-5 py-2 rounded-lg bg-[#1e293b] hover:bg-slate-800 text-sky-400 text-sm font-bold transition shadow-sm"
                  >
                    <span>Review & Verify Voucher</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </form>
            ) : (
              /* STEP 2: VOUCHER REVIEW & CONFIRMATION (PREVENT WRONG ENTRIES) */
              <div className="overflow-y-auto p-5 space-y-4 flex-1">
                <div className="p-4 rounded-xl border-2 border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-2.5">
                    <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                      <ShieldCheck className="w-4 h-4 text-emerald-600" />
                      <span>Voucher Verification Summary (تصدیق کریں)</span>
                    </div>
                    <span className="font-mono font-bold text-xs px-2 py-0.5 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900">
                      {voucherNo}
                    </span>
                  </div>

                  {duplicateVoucherEntry && (
                    <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 text-xs text-amber-800 dark:text-amber-300 font-semibold flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>Warning: Voucher #{voucherNo} is already used in another entry. Go back if you want a unique number.</span>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                      <span className="text-[10px] uppercase font-bold text-slate-400 block">Voucher Type</span>
                      <span className={`font-bold text-sm ${type === 'IN' ? 'text-emerald-600' : 'text-rose-600'}`}>
                        {type === 'IN' ? 'Receipt Voucher (IN / وصولی)' : 'Payment Voucher (OUT / ادائیگی)'}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                      <span className="text-[10px] uppercase font-bold text-slate-400 block">Date</span>
                      <span className="font-bold text-sm font-mono text-slate-800 dark:text-slate-100">
                        {safeFormat(transactionDate, 'dd MMM yyyy')}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                      <span className="text-[10px] uppercase font-bold text-slate-400 block">Party / Ledger Account</span>
                      <span className="font-bold text-sm text-slate-900 dark:text-slate-100">
                        {accountType === 'customer'
                          ? (customers.find(c => c.id === selectedCustomerId)?.name || 'Customer')
                          : accountType === 'vendor'
                            ? (vendors.find(v => v.id === selectedVendorId)?.name || 'Vendor')
                            : accountType === 'owner'
                              ? ownerName
                              : 'General / Other Ledger'}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                      <span className="text-[10px] uppercase font-bold text-slate-400 block">
                        {type === 'OUT' ? 'Paid From (ادائیگی ذریعہ)' : 'Received Into (وصولی ذریعہ)'}
                      </span>
                      <span className={`font-bold text-sm ${
                        accountType !== 'owner' && paymentSource === 'owner_account'
                          ? 'text-purple-700 dark:text-purple-300'
                          : paymentSource === 'vendor_direct'
                            ? 'text-amber-700 dark:text-amber-300'
                            : 'text-emerald-700 dark:text-emerald-300'
                      }`}>
                        {accountType === 'owner'
                          ? '🏪 Shop Galla (Cash Handover)'
                          : paymentSource === 'owner_account'
                            ? `👑 Owner Account (${ownerAccountHead === 'custom' ? customOwnerAccountHead : ownerAccountHead})`
                            : paymentSource === 'vendor_direct'
                              ? `🤝 Direct: ${vendors.find(v => v.id === paidByVendorId)?.name || 'Vendor'}`
                              : '🏪 Shop Galla (دکان گلہ)'}
                      </span>
                    </div>
                  </div>

                  {((accountType === 'customer' && selectedCustomerId) || (accountType === 'vendor' && selectedVendorId)) && (() => {
                    const pId = accountType === 'customer' ? selectedCustomerId : selectedVendorId;
                    const pBal = getPartyBalance(accountType, pId, editEntryId);
                    const numAmt = Number(amount) || 0;
                    const afterBal = type === 'IN' ? pBal + numAmt : pBal - numAmt;
                    return (
                      <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-500">Party Ledger Balance Impact:</span>
                        <div className="font-mono font-bold flex items-center gap-2">
                          <span>PKR {pBal.toLocaleString()}</span>
                          <span className="text-slate-400">→</span>
                          <span className={afterBal < 0 ? 'text-rose-600' : 'text-emerald-600'}>
                            PKR {afterBal.toLocaleString()}
                          </span>
                        </div>
                      </div>
                    );
                  })()}

                  <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">Particulars / Description</span>
                    <span className="font-medium text-slate-800 dark:text-slate-100">{description}</span>
                    {referenceInput.trim() && (
                      <span className="block text-[11px] text-slate-500 font-mono mt-0.5">Ref: {referenceInput}</span>
                    )}
                  </div>

                  <div className="p-3.5 rounded-xl bg-slate-900 dark:bg-slate-950 text-white text-center">
                    <div className="text-[10px] uppercase tracking-widest text-slate-400 font-bold">Total Voucher Amount</div>
                    <div className="text-2xl font-mono font-black mt-0.5 text-sky-400">
                      PKR {Number(amount || 0).toLocaleString()}
                    </div>
                    <div className="text-xs text-slate-300 mt-0.5 italic">
                      {numberToWords(Number(amount || 0))}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setVoucherStep('form')}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-600 text-sm font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>Edit Details</span>
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => handleSaveVoucher(false)}
                      className="inline-flex items-center gap-1.5 px-5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold transition shadow-sm disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>{isSubmitting ? 'Posting...' : (editEntryId ? 'Confirm & Update' : 'Confirm & Post Voucher')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => handleSaveVoucher(true)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-sm font-bold transition shadow-sm disabled:opacity-50"
                    >
                      <Printer className="w-4 h-4" />
                      <span>{isSubmitting ? 'Posting...' : 'Post & Print'}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="card overflow-hidden print:shadow-none print:border-none print:overflow-visible print:bg-transparent print:m-0 print:p-0 print:w-full">
        <div className="flex border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 overflow-x-auto print:hidden">
          <button onClick={() => setViewMode('general')} className={`px-6 py-3 text-sm font-medium border-b-2 transition-colors ${viewMode === 'general' ? 'border-sky-600 text-sky-700 bg-white dark:bg-slate-900' : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
            General Ledger
          </button>
          <button onClick={() => setViewMode('customer')} className={`px-6 py-3 text-sm font-medium border-b-2 transition-colors ${viewMode === 'customer' ? 'border-sky-600 text-sky-700 bg-white dark:bg-slate-900' : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
            Customer Ledger
          </button>
          <button onClick={() => { setViewMode('vendor'); lastAutoFilteredVendorRef.current = null; }} className={`px-6 py-3 text-sm font-medium border-b-2 transition-colors ${viewMode === 'vendor' ? 'border-sky-600 text-sky-700 bg-white dark:bg-slate-900' : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
            Vendor Ledger
          </button>
          <button onClick={() => setViewMode('stock_transfer')} className={`px-6 py-3 text-sm font-medium border-b-2 transition-colors ${viewMode === 'stock_transfer' ? 'border-sky-600 text-sky-700 bg-white dark:bg-slate-900' : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
            Stock Transfer Ledger
          </button>
        </div>

        <div className="p-4 border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 flex flex-col md:flex-row justify-between items-center gap-4 print:hidden">
          <div className="flex flex-wrap gap-4 items-center w-full md:w-auto">
            {viewMode === 'customer' && (
              <div className="flex items-center gap-2">
                <select 
                  value={selectedCustomerIdFilter} 
                  onChange={(e) => {
                    const cId = e.target.value;
                    setSelectedCustomerIdFilter(cId);
                    lastAutoFilteredCustomerRef.current = null;
                    if (cId) {
                      const firstDate = getPartyFirstEntryDate(cId, 'customer');
                      if (firstDate) {
                        setStartDate(firstDate);
                        setEndDate(format(new Date(), 'yyyy-MM-dd'));
                        lastAutoFilteredCustomerRef.current = cId;
                      }
                    }
                  }}
                  className="rounded-md border border-slate-300 dark:border-slate-600 px-3 py-1.5 text-sm bg-white dark:bg-slate-900 print:hidden focus:outline-none focus:ring-1 focus:ring-slate-300 font-medium"
                >
                  <option value="">All Customers</option>
                  {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
            )}
            {viewMode === 'vendor' && (
              <div className="flex flex-wrap items-center gap-2">
                <select 
                  value={selectedVendorIdFilter} 
                  onChange={(e) => {
                    const vId = e.target.value;
                    setSelectedVendorIdFilter(vId);
                    lastAutoFilteredVendorRef.current = null;
                    if (vId) {
                      const firstDate = getPartyFirstEntryDate(vId, 'vendor');
                      if (firstDate) {
                        setStartDate(firstDate);
                        setEndDate(format(new Date(), 'yyyy-MM-dd'));
                        lastAutoFilteredVendorRef.current = vId;
                      }
                    }
                  }}
                  className="rounded-md border border-slate-300 dark:border-slate-600 px-3 py-1.5 text-sm font-semibold bg-white dark:bg-slate-900 print:hidden focus:outline-none focus:ring-1 focus:ring-sky-500 shadow-sm"
                >
                  <option value="">All Vendors (تمام وینڈرز)</option>
                  {vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>
                {selectedVendorIdFilter && (
                  <span className="text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/60 px-2.5 py-1 rounded-md border border-indigo-200 dark:border-indigo-800 whitespace-nowrap flex items-center gap-1">
                    <span>📅 پہلی انٹری سے فلٹر:</span>
                    <span className="font-mono font-bold">{startDate}</span>
                  </span>
                )}
              </div>
            )}
            {viewMode === 'stock_transfer' && (
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wider">Branch:</span>
                <select 
                  value={selectedStockTransferBranchId} 
                  onChange={(e) => setSelectedStockTransferBranchId(e.target.value)}
                  className="rounded-md border border-slate-300 dark:border-slate-600 px-3 py-1.5 text-sm font-semibold bg-white dark:bg-slate-900 print:hidden focus:outline-none focus:ring-1 focus:ring-sky-500"
                >
                  <option value="ALL">All Branches (تمام برانچز مشترکہ)</option>
                  {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
            )}
            
            <div className="flex rounded-md border border-slate-200 dark:border-slate-700 text-xs overflow-hidden print:hidden">
              <button onClick={() => setFilterType('ALL')} className={`px-3 py-1.5 ${filterType === 'ALL' ? 'bg-slate-800 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>All</button>
              <button onClick={() => setFilterType('IN')} className={`px-3 py-1.5 border-l border-slate-200 dark:border-slate-700 ${filterType === 'IN' ? 'bg-emerald-600 text-white font-semibold' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>Cash In</button>
              <button onClick={() => setFilterType('OUT')} className={`px-3 py-1.5 border-l border-slate-200 dark:border-slate-700 ${filterType === 'OUT' ? 'bg-rose-600 text-white font-semibold' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>Cash Out</button>
            </div>
            <div className="flex rounded-md border border-slate-200 dark:border-slate-700 text-xs overflow-hidden print:hidden">
              <button onClick={() => setSourceFilter('ALL')} className={`px-3 py-1.5 ${sourceFilter === 'ALL' ? 'bg-slate-800 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>All Sources</button>
              <button onClick={() => setSourceFilter('galla')} className={`px-3 py-1.5 border-l border-slate-200 dark:border-slate-700 ${sourceFilter === 'galla' ? 'bg-emerald-600 text-white font-semibold' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>Galla</button>
              <button onClick={() => setSourceFilter('owner_account')} className={`px-3 py-1.5 border-l border-slate-200 dark:border-slate-700 ${sourceFilter === 'owner_account' ? 'bg-purple-600 text-white font-semibold' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>Owner Account</button>
            </div>
            <div className="flex rounded-md border border-slate-200 dark:border-slate-700 text-xs overflow-hidden print:hidden">
              <button onClick={() => setSaleTypeFilter('ALL')} className={`px-3 py-1.5 ${saleTypeFilter === 'ALL' ? 'bg-sky-600 text-white' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>All Transactions</button>
              <button onClick={() => setSaleTypeFilter('In-Store')} className={`px-3 py-1.5 border-l border-slate-200 dark:border-slate-700 ${saleTypeFilter === 'In-Store' ? 'bg-sky-600 text-white' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>In-Store</button>
              <button onClick={() => setSaleTypeFilter('Online')} className={`px-3 py-1.5 border-l border-slate-200 dark:border-slate-700 ${saleTypeFilter === 'Online' ? 'bg-sky-600 text-white' : 'bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>Online</button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex items-center space-x-1">
                <input 
                  type="date" 
                  value={startDate} 
                  onChange={e => setStartDate(e.target.value)} 
                  className="w-32 rounded-md border border-slate-300 dark:border-slate-600 px-2 py-1 text-xs bg-white dark:bg-slate-900 focus:outline-none focus:ring-1 focus:ring-sky-500 dark:focus:ring-sky-400" 
                />
                <span className="text-slate-400 text-xs text-nowrap">to</span>
                <input 
                  type="date" 
                  value={endDate} 
                  onChange={e => setEndDate(e.target.value)} 
                  className="w-32 rounded-md border border-slate-300 dark:border-slate-600 px-2 py-1 text-xs bg-white dark:bg-slate-900 focus:outline-none focus:ring-1 focus:ring-sky-500 dark:focus:ring-sky-400" 
                />
              </div>
              <div className="flex items-center gap-1 text-[11px]">
                {viewMode === 'vendor' && selectedVendorIdFilter && (
                  <button 
                    type="button" 
                    onClick={() => {
                      const firstDate = getPartyFirstEntryDate(selectedVendorIdFilter, 'vendor');
                      if (firstDate) {
                        setStartDate(firstDate);
                        setEndDate(format(new Date(), 'yyyy-MM-dd'));
                      }
                    }} 
                    title="Filter from this vendor's first entry" 
                    className="px-2 py-1 rounded bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900 text-indigo-700 dark:text-indigo-300 font-bold border border-indigo-200 dark:border-indigo-800"
                  >
                    Start (پہلی انٹری)
                  </button>
                )}
                {viewMode === 'customer' && selectedCustomerIdFilter && (
                  <button 
                    type="button" 
                    onClick={() => {
                      const firstDate = getPartyFirstEntryDate(selectedCustomerIdFilter, 'customer');
                      if (firstDate) {
                        setStartDate(firstDate);
                        setEndDate(format(new Date(), 'yyyy-MM-dd'));
                      }
                    }} 
                    title="Filter from this customer's first entry" 
                    className="px-2 py-1 rounded bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900 text-indigo-700 dark:text-indigo-300 font-bold border border-indigo-200 dark:border-indigo-800"
                  >
                    Start (پہلی انٹری)
                  </button>
                )}
                <button type="button" onClick={() => setDateShortcut('today')} className="px-2 py-1 rounded bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 font-medium">Today</button>
                <button type="button" onClick={() => setDateShortcut('yesterday')} className="px-2 py-1 rounded bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 font-medium">Yesterday</button>
                <button type="button" onClick={() => setDateShortcut('week')} className="px-2 py-1 rounded bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 font-medium">7 Days</button>
                <button type="button" onClick={() => setDateShortcut('month')} className="px-2 py-1 rounded bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 font-medium">Month</button>
                <button type="button" onClick={() => setDateShortcut('all')} className="px-2 py-1 rounded bg-sky-50 dark:bg-sky-950/50 hover:bg-sky-100 dark:hover:bg-sky-900 text-sky-700 dark:text-sky-300 font-semibold border border-sky-200 dark:border-sky-800">All Dates</button>
              </div>
            </div>
          </div>
          <div className="relative w-full md:w-96 print:hidden">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <span className="text-slate-400 sm:text-sm">
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </span>
            </div>
            <input 
              type="text" 
              placeholder="Search amount (e.g. 21730), invoice, desc, party..." 
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-3 py-2 border border-slate-300 dark:border-slate-600 rounded-md leading-5 bg-white dark:bg-slate-900 placeholder-slate-500 focus:outline-none focus:placeholder-slate-400 focus:ring-1 focus:ring-sky-500 dark:focus:ring-sky-400 focus:border-sky-500 dark:focus:border-sky-400 sm:text-sm transition duration-150 ease-in-out shadow-sm"
            />
          </div>
        </div>

        {/* On-Screen Account Title Header Card */}
        <div className="p-4 bg-slate-900 text-white dark:bg-slate-950 border border-slate-800 rounded-xl mb-4 shadow-sm print:hidden">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
            <div>
              <div className="text-[10px] font-bold uppercase tracking-widest text-sky-400">
                Account Title / Ledger Name
              </div>
              <div className="text-xl sm:text-2xl font-bold text-white mt-0.5">
                {viewMode === 'customer' 
                  ? (customers.find(c => c.id === selectedCustomerIdFilter)?.name || (selectedCustomerIdFilter ? 'Customer Account' : 'All Customers Ledger')) 
                  : viewMode === 'vendor' 
                    ? (vendors.find(v => v.id === selectedVendorIdFilter)?.name || (selectedVendorIdFilter ? 'Vendor Account' : 'All Vendors Ledger'))
                    : viewMode === 'stock_transfer'
                      ? 'Stock Transfer Ledger'
                      : 'General Ledger'}
              </div>
            </div>
            <div className="flex items-center gap-3 text-xs">
              <div className="bg-slate-800/80 px-3 py-1.5 rounded-lg border border-slate-700/50">
                <span className="text-slate-400 block text-[10px] uppercase tracking-wider">Period</span>
                <span className="font-semibold text-slate-200">{safeFormat(startDate, 'dd MMM yyyy')} — {safeFormat(endDate, 'dd MMM yyyy')}</span>
              </div>
              <div className="bg-sky-950/80 px-3 py-1.5 rounded-lg border border-sky-800/50">
                <span className="text-sky-300 block text-[10px] uppercase tracking-wider">Closing Balance</span>
                <span className="font-bold text-sky-200 text-sm">
                  PKR {netTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div className="overflow-x-auto print:overflow-visible">
          <table className="w-full text-left border-collapse print:border-none">
            <thead className="print:border-b-[3px] print:border-black">
              <tr className="bg-slate-100 dark:bg-slate-950 print:bg-transparent border-b border-slate-200 dark:border-slate-700 print:border-black text-xs print:text-sm uppercase tracking-wider text-slate-500 dark:text-slate-400 print:text-black print:font-extrabold print:border-b-[3px]">
                <th className="p-3 print:px-1 print:py-3 font-medium print:font-bold print:text-base">Date</th>
                <th className="p-3 print:px-1 print:py-3 font-medium print:font-bold print:text-base">Particulars</th>
                <th className="p-3 print:px-1 print:py-3 font-medium print:font-bold print:text-base">Ref</th>
                <th className="p-3 print:px-1 print:py-3 font-medium text-right print:font-bold print:text-base">Cash In (Dr)</th>
                <th className="p-3 print:px-1 print:py-3 font-medium text-right print:font-bold print:text-base">Cash Out (Cr)</th>
                <th className="p-3 print:px-1 print:py-3 font-medium text-right print:font-bold text-nowrap print:text-base">Balance</th>
                <th className="p-3 font-medium text-right print:hidden">Branch</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 print:divide-none bg-white dark:bg-slate-900">
              {(() => {
                let rollingBalance = 0;
                let sumIn = 0;
                let sumOut = 0;
                const entriesWithBalance = filteredEntries.map(entry => {
                  if (entry.type === 'IN') {
                    rollingBalance += entry.amount;
                    sumIn += entry.amount;
                  } else {
                    rollingBalance -= entry.amount;
                    sumOut += entry.amount;
                  }
                  return { ...entry, runningBalance: rollingBalance };
                });
                
                const sortedEntriesForDisplay = [...entriesWithBalance];
                
                return sortedEntriesForDisplay.length > 0 ? (
                  <>
                  {sortedEntriesForDisplay.map((entry) => {
                  const bName = entry.branchId === 'main' ? 'Main Branch' : branches.find(b => b.id === entry.branchId)?.name || 'Unknown';
                  
                  const rowBalance = entry.runningBalance;

                  const srcInfo = resolveEntrySource(entry);

                  return (
                    <tr key={entry.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors group print:border-b print:border-black print:border-b-[1px] print:text-black">
                      <td className="p-3 print:px-1 print:py-3 text-base font-bold text-slate-800 dark:text-slate-100 print:text-black whitespace-nowrap">
                        <div>{new Date(entry.date).toLocaleDateString()}</div>
                        {entry.voucherNo && (
                          <div className="text-[11px] font-mono font-bold text-sky-700 dark:text-sky-400 print:text-black mt-0.5">
                            {entry.voucherNo}
                          </div>
                        )}
                      </td>
                      <td className="p-3 print:px-1 print:py-3 text-base font-bold text-slate-900 dark:text-slate-50 print:text-black">
                        <div className="flex flex-col">
                          <span>{entry.description}</span>
                          <div className="flex flex-wrap items-center gap-1.5 mt-1">
                            <span className="text-xs print:text-sm text-slate-500 dark:text-slate-400 print:text-slate-600 font-bold uppercase tracking-wider">{entry.category}</span>
                            {srcInfo.source === 'owner_account' && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-300 border border-purple-200 dark:border-purple-800 print:border-black print:text-black print:bg-transparent">
                                <Landmark className="w-3 h-3 print:hidden" />
                                <span>{srcInfo.label}</span>
                              </span>
                            )}
                            {srcInfo.source === 'galla' && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 print:border-black print:text-black print:bg-transparent">
                                <Store className="w-3 h-3 print:hidden" />
                                <span>Shop Galla</span>
                              </span>
                            )}
                            {srcInfo.source === 'vendor_direct' && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 print:border-black print:text-black print:bg-transparent">
                                <Users className="w-3 h-3 print:hidden" />
                                <span>{srcInfo.label}</span>
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="p-3 print:px-1 print:py-3 text-sm font-bold text-slate-700 dark:text-slate-200 print:text-black font-mono">
                        {(() => {
                          const partyName = entry.vendorId 
                            ? vendors.find(v => v.id === entry.vendorId)?.name 
                            : entry.customerId 
                              ? customers.find(c => c.id === entry.customerId)?.name 
                              : null;
                          if (partyName && entry.reference) {
                            return `${partyName} (${entry.reference})`;
                          }
                          return partyName || entry.reference || '-';
                        })()}
                      </td>
                      <td className="p-3 print:px-1 print:py-3 text-lg text-right font-mono font-bold text-emerald-600 print:text-black">
                        {entry.type === 'IN' ? entry.amount.toLocaleString() : '-'}
                      </td>
                      <td className="p-3 print:px-1 print:py-3 text-lg text-right font-mono font-bold text-rose-600 print:text-black">
                        {entry.type === 'OUT' ? entry.amount.toLocaleString() : '-'}
                      </td>
                      <td className="p-3 print:px-1 print:py-3 text-lg text-right font-mono font-bold text-slate-800 dark:text-slate-100 relative pr-20 print:text-black print:pr-1">
                        <span className={`px-2 py-1 rounded text-base print:bg-transparent print:text-black print:px-0 print:py-0 ${rowBalance < 0 ? 'bg-rose-100 text-rose-700' : rowBalance > 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 dark:bg-slate-950 text-slate-700 dark:text-slate-200'}`}>
                        {rowBalance < 0 ? `-${Math.abs(rowBalance).toLocaleString()}` : rowBalance > 0 ? `+${rowBalance.toLocaleString()}` : '0'}
                        </span>
                        
                        <div className="absolute right-0 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 transition flex items-center pr-2 print:hidden bg-white/90 dark:bg-slate-900/90 rounded-l-lg py-0.5">
                          <button
                            onClick={(ev) => { ev.stopPropagation(); setPrintVoucherEntry(entry); setVoucherPrintFormat('thermal'); }}
                            className="text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white mr-1.5 p-1 bg-white dark:bg-slate-900 rounded-full shadow-sm"
                            title="Print Voucher"
                          >
                            <Printer className="w-4 h-4" />
                          </button>
                          {user?.role === 'super_admin' && (
                            <button 
                              onClick={(e) => handleEditClick(entry, e)} 
                              className="text-sky-500 hover:text-sky-700 mr-1.5 p-1 bg-white dark:bg-slate-900 rounded-full shadow-sm"
                              title="Edit Entry"
                            >
                              <Edit className="w-4 h-4" />
                            </button>
                          )}
                          {user?.role === 'super_admin' && enableDeletion && (
                            <button 
                              onClick={(e) => handleDeleteEntry(entry, e)} 
                              className="text-rose-500 hover:text-rose-700 p-1 bg-white dark:bg-slate-900 rounded-full shadow-sm"
                              title="Delete Entry"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="p-3 text-xs text-slate-500 dark:text-slate-400 text-right opacity-70 print:hidden">
                        {bName}
                      </td>
                    </tr>
                  );
                })}
                  <tr className="bg-slate-50 dark:bg-slate-800/50 print:bg-transparent border-t-[3px] border-slate-300 dark:border-slate-600 print:border-black font-bold text-sm print:text-lg print:text-black">
                    <td colSpan={3} className="p-4 print:px-1 print:py-4 text-right uppercase tracking-wider text-slate-700 dark:text-slate-200 print:text-black print:font-extrabold">Closing Balances:</td>
                    <td className="p-4 print:px-1 print:py-4 text-right font-mono text-emerald-600 print:text-black print:font-extrabold">{sumIn.toLocaleString()}</td>
                    <td className="p-4 print:px-1 print:py-4 text-right font-mono text-rose-600 print:text-black print:font-extrabold">{sumOut.toLocaleString()}</td>
                    <td className="p-4 print:px-1 print:py-4 text-right font-mono text-slate-800 dark:text-slate-100 print:text-black pr-12 print:pr-1 print:font-extrabold">
                      {rollingBalance < 0 ? `-${Math.abs(rollingBalance).toLocaleString()}` : `+${rollingBalance.toLocaleString()}`}
                    </td>
                    <td className="p-4 print:hidden"></td>
                  </tr>
                  </>
                ) : (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-sm text-slate-500 dark:text-slate-400 print:text-black print:font-bold">
                      No transactions found.
                    </td>
                  </tr>
                );
              })()}
            </tbody>
          </table>
        </div>
      </div>
      </div>
      <div className="mt-8 text-center text-xs font-bold text-black uppercase print:block hidden"></div>

      {/* Delete Confirmation Modal */}
      {deleteConfirmEntry && (
        <div className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4 print:hidden">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl max-w-md w-full p-5 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-full bg-rose-100 dark:bg-rose-950/60 text-rose-600 flex items-center justify-center shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 dark:text-slate-100">Delete Ledger Voucher?</h4>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Voucher <span className="font-mono font-bold text-slate-700 dark:text-slate-200">{deleteConfirmEntry.voucherNo || deleteConfirmEntry.reference || deleteConfirmEntry.id.slice(0, 6)}</span> of{' '}
                  <span className="font-mono font-bold text-rose-600">PKR {Number(deleteConfirmEntry.amount || 0).toLocaleString()}</span> will be removed permanently
                  {deleteConfirmEntry.ownerTxId ? ' (including linked Owner Account record).' : '.'}
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setDeleteConfirmEntry(null)}
                className="px-4 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 text-xs font-semibold text-slate-600 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={confirmDeleteEntry}
                className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold disabled:opacity-50"
              >
                {isDeleting ? 'Deleting...' : 'Delete Voucher'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Printable Voucher Modal (Thermal 80mm / A4) */}
      {printVoucherEntry && (() => {
        const bObj = branches.find(b => b.id === (printVoucherEntry.branchId || activeBranchId));
        const bName = bObj?.name || (printVoucherEntry.branchId === 'main' ? 'Main Branch' : 'Branch');
        const pName = printVoucherEntry.vendorId
          ? (vendors.find(v => v.id === printVoucherEntry.vendorId)?.name || 'Vendor')
          : printVoucherEntry.customerId
            ? (customers.find(c => c.id === printVoucherEntry.customerId)?.name || 'Customer')
            : (printVoucherEntry.ownerName || printVoucherEntry.reference || 'General Account');
        const srcInfo = resolveEntrySource(printVoucherEntry);
        const vNo = printVoucherEntry.voucherNo || printVoucherEntry.reference || `VCH-${printVoucherEntry.id.slice(0, 6).toUpperCase()}`;

        return (
          <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 print:hidden">
            <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700 max-w-3xl w-full max-h-[92vh] flex flex-col overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/60">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold text-slate-800 dark:text-slate-100">Voucher Print Preview</span>
                  <div className="flex rounded-lg bg-slate-200 dark:bg-slate-800 p-0.5 text-xs font-bold">
                    <button
                      type="button"
                      onClick={() => setVoucherPrintFormat('thermal')}
                      className={`px-2.5 py-1 rounded-md transition ${voucherPrintFormat === 'thermal' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-xs' : 'text-slate-500'}`}
                    >
                      80mm Thermal
                    </button>
                    <button
                      type="button"
                      onClick={() => setVoucherPrintFormat('a4')}
                      className={`px-2.5 py-1 rounded-md transition ${voucherPrintFormat === 'a4' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-xs' : 'text-slate-500'}`}
                    >
                      A4 Voucher
                    </button>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => printInvoice('ledger-voucher-print', `Voucher_${vNo}`, voucherPrintFormat)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold shadow-xs"
                  >
                    <Printer className="w-4 h-4" />
                    <span>Print Voucher</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPrintVoucherEntry(null)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              <div className="overflow-y-auto p-4 md:p-6 bg-slate-200 dark:bg-slate-950 flex justify-center flex-1">
                <div id="ledger-voucher-print" className="bg-white text-black font-sans shadow-lg print:shadow-none">
                  {voucherPrintFormat === 'thermal' ? (
                    <div className="w-[76mm] max-w-[80mm] mx-auto p-4 text-center space-y-2 text-xs">
                      <h1 className="text-2xl font-black uppercase tracking-wider">{bName}</h1>
                      {(bObj?.address || bObj?.phone) && (
                        <p className="text-[10px] font-bold text-slate-700">
                          {bObj?.address && <span>{bObj.address}</span>}
                          {bObj?.phone && <span> • Tel: {bObj.phone}</span>}
                        </p>
                      )}
                      <div className="text-[11px] font-black border-y-2 border-black py-1 uppercase tracking-wider">
                        {printVoucherEntry.type === 'IN' ? 'RECEIPT VOUCHER (وصولی واؤچر)' : 'PAYMENT VOUCHER (ادائیگی واؤچر)'}
                      </div>

                      <div className="text-left text-xs space-y-1 pt-1 pb-2 border-b border-black">
                        <div className="flex justify-between">
                          <span className="font-bold">Voucher #:</span>
                          <span className="font-mono font-black">{vNo}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Date:</span>
                          <span className="font-mono">{safeFormat(printVoucherEntry.date, 'dd/MM/yyyy hh:mm a')}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Party / Head:</span>
                          <span className="font-bold">{pName}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Category:</span>
                          <span className="font-semibold">{printVoucherEntry.category}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Source:</span>
                          <span className="font-bold">{srcInfo.label || 'Shop Cash'}</span>
                        </div>
                        {printVoucherEntry.reference && printVoucherEntry.reference !== vNo && (
                          <div className="flex justify-between">
                            <span>Ref #:</span>
                            <span className="font-mono">{printVoucherEntry.reference}</span>
                          </div>
                        )}
                      </div>

                      <div className="text-left pt-1 pb-2 border-b border-black">
                        <div className="font-bold uppercase text-[9px] text-slate-600">Particulars:</div>
                        <div className="text-xs font-semibold mt-0.5">{printVoucherEntry.description}</div>
                      </div>

                      <div className="py-2 text-center border-b-2 border-black">
                        <div className="text-[9px] uppercase font-bold text-slate-600">Voucher Amount</div>
                        <div className="text-2xl font-black font-mono mt-0.5">
                          PKR {Number(printVoucherEntry.amount || 0).toLocaleString()}
                        </div>
                        <div className="text-[10px] font-semibold italic text-slate-700 mt-1">
                          {numberToWords(Number(printVoucherEntry.amount || 0))}
                        </div>
                      </div>

                      <div className="pt-6 grid grid-cols-2 gap-4 text-center text-[10px]">
                        <div>
                          <div className="border-t border-black pt-1 font-bold">Prepared By</div>
                        </div>
                        <div>
                          <div className="border-t border-black pt-1 font-bold">Receiver Signature</div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="w-full max-w-[180mm] p-6 text-left border-2 border-black rounded-lg space-y-4 text-xs">
                      <div className="flex justify-between items-start border-b-2 border-black pb-3">
                        <div>
                          <h2 className="text-2xl font-black uppercase tracking-wider">{bName}</h2>
                          {(bObj?.address || bObj?.phone) && (
                            <p className="text-[11px] text-slate-700 font-bold">
                              {bObj?.address} {bObj?.phone ? `• Tel: ${bObj.phone}` : ''}
                            </p>
                          )}
                        </div>
                        <div className="text-right">
                          <div className="text-base font-black font-mono">{vNo}</div>
                          <div className="text-[11px] font-mono text-slate-600">{safeFormat(printVoucherEntry.date, 'dd/MM/yyyy hh:mm a')}</div>
                        </div>
                      </div>

                      <div className="text-center py-1.5 bg-slate-100 border border-black font-black uppercase text-sm">
                        {printVoucherEntry.type === 'IN'
                          ? 'LEDGER RECEIPT VOUCHER (وصولی واؤچر)'
                          : 'LEDGER PAYMENT VOUCHER (ادائیگی واؤچر)'}
                      </div>

                      <div className="grid grid-cols-2 gap-4 p-3 bg-slate-50 border border-slate-300 rounded">
                        <div>
                          <span className="text-slate-500 uppercase text-[10px] font-bold block">Party / Ledger Title:</span>
                          <span className="font-bold text-sm text-black">{pName}</span>
                        </div>
                        <div>
                          <span className="text-slate-500 uppercase text-[10px] font-bold block">Payment / Receipt Source:</span>
                          <span className="font-bold text-sm text-black">{srcInfo.label || 'Shop Cash'}</span>
                        </div>
                        <div>
                          <span className="text-slate-500 uppercase text-[10px] font-bold block">Category:</span>
                          <span className="font-semibold text-black">{printVoucherEntry.category}</span>
                        </div>
                        <div>
                          <span className="text-slate-500 uppercase text-[10px] font-bold block">Reference #:</span>
                          <span className="font-mono font-semibold text-black">{printVoucherEntry.reference || '-'}</span>
                        </div>
                      </div>

                      <div className="p-3 border border-slate-300 rounded">
                        <span className="text-slate-500 uppercase text-[10px] font-bold block mb-1">Particulars / Narration:</span>
                        <span className="text-sm font-semibold text-black">{printVoucherEntry.description}</span>
                      </div>

                      <div className="flex justify-between items-center p-4 border-2 border-black rounded bg-slate-50">
                        <div>
                          <span className="text-[10px] uppercase font-bold text-slate-500 block">Amount in Words:</span>
                          <span className="text-xs font-bold italic text-black">{numberToWords(Number(printVoucherEntry.amount || 0))}</span>
                        </div>
                        <div className="text-right">
                          <span className="text-[10px] uppercase font-bold text-slate-500 block">Total Amount:</span>
                          <span className="text-2xl font-black font-mono text-black">PKR {Number(printVoucherEntry.amount || 0).toLocaleString()}</span>
                        </div>
                      </div>

                      <div className="pt-8 grid grid-cols-3 gap-6 text-center text-xs">
                        <div className="border-t border-black pt-1.5 font-bold">Prepared By ({user?.name || 'Staff'})</div>
                        <div className="border-t border-black pt-1.5 font-bold">Approved By</div>
                        <div className="border-t border-black pt-1.5 font-bold">Received / Paid By</div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
