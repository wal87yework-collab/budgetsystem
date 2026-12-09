import React, { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { collection, addDoc, updateDoc, deleteDoc, doc, where, setDoc, getDocs, limit, query } from 'firebase/firestore';
import { fetchCollection, fetchDocCached, invalidateCollectionCache, removeCachedRow, setDocCache, upsertCachedRow } from '../lib/firestoreCache';
import { db } from '../lib/firebase';
import { useAuth } from '../contexts/AuthContext';
import { confirmDelete, confirmUpdate } from '../lib/alerts';
import { PlusCircle, Edit, Trash2, X, TrendingUp, DollarSign, CreditCard, Smartphone, Download, FileSpreadsheet, Printer, CalendarRange, ShoppingBag, Bike, Zap, Route, Utensils, Store, Coffee, EyeOff, Settings as SettingsIcon, AlertTriangle } from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { exportToPDF, exportToExcel } from '../lib/exportUtils';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { 
  SalesApp, 
  ensureDefaultSalesApps, 
  getSaleAppAmount, 
  calculateSaleTotalApps, 
  getAppColorClasses 
} from '../lib/salesApps';
import { renderAppIcon } from '../components/SalesAppsManager';

const PrevYearInput = ({ 
  initialValue, 
  onSave 
}: { 
  initialValue: number; 
  onSave: (val: string) => void; 
}) => {
  const [val, setVal] = useState(initialValue ? initialValue.toString() : '');

  useEffect(() => {
    setVal(initialValue ? initialValue.toString() : '');
  }, [initialValue]);

  return (
    <input 
      type="number"
      className="w-full h-full text-right p-2 border-none focus:ring-1 focus:ring-inset focus:ring-indigo-500 hover:bg-slate-50 bg-transparent transition-colors"
      value={val}
      placeholder="0.00"
      onChange={(e) => setVal(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur(); // Triggers onBlur to save
        }
      }}
      onBlur={(e) => {
        const numVal = parseFloat(e.target.value) || 0;
        if (numVal !== initialValue) {
          onSave(e.target.value);
        }
      }}
    />
  );
};

const matchesSalesSubkey = (subkey: string, row: any) => {
  const parts = subkey.split(':');
  if (parts.length === 2) {
    const [scope, year] = parts;
    return (scope === 'all' || scope === row.storeId) && Boolean(row.date?.startsWith(`${year}-`));
  }
  if (parts.length === 3) {
    const [scope, start, end] = parts;
    return (scope === 'all' || scope === row.storeId) && row.date >= start && row.date <= end;
  }
  return false;
};

export default function Sales() {
  const { user } = useAuth();
  
  const formatCurrency = (amount: number, digits: number = 2) => {
    return new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount || 0);
  };

  const [sales, setSales] = useState<any[]>([]);
  const [stores, setStores] = useState<any[]>([]);
  const [salesApps, setSalesApps] = useState<SalesApp[]>([]);
  const [appValues, setAppValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [dbError, setDbError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  
  // Filters
  const [filterStore, setFilterStore] = useState('All');
  const [startDate, setStartDate] = useState(format(new Date(new Date().getFullYear(), new Date().getMonth(), 1), 'yyyy-MM-dd'));
  const [endDate, setEndDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const filterYear = startDate ? startDate.split('-')[0] : format(new Date(), 'yyyy');

  // Report Modal State
  const [isReportModalOpen, setIsReportModalOpen] = useState(false);
  const [reportStartDate, setReportStartDate] = useState('');
  const [reportEndDate, setReportEndDate] = useState('');
  const [reportError, setReportError] = useState('');

  const initialFormState = {
    storeId: '', date: '', netSales: '', mastercard: '', span: '', visa: '',
    advance: '', used: '', bankReceive: '', notes: ''
  };
  const [formData, setFormData] = useState(initialFormState);

  // Active vs historical apps
  const activeApps = useMemo(() => salesApps.filter(a => a.status === 'active'), [salesApps]);
  const historicalAppsWithValues = useMemo(() => {
    return salesApps.filter(a => a.status !== 'active' && Boolean(appValues[a.key] && parseFloat(appValues[a.key]) > 0));
  }, [salesApps, appValues]);

  useEffect(() => {
    // Ensure default apps
    ensureDefaultSalesApps();

    let active = true;
    fetchCollection('sales_apps').then(rows => {
      if (!active) return;
      const list: SalesApp[] = rows as SalesApp[];
      list.sort((a, b) => (a.displayOrder || 99) - (b.displayOrder || 99) || a.name.localeCompare(b.name));
      setSalesApps(list);
    }).catch(err => console.warn('Sales apps query error:', err));

    // Fetch Stores
    const storeConstraints = user?.role === 'store' ? [where('name', '==', user.username)] : [];
    fetchCollection('stores', storeConstraints, user?.role === 'store' ? `name:${user.username}` : 'all').then(storesData => {
      if (!active) return;
      setStores(storesData);
      if (user?.role === 'store' && storesData.length > 0) {
        setFormData(prev => ({ ...prev, storeId: storesData[0].name }));
      }
    });

    // Fetch Sales
    const yearStart = `${filterYear}-01-01`;
    const yearEnd = `${filterYear}-12-31`;
    const isStoreUser = user?.role === 'store';
    
    const salesConstraints = isStoreUser
      ? [where('storeId', '==', user.username), where('date', '>=', yearStart), where('date', '<=', yearEnd)]
      : [where('date', '>=', yearStart), where('date', '<=', yearEnd)];

    setDbError(null);
    fetchCollection(
      'sales',
      salesConstraints,
      `${isStoreUser ? user.username : 'all'}:${filterYear}`,
      false,
      {
        limitCount: 5000,
        ...(isStoreUser ? {
          fallbackConstraints: [where('storeId', '==', user.username)],
          clientFilter: (s: any) => s.date >= yearStart && s.date <= yearEnd,
        } : {}),
      }
    ).then(salesData => {
      if (!active) return;
      // Sort by date descending without mutating cached array
      const sorted = [...salesData].sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
      setSales(sorted);
      setLoading(false);
    }).catch(err => {
      if (!active) return;
      console.error('Sales query failed:', err);
      const message = String(err?.message || err);
      setDbError(message.toLowerCase().includes('quota')
        ? 'Firestore daily free read quota is exhausted. Cached data may remain available until the quota resets.'
        : `Sales data error: ${message}`);
      setLoading(false);
    });

    return () => { active = false; };
  }, [user, filterYear, refreshKey]);

  const [prevYearData, setPrevYearData] = useState<Record<string, number>>({});

  useEffect(() => {
    let active = true;
    const prevYear = parseInt(filterYear) - 1;
    const docId = `${filterStore === 'All' ? 'All' : filterStore}_${prevYear}`;
    
    fetchDocCached<Record<string, number>>('annual_targets', docId).then((data) => {
      if (!active) return;
      setPrevYearData(data || {});
    }).catch(err => console.warn('Annual target read failed:', err));
    return () => { active = false; };
  }, [filterStore, filterYear, refreshKey]);

  // Math Calculations
  const parseNum = (val: any) => parseFloat(val) || 0;
  const netSales = parseNum(formData.netSales);
  const tax = netSales * 0.15;
  const totalAfterTax = netSales + tax;
  
  const mastercard = parseNum(formData.mastercard);
  const span = parseNum(formData.span);
  const visa = parseNum(formData.visa);
  const totalAtms = mastercard + span + visa;
  
  // Total Apps Calculation from appValues
  const totalApps = useMemo(() => {
    let sum = 0;
    Object.values(appValues).forEach((v) => {
      const parsed = parseFloat(String(v));
      if (!isNaN(parsed)) sum += parsed;
    });
    return sum;
  }, [appValues]);
  
  const royaltyFee = netSales * 0.08;
  const marketingFee = netSales * 0.045;
  const totalFees = royaltyFee + marketingFee;
  
  const cashSalesOfDay = totalAfterTax - totalAtms - totalApps;
  const advance = parseNum(formData.advance);
  const used = parseNum(formData.used);
  const bankReceive = parseNum(formData.bankReceive);
  const finalCashSales = cashSalesOfDay + advance - used;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();

    if (editingId) {
      if (!(await confirmUpdate())) return;
    }

    // Prevent duplicate entries for the same store and date
    if (!editingId) {
      const storeToCheck = user?.role === 'store' ? user.username : formData.storeId;
      let isDuplicate = sales.some(s => s.storeId === storeToCheck && s.date === formData.date);
      if (!isDuplicate && formData.date && !formData.date.startsWith(`${filterYear}-`)) {
        const dupSnap = await getDocs(
          query(collection(db, 'sales'), where('storeId', '==', storeToCheck), where('date', '==', formData.date), limit(1))
        );
        isDuplicate = !dupSnap.empty;
      }
      
      if (isDuplicate) {
        alert(`A sales record for ${storeToCheck} on ${formData.date} already exists. Please edit the existing record instead.`);
        return;
      }
    }

    // Compile dynamic app amounts
    const appAmountsMap: Record<string, number> = {};
    salesApps.forEach(app => {
      const val = parseFloat(String(appValues[app.key] || ''));
      appAmountsMap[app.key] = !isNaN(val) ? val : 0;
    });
    Object.entries(appValues).forEach(([k, v]) => {
      const parsed = parseFloat(String(v));
      if (!isNaN(parsed) && !(k in appAmountsMap)) {
        appAmountsMap[k] = parsed;
      }
    });

    // Backward-compatible individual fields
    const stc = appAmountsMap['stc'] || 0;
    const wasal = appAmountsMap['wasal'] || 0;
    const toYou = appAmountsMap['toYou'] || 0;
    const jahez = appAmountsMap['jahez'] || 0;
    const hungerStation = appAmountsMap['hungerStation'] || 0;
    const keeta = appAmountsMap['keeta'] || 0;

    const saleData = {
      ...formData,
      ...appAmountsMap,
      stc, wasal, toYou, jahez, hungerStation, keeta,
      appValues: appAmountsMap,
      totalApps,
      netSales, tax, totalAfterTax, mastercard, span, visa, totalAtms,
      royaltyFee, marketingFee, totalFees,
      cashSalesOfDay, advance, used, bankReceive, finalCashSales,
      createdAt: editingId ? (sales.find(s => s.id === editingId)?.createdAt || new Date().toISOString()) : new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Force storeId if user is a store
    if (user?.role === 'store') {
      saleData.storeId = user.username;
    }

    try {
      let savedRecord: any;
      if (editingId) {
        await updateDoc(doc(db, 'sales', editingId), saleData);
        savedRecord = { id: editingId, ...saleData };
        setSales(current => current.map(item => item.id === editingId ? savedRecord : item));
      } else {
        const created = await addDoc(collection(db, 'sales'), saleData);
        savedRecord = { id: created.id, ...saleData };
        setSales(current => [savedRecord, ...current]);
      }
      upsertCachedRow('sales', savedRecord, matchesSalesSubkey);
      setIsModalOpen(false);
      setFormData(initialFormState);
      setAppValues({});
      setEditingId(null);
    } catch (error) {
      console.error("Error saving sale:", error);
      alert("Failed to save record.");
    }
  };

  const handleEdit = (sale: any) => {
    setFormData({
      storeId: sale.storeId || '',
      date: sale.date || '',
      netSales: sale.netSales?.toString() || '',
      mastercard: sale.mastercard?.toString() || '',
      span: sale.span?.toString() || '',
      visa: sale.visa?.toString() || '',
      advance: sale.advance?.toString() || '',
      used: sale.used?.toString() || '',
      bankReceive: sale.bankReceive?.toString() || '',
      notes: sale.notes || ''
    });

    // Populate appValues
    const initialApps: Record<string, string> = {};
    salesApps.forEach(app => {
      const amt = getSaleAppAmount(sale, app.key);
      if (amt > 0) initialApps[app.key] = amt.toString();
    });
    ['stc', 'wasal', 'toYou', 'jahez', 'hungerStation', 'keeta'].forEach(k => {
      if (sale[k] && !initialApps[k]) initialApps[k] = sale[k].toString();
    });
    if (sale.appValues && typeof sale.appValues === 'object') {
      Object.entries(sale.appValues).forEach(([k, v]) => {
        if (v && !initialApps[k]) initialApps[k] = String(v);
      });
    }
    setAppValues(initialApps);

    setEditingId(sale.id);
    setIsModalOpen(true);
  };

  const handleDelete = async (id: string) => {
    if (await confirmDelete()) {
      try {
        await deleteDoc(doc(db, 'sales', id));
        setSales(current => current.filter(item => item.id !== id));
        removeCachedRow('sales', id);
      } catch (error) {
        console.error("Error deleting sale:", error);
      }
    }
  };

  const filteredSales = sales.filter(sale => {
    if (filterStore !== 'All' && sale.storeId !== filterStore) return false;
    if (sale.date) {
      if (sale.date < startDate || sale.date > endDate) return false;
    }
    return true;
  });

  // Apps to display in reports & exports
  const appsForExport = useMemo(() => {
    const keysPresent = new Set<string>();
    filteredSales.forEach(s => {
      salesApps.forEach(a => {
        if (getSaleAppAmount(s, a.key) > 0) keysPresent.add(a.key);
      });
      if (s.appValues && typeof s.appValues === 'object') {
        Object.keys(s.appValues).forEach(k => {
          if (parseFloat(s.appValues[k]) > 0) keysPresent.add(k);
        });
      }
    });
    return salesApps.filter(a => a.status === 'active' || keysPresent.has(a.key));
  }, [salesApps, filteredSales]);

  const salesColumns = [
    'Store', 'Date', 'Net Sales', 'Tax', 'Total w/ Tax', 
    'Mastercard', 'Span', 'Visa', 'Total ATMs', 
    ...appsForExport.map(a => a.name),
    'Total Apps', 
    'Royalty', 'Marketing', 'Total Fees', 
    'Advance', 'Used', 'Cash Sales', 'Final Cash', 'Notes'
  ];

  const mapSaleToRow = (s: any) => [
    s.storeId || '', 
    s.date || '', 
    s.netSales?.toFixed(2) || '0.00', 
    s.tax?.toFixed(2) || '0.00', 
    s.totalAfterTax?.toFixed(2) || '0.00',
    s.mastercard?.toFixed(2) || '0.00', 
    s.span?.toFixed(2) || '0.00', 
    s.visa?.toFixed(2) || '0.00', 
    s.totalAtms?.toFixed(2) || '0.00',
    ...appsForExport.map(a => getSaleAppAmount(s, a.key).toFixed(2)),
    calculateSaleTotalApps(s, salesApps).toFixed(2),
    s.royaltyFee?.toFixed(2) || '0.00', 
    s.marketingFee?.toFixed(2) || '0.00', 
    s.totalFees?.toFixed(2) || '0.00',
    s.advance?.toFixed(2) || '0.00', 
    s.used?.toFixed(2) || '0.00', 
    s.cashSalesOfDay?.toFixed(2) || '0.00', 
    s.finalCashSales?.toFixed(2) || '0.00', 
    s.notes || ''
  ];

  const mapSaleToExcel = (s: any) => {
    const row: Record<string, any> = {
      'Store': s.storeId || '', 
      'Date': s.date || '', 
      'Net Sales': s.netSales || 0, 
      'Tax': s.tax || 0, 
      'Total After Tax': s.totalAfterTax || 0,
      'Mastercard': s.mastercard || 0, 
      'Span': s.span || 0, 
      'Visa': s.visa || 0, 
      'Total ATMs': s.totalAtms || 0,
    };
    appsForExport.forEach(a => {
      row[a.name] = getSaleAppAmount(s, a.key);
    });
    row['Total Apps'] = calculateSaleTotalApps(s, salesApps);
    row['Royalty Fee'] = s.royaltyFee || 0;
    row['Marketing Fee'] = s.marketingFee || 0;
    row['Total Fees'] = s.totalFees || 0;
    row['Advance'] = s.advance || 0;
    row['Used'] = s.used || 0;
    row['Bank Receive'] = s.bankReceive || 0;
    row['Cash Sales Of Day'] = s.cashSalesOfDay || 0;
    row['Final Cash Sales'] = s.finalCashSales || 0;
    row['Notes'] = s.notes || '';
    return row;
  };

  const handleExportPDF = () => {
    const data = filteredSales.map(mapSaleToRow);
    const storeNameText = user?.role === 'store' ? user.username : (filterStore === 'All' ? 'All Stores' : filterStore);
    exportToPDF(`Sales Report - ${startDate} to ${endDate}`, salesColumns, data, 'landscape', `Store: ${storeNameText}`);
  };

  const handleExportExcel = () => {
    const data = filteredSales.map(mapSaleToExcel);
    exportToExcel(`Sales Report - ${startDate} to ${endDate}`, data);
  };

  const handlePrintSingleSale = (sale: any) => {
    const doc = new jsPDF();
    
    // Header
    doc.setFontSize(18);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 58, 138); // brand-900
    doc.text(`DAILY SALES REPORT`, 14, 16);
    
    doc.setFontSize(11);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100);
    doc.text(`Store: ${sale.storeId || 'N/A'}`, 14, 24);
    doc.text(`Date: ${sale.date || 'N/A'}`, 14, 30);

    const appRows: any[] = [];
    salesApps.forEach(app => {
      const amt = getSaleAppAmount(sale, app.key);
      if (amt > 0 || app.status === 'active') {
        appRows.push([app.name, Number(amt).toFixed(2)]);
      }
    });
    if (appRows.length === 0) {
      appRows.push(['Apps Sales', '0.00']);
    }

    const tableBody: any[] = [
      [{ content: 'SALES', colSpan: 2, styles: { halign: 'center', fillColor: [59, 130, 246], textColor: 255, fontStyle: 'bold' } }],
      ['Net Sales', Number(sale.netSales || 0).toFixed(2)],
      ['Tax', Number(sale.tax || 0).toFixed(2)],
      [{ content: 'Total After Tax', styles: { fontStyle: 'bold' } }, { content: Number(sale.totalAfterTax || 0).toFixed(2), styles: { fontStyle: 'bold' } }],
      
      [{ content: 'ATMs', colSpan: 2, styles: { halign: 'center', fillColor: [16, 185, 129], textColor: 255, fontStyle: 'bold' } }],
      ['Mastercard', Number(sale.mastercard || 0).toFixed(2)],
      ['Span', Number(sale.span || 0).toFixed(2)],
      ['Visa', Number(sale.visa || 0).toFixed(2)],
      [{ content: 'Total ATMs', styles: { fontStyle: 'bold' } }, { content: Number(sale.totalAtms || 0).toFixed(2), styles: { fontStyle: 'bold' } }],

      [{ content: 'DELIVERY & ONLINE APPS', colSpan: 2, styles: { halign: 'center', fillColor: [245, 158, 11], textColor: 255, fontStyle: 'bold' } }],
      ...appRows,
      [{ content: 'Total Apps', styles: { fontStyle: 'bold' } }, { content: Number(calculateSaleTotalApps(sale, salesApps)).toFixed(2), styles: { fontStyle: 'bold' } }],

      [{ content: 'ROYALTY & MARKETING FEES', colSpan: 2, styles: { halign: 'center', fillColor: [239, 68, 68], textColor: 255, fontStyle: 'bold' } }],
      ['Royalty Fee (8%)', Number(sale.royaltyFee || 0).toFixed(2)],
      ['Marketing (4.5%)', Number(sale.marketingFee || 0).toFixed(2)],
      [{ content: 'Total Fees', styles: { fontStyle: 'bold' } }, { content: Number(sale.totalFees || 0).toFixed(2), styles: { fontStyle: 'bold' } }],

      [{ content: 'ADVANCE MONEY FOR PETTY CASH', colSpan: 2, styles: { halign: 'center', fillColor: [139, 92, 246], textColor: 255, fontStyle: 'bold' } }],
      ['Advance', Number(sale.advance || 0).toFixed(2)],
      [{ content: 'Used', styles: { textColor: [239, 68, 68] } }, { content: Number(sale.used || 0).toFixed(2), styles: { textColor: [239, 68, 68], halign: 'right' } }],
      ['Cash Sales Of Day', Number(sale.cashSalesOfDay || 0).toFixed(2)],
      [{ content: 'Final Cash Sales', styles: { fontStyle: 'bold' } }, { content: Number(sale.finalCashSales || 0).toFixed(2), styles: { fontStyle: 'bold' } }],
    ];

    autoTable(doc, {
      startY: 34,
      head: [['Description', 'Amount (SAR)']],
      body: tableBody,
      theme: 'grid',
      headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', halign: 'center' },
      columnStyles: {
        0: { cellWidth: 130 },
        1: { cellWidth: 'auto', halign: 'right' }
      },
      styles: { fontSize: 9, cellPadding: 2.5 },
      margin: { left: 14, right: 14 }
    });

    doc.save(`Daily_Sales_${sale.storeId || 'Store'}_${sale.date || 'Date'}.pdf`);
  };

  const handleExportDateRangeReport = () => {
    setReportError('');
    if (!reportStartDate || !reportEndDate) {
      setReportError('Please select both start and end dates.');
      return;
    }
    if (reportStartDate > reportEndDate) {
      setReportError('Start date cannot be after end date.');
      return;
    }
    
    const filtered = sales.filter(s => {
      if (filterStore !== 'All' && s.storeId !== filterStore) return false;
      return s.date >= reportStartDate && s.date <= reportEndDate;
    });
    
    if (filtered.length === 0) {
      setReportError('No sales found in this date range.');
      return;
    }

    try {
      const reportColumns = [
        'Date', 'Net Sales', '15% VAT', 'Total Sales', 
        'Total Apps', 'Total ATM', 'Box (Final Cash)', 'Used', 
        'Bank Receive'
      ];

      const doc = new jsPDF({ orientation: 'landscape' });
      
      // Header
    doc.setFontSize(18);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 58, 138); // brand-900
    doc.text(`MONTHLY SALES REPORT`, 14, 16);
    
    doc.setFontSize(11);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(100);
    const storeNameText = user?.role === 'store' ? user.username : (filterStore === 'All' ? 'All Stores' : filterStore);
    doc.text(`Store: ${storeNameText}`, 14, 24);
    doc.text(`Date Range: ${reportStartDate} to ${reportEndDate}`, 14, 30);
    doc.text(`Generated on: ${new Date().toLocaleDateString()}`, 14, 36);

    // Calculate totals for the report
    const totalNet = filtered.reduce((sum, s) => sum + (s.netSales || 0), 0);
    const totalTax = filtered.reduce((sum, s) => sum + (s.tax || 0), 0);
    const totalAfterTax = filtered.reduce((sum, s) => sum + (s.totalAfterTax || 0), 0);
    const totalApps = filtered.reduce((sum, s) => sum + (s.totalApps || 0), 0);
    const totalAtms = filtered.reduce((sum, s) => sum + (s.totalAtms || 0), 0);
    const totalCash = filtered.reduce((sum, s) => sum + (s.finalCashSales || 0), 0);
    const totalUsed = filtered.reduce((sum, s) => sum + (s.used || 0), 0);
    const totalBankReceive = filtered.reduce((sum, s) => sum + (s.bankReceive || 0), 0);

    autoTable(doc, {
      startY: 42,
      head: [reportColumns],
      body: filtered.map(s => [
        s.date || '',
        s.netSales?.toFixed(2) || '0.00',
        s.tax?.toFixed(2) || '0.00',
        s.totalAfterTax?.toFixed(2) || '0.00',
        s.totalApps?.toFixed(2) || '0.00',
        s.totalAtms?.toFixed(2) || '0.00',
        s.finalCashSales?.toFixed(2) || '0.00',
        s.used?.toFixed(2) || '0.00',
        s.bankReceive?.toFixed(2) || '0.00'
      ]),
      foot: [[
        'TOTALS',
        totalNet.toFixed(2),
        totalTax.toFixed(2),
        totalAfterTax.toFixed(2),
        totalApps.toFixed(2),
        totalAtms.toFixed(2),
        totalCash.toFixed(2),
        totalUsed.toFixed(2),
        totalBankReceive.toFixed(2)
      ]],
      theme: 'grid',
      headStyles: { fillColor: [59, 130, 246], textColor: 255, fontStyle: 'bold', halign: 'center' },
      footStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold', halign: 'right' },
      columnStyles: {
        0: { halign: 'center' },
        1: { halign: 'right' },
        2: { halign: 'right' },
        3: { halign: 'right', fontStyle: 'bold' },
        4: { halign: 'right', textColor: [217, 119, 6], fontStyle: 'bold' }, // Amber
        5: { halign: 'right', textColor: [5, 150, 105], fontStyle: 'bold' }, // Emerald
        6: { halign: 'right', fontStyle: 'bold', textColor: [4, 120, 87] }, // Dark Emerald
        7: { halign: 'right', textColor: [220, 38, 38] }, // Red
        8: { halign: 'right' }
      },
      styles: { fontSize: 9, cellPadding: 2.5 },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      margin: { left: 14, right: 14 }
    });

    doc.save(`Monthly_Sales_Report_${reportStartDate}_to_${reportEndDate}.pdf`);
    setIsReportModalOpen(false);
    } catch (error: any) {
      console.error('Error generating PDF:', error);
      setReportError('Failed to generate PDF report: ' + (error.message || 'Unknown error'));
    }
  };

  const totalSalesAmount = filteredSales.reduce((sum, sale) => sum + (sale.totalAfterTax || 0), 0);
  const totalNetSalesAmount = filteredSales.reduce((sum, sale) => sum + (sale.netSales || 0), 0);
  const totalAtmsAmount = filteredSales.reduce((sum, sale) => sum + (sale.totalAtms || 0), 0);
  const totalAppsAmount = filteredSales.reduce((sum, sale) => sum + calculateSaleTotalApps(sale, salesApps), 0);
  const totalCashAmount = filteredSales.reduce((sum, sale) => sum + (sale.finalCashSales || 0), 0);
  const totalUsedAmount = filteredSales.reduce((sum, sale) => sum + (sale.used || 0), 0);
  const totalCashSalesOfDayAmount = filteredSales.reduce((sum, sale) => sum + (sale.cashSalesOfDay || 0), 0);

  const appTotals = useMemo(() => {
    const totals: Record<string, number> = {};
    salesApps.forEach(app => {
      totals[app.key] = filteredSales.reduce((sum, sale) => sum + getSaleAppAmount(sale, app.key), 0);
    });
    return totals;
  }, [salesApps, filteredSales]);

  const chartData = filteredSales.slice(0, 10).reverse().map(sale => ({
    name: sale.date ? format(parseISO(sale.date), 'dd MMM') : 'Unknown',
    sales: sale.netSales || 0
  }));

  const monthsList = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const currentYearSalesArray = Array(12).fill(0);
  const currentQtrSales = Array(4).fill(0);
  const prevQtrSales = Array(4).fill(0);

  sales.forEach(s => {
    if (s.date && typeof s.date === 'string') {
      const parts = s.date.split('-');
      if (parts.length >= 2) {
        const y = parts[0];
        const m = parts[1];
        if (y === filterYear && (filterStore === 'All' || s.storeId === filterStore)) {
          const monthIndex = parseInt(m) - 1;
          currentYearSalesArray[monthIndex] += (s.netSales || 0);
          currentQtrSales[Math.floor(monthIndex / 3)] += (s.netSales || 0);
        }
      }
    }
  });

  for (let i = 0; i < 12; i++) {
    const val = prevYearData[(i + 1).toString().padStart(2, '0')] || 0;
    prevQtrSales[Math.floor(i / 3)] += val;
  }

  const handlePrevYearChange = async (monthIndex: number, value: string) => {
    const numValue = parseFloat(value) || 0;
    const prevYear = parseInt(filterYear) - 1;
    const docId = `${filterStore === 'All' ? 'All' : filterStore}_${prevYear}`;
    const monthStr = (monthIndex + 1).toString().padStart(2, '0');
    
    try {
      await setDoc(doc(db, 'annual_targets', docId), {
        [monthStr]: numValue
      }, { merge: true });
      const nextTarget = { ...prevYearData, [monthStr]: numValue };
      setPrevYearData(nextTarget);
      setDocCache('annual_targets', docId, nextTarget);
    } catch (e) {
      console.error(e);
      alert('Failed to update previous year data.');
    }
  };

  if (loading) return <div className="p-8 text-center text-slate-500 font-medium">Loading sales data...</div>;

  return (
    <div className="space-y-6">
      {dbError && (
        <div className="bg-amber-50 border-l-4 border-amber-500 p-4 rounded-r-xl shadow-sm flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
          <div>
            <h3 className="font-bold text-amber-800 text-sm">Database Sync Status</h3>
            <p className="text-xs text-amber-700 mt-1 font-mono break-all">{dbError}</p>
          </div>
        </div>
      )}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <h1 className="text-2xl font-bold text-slate-900 font-display">Sales Management</h1>
        <div className="flex flex-wrap items-center gap-3">
          <button onClick={() => { ['sales', 'sales_apps', 'stores', 'annual_targets'].forEach(invalidateCollectionCache); setLoading(true); setRefreshKey(value => value + 1); }} className="btn-secondary py-1.5 px-3">Refresh</button>
          {user?.role === 'admin' && (
            <select 
              className="input-field py-1.5 w-auto"
              value={filterStore}
              onChange={(e) => setFilterStore(e.target.value)}
            >
              <option value="All">All Stores</option>
              {stores.map(s => <option key={s.id} value={s.name}>{s.name}</option>)}
            </select>
          )}
          <input 
            type="date" 
            className="input-field py-1.5 w-auto"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
          />
          <span className="text-slate-500 font-medium text-sm">to</span>
          <input 
            type="date" 
            className="input-field py-1.5 w-auto"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
          />
          
          <div className="flex gap-2 border-l border-slate-200 pl-3 ml-1">
            <button onClick={() => setIsReportModalOpen(true)} className="btn-secondary py-1.5 px-3 whitespace-nowrap" title="Date to Date Report">
              <CalendarRange className="w-4 h-4 mr-2 text-indigo-500" /> <span className="hidden sm:inline">Monthly Report</span>
            </button>
            <button onClick={handleExportPDF} className="btn-secondary py-1.5 px-3" title="Export PDF">
              <Download className="w-4 h-4 text-red-500" />
            </button>
            <button onClick={handleExportExcel} className="btn-secondary py-1.5 px-3" title="Export Excel">
              <FileSpreadsheet className="w-4 h-4 text-emerald-500" />
            </button>
          </div>

          <button 
            onClick={() => {
              setFormData(initialFormState);
              if (user?.role === 'store') {
                setFormData(prev => ({ ...prev, storeId: user.username }));
              }
              setEditingId(null);
              setIsModalOpen(true);
            }}
            className="btn-primary whitespace-nowrap"
          >
            <PlusCircle className="w-4 h-4 mr-2" /> Add Sales
          </button>
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        <div className="card p-5 flex items-center transition-all hover:shadow-md">
          <div className="p-3 rounded-xl bg-blue-50 text-blue-600 mr-4">
            <DollarSign className="w-6 h-6" />
          </div>
          <div>
            <p className="text-sm font-medium text-slate-500">Total Sales</p>
            <p className="text-xl font-bold text-slate-900 font-display mt-0.5">{formatCurrency(totalSalesAmount)} SAR</p>
          </div>
        </div>
        <div className="card p-5 flex items-center transition-all hover:shadow-md">
          <div className="p-3 rounded-xl bg-indigo-50 text-indigo-600 mr-4">
            <TrendingUp className="w-6 h-6" />
          </div>
          <div>
            <p className="text-sm font-medium text-slate-500">Net Sales</p>
            <p className="text-xl font-bold text-slate-900 font-display mt-0.5">{formatCurrency(totalNetSalesAmount)} SAR</p>
          </div>
        </div>
        <div className="card p-5 flex items-center transition-all hover:shadow-md">
          <div className="p-3 rounded-xl bg-emerald-50 text-emerald-600 mr-4">
            <CreditCard className="w-6 h-6" />
          </div>
          <div>
            <p className="text-sm font-medium text-slate-500">Total ATMs</p>
            <p className="text-xl font-bold text-slate-900 font-display mt-0.5">{formatCurrency(totalAtmsAmount)} SAR</p>
          </div>
        </div>
        <div className="card p-5 flex items-center transition-all hover:shadow-md">
          <div className="p-3 rounded-xl bg-purple-50 text-purple-600 mr-4">
            <Smartphone className="w-6 h-6" />
          </div>
          <div>
            <p className="text-sm font-medium text-slate-500">Total Apps</p>
            <p className="text-xl font-bold text-slate-900 font-display mt-0.5">{formatCurrency(totalAppsAmount)} SAR</p>
          </div>
        </div>
        {activeApps.map(app => {
          const colorClasses = getAppColorClasses(app.color);
          const totalVal = appTotals[app.key] || 0;
          return (
            <div key={app.id} className="card p-5 flex items-center transition-all hover:shadow-md">
              <div className={`p-3 rounded-xl mr-4 ${colorClasses.bgLight} ${colorClasses.text} border ${colorClasses.border}`}>
                {renderAppIcon(app.icon, 'w-6 h-6')}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-500 truncate">{app.name}</p>
                <p className="text-xl font-bold text-slate-900 font-display mt-0.5">{formatCurrency(totalVal)} SAR</p>
              </div>
            </div>
          );
        })}
        <div className="card p-5 flex flex-col transition-all bg-gradient-to-br from-red-500 to-orange-500 shadow-md shadow-red-500/20 border-0 hover:-translate-y-0.5 sm:col-span-2 lg:col-span-3">
          <div className="flex items-center mb-3">
            <div className="p-3 rounded-xl bg-white/20 text-white mr-4 backdrop-blur-sm shadow-inner shrink-0">
              <TrendingUp className="w-6 h-6" />
            </div>
            <div>
              <p className="text-sm font-medium text-orange-100">Final Cash</p>
              <p className="text-2xl font-bold text-white font-display mt-0.5">{formatCurrency(totalCashAmount)} SAR</p>
            </div>
          </div>
          <div className="mt-auto pt-3 border-t border-white/20 flex justify-between items-center text-sm">
             <div className="text-left leading-tight">
                <p className="text-orange-200 text-xs">Cash Sales Of Day</p>
                <p className="font-semibold text-white mt-0.5">{formatCurrency(totalCashSalesOfDayAmount)}</p>
             </div>
             <div className="text-center leading-tight">
                <p className="text-orange-200 text-xs text-center">Used</p>
                <p className="font-semibold text-white mt-0.5">{formatCurrency(totalUsedAmount)}</p>
             </div>
             <div className="text-right leading-tight">
                <p className="text-orange-200 text-xs text-right">Remaining</p>
                <p className="font-semibold text-white mt-0.5">{formatCurrency(totalCashAmount)}</p>
             </div>
          </div>
        </div>
      </div>

      {/* Yearly Comparison */}
      <div className="card p-6 overflow-x-auto">
        <div className="flex justify-between items-center mb-6 min-w-[800px]">
          <h3 className="text-lg font-semibold text-slate-800 font-display">
            Year-over-Year Comparison <span className="text-sm font-normal text-slate-500 ml-2">(Net Sales)</span>
          </h3>
          <span className="text-xs text-slate-500 bg-slate-100 px-2 py-1 rounded">Click cells in {parseInt(filterYear) - 1} row to input target/past sales</span>
        </div>
        
        <div className="mb-8 min-w-[800px]">
          <table className="w-full text-xs sm:text-sm text-right border-collapse border border-slate-200">
            <thead>
              <tr className="bg-slate-800 text-white">
                <th className="border border-slate-700 p-2 text-center w-20">Yr. / Month</th>
                {monthsList.map(m => (
                  <th key={m} className="border border-slate-700 p-2 w-20 text-center">{m}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="border border-slate-200 p-2 font-bold bg-slate-100 text-center">{filterYear}</td>
                {currentYearSalesArray.map((val, i) => (
                  <td key={i} className="border border-slate-200 p-2 font-medium">{val === 0 ? '' : val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                ))}
              </tr>
              <tr>
                <td className="border border-slate-200 p-2 font-bold bg-slate-100 text-center">{parseInt(filterYear) - 1}</td>
                {monthsList.map((_, i) => {
                  const val = prevYearData[(i + 1).toString().padStart(2, '0')] || 0;
                  return (
                    <td key={i} className="border border-slate-200 p-0">
                      <PrevYearInput 
                        initialValue={val} 
                        onSave={(newValue) => handlePrevYearChange(i, newValue)} 
                      />
                    </td>
                  );
                })}
              </tr>
              <tr className="bg-slate-50">
                <td className="border border-slate-200 p-2 font-bold text-center">DIFF.</td>
                {currentYearSalesArray.map((current, i) => {
                  const prev = prevYearData[(i + 1).toString().padStart(2, '0')] || 0;
                  const diff = prev === 0 && current === 0 ? 0 : current - prev;
                  return (
                    <td key={i} className={`border border-slate-200 p-2 font-medium ${diff > 0 ? 'text-emerald-600' : diff < 0 ? 'text-red-600' : 'text-slate-600'}`}>
                      {diff === 0 ? '0' : diff.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                  );
                })}
              </tr>
              <tr className="bg-slate-50">
                <td className="border border-slate-200 p-2 font-bold text-center">% DIFF.</td>
                {currentYearSalesArray.map((current, i) => {
                  const prev = prevYearData[(i + 1).toString().padStart(2, '0')] || 0;
                  const percent = prev > 0 ? ((current - prev) / prev) * 100 : (current > 0 ? 100 : 0);
                  const displayStr = (prev === 0 && current === 0) ? 'N/A' : `${percent.toFixed(2)}%`;
                  return (
                    <td key={i} className={`border border-slate-200 p-2 font-medium ${percent > 0 && prev !== 0 ? 'text-emerald-600' : percent < 0 ? 'text-red-600' : 'text-slate-600'}`}>
                      {displayStr}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td className="border border-slate-200 p-2 font-bold bg-slate-100 text-center">{filterYear} Avg/Day</td>
                {currentYearSalesArray.map((val, i) => {
                  const daysInMonth = new Date(parseInt(filterYear), i + 1, 0).getDate();
                  const avg = val / daysInMonth;
                  return (
                    <td key={`avg-${i}`} className="border border-slate-200 p-2 font-medium text-slate-500 text-[11px] sm:text-xs">
                      {val === 0 ? '' : avg.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td className="border border-slate-200 p-2 font-bold bg-slate-100 text-center">{parseInt(filterYear) - 1} Avg/Day</td>
                {monthsList.map((_, i) => {
                  const val = prevYearData[(i + 1).toString().padStart(2, '0')] || 0;
                  const daysInMonth = new Date(parseInt(filterYear) - 1, i + 1, 0).getDate();
                  const avg = val / daysInMonth;
                  return (
                    <td key={`avg-prev-${i}`} className="border border-slate-200 p-2 font-medium text-slate-500 text-[11px] sm:text-xs">
                      {val === 0 ? '' : avg.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                  );
                })}
              </tr>
            </tbody>
          </table>
        </div>

        <div className="min-w-[400px] w-full max-w-2xl">
          <h4 className="text-md font-semibold text-slate-800 mb-3">
            Quarterly Comparison <span className="text-xs font-normal text-slate-500 ml-1">(Net Sales)</span>
          </h4>
          <table className="w-full text-sm text-right border-collapse border border-slate-200">
            <thead>
              <tr className="bg-slate-800 text-white">
                <th className="border border-slate-700 p-2 text-center w-32">Quarter</th>
                <th className="border border-slate-700 p-2 text-center">{filterYear} Total</th>
                <th className="border border-slate-700 p-2 text-center">{parseInt(filterYear) - 1} Total</th>
                <th className="border border-slate-700 p-2 text-center">% Change</th>
              </tr>
            </thead>
            <tbody>
              {[1, 2, 3, 4].map((qtr, i) => {
                const current = currentQtrSales[i];
                const prev = prevQtrSales[i];
                const percent = prev > 0 ? ((current - prev) / prev) * 100 : (current > 0 ? 100 : 0);
                const displayStr = (prev === 0 && current === 0) ? 'N/A' : `${percent.toFixed(2)}%`;
                return (
                  <tr key={qtr}>
                    <td className="border border-slate-200 p-2 font-bold bg-slate-100 text-center">{qtr}{qtr === 1 ? 'st' : qtr === 2 ? 'nd' : qtr === 3 ? 'rd' : 'th'} QTR</td>
                    <td className="border border-slate-200 p-2 font-medium bg-white">{current === 0 ? '0' : current.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="border border-slate-200 p-2 font-medium bg-white">{prev === 0 ? '0' : prev.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className={`border border-slate-200 p-2 font-bold bg-slate-50 ${percent > 0 && prev !== 0 ? 'text-emerald-600' : percent < 0 ? 'text-red-600' : 'text-slate-600'}`}>{displayStr}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Table */}
      <div className="card">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200">
            <thead>
              <tr>
                <th className="table-header">Store</th>
                <th className="table-header">Date</th>
                <th className="table-header text-right">Net Sales</th>
                <th className="table-header text-right">Total After Tax</th>
                <th className="table-header text-right">Final Cash</th>
                <th className="table-header text-center">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {filteredSales.length === 0 ? (
                <tr><td colSpan={6} className="px-6 py-8 text-center text-sm text-slate-500">No sales records found for the selected period.</td></tr>
              ) : (
                filteredSales.map((sale) => (
                  <tr key={sale.id} className="hover:bg-slate-50 transition-colors">
                    <td className="table-cell font-medium">{sale.storeId}</td>
                    <td className="table-cell text-slate-500">{sale.date}</td>
                    <td className="table-cell text-right">{formatCurrency(sale.netSales)}</td>
                    <td className="table-cell text-right font-medium text-slate-900">{formatCurrency(sale.totalAfterTax)}</td>
                    <td className="table-cell text-right font-medium text-emerald-600">{formatCurrency(sale.finalCashSales)}</td>
                    <td className="table-cell text-center">
                      <div className="flex justify-center gap-3">
                        <button onClick={() => handlePrintSingleSale(sale)} className="text-indigo-500 hover:text-indigo-700 transition-colors" title="Print/Export PDF"><Printer className="w-4 h-4" /></button>
                        <button onClick={() => handleEdit(sale)} className="text-brand-600 hover:text-brand-900 transition-colors" title="Edit"><Edit className="w-4 h-4" /></button>
                        <button onClick={() => handleDelete(sale.id)} className="text-red-500 hover:text-red-700 transition-colors" title="Delete"><Trash2 className="w-4 h-4" /></button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl my-8 transform transition-all">
            <div className="flex justify-between items-center p-6 border-b border-slate-100">
              <h2 className="text-xl font-bold text-slate-900 font-display">{editingId ? 'Edit Sales Record' : 'Add New Sales Record'}</h2>
              <button onClick={() => setIsModalOpen(false)} className="text-slate-400 hover:text-slate-600 transition-colors p-1 rounded-full hover:bg-slate-100">
                <X className="w-5 h-5" />
              </button>
            </div>
            
            <form onSubmit={handleSave} className="p-6 space-y-8 max-h-[75vh] overflow-y-auto">
              {/* Row 1 */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div>
                  <label className="label-text">Store <span className="text-red-500">*</span></label>
                  <select 
                    required
                    disabled={user?.role === 'store'}
                    className="input-field"
                    value={formData.storeId}
                    onChange={e => setFormData({...formData, storeId: e.target.value})}
                  >
                    <option value="">Choose Store...</option>
                    {stores.map(s => <option key={s.id} value={s.name}>{s.name}</option>)}
                    {user?.role === 'store' && !stores.find(s => s.name === user.username) && (
                      <option value={user.username}>{user.username}</option>
                    )}
                  </select>
                </div>
                <div>
                  <label className="label-text">Sale Date <span className="text-red-500">*</span></label>
                  <input 
                    type="date" required
                    className="input-field"
                    value={formData.date}
                    onChange={e => setFormData({...formData, date: e.target.value})}
                  />
                </div>
              </div>

              {/* Sales Section */}
              <div className="bg-slate-50 p-5 rounded-xl border border-slate-100">
                <h3 className="text-sm font-bold text-slate-800 mb-4 uppercase tracking-wider">Sales</h3>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
                  <div>
                    <label className="label-text">Net Sales</label>
                    <input type="number" step="0.01" className="input-field" value={formData.netSales} onChange={e => setFormData({...formData, netSales: e.target.value})} />
                  </div>
                  <div>
                    <label className="label-text">Tax (15%)</label>
                    <input type="text" readOnly className="input-field bg-slate-100 text-slate-500 border-transparent font-medium" value={tax.toFixed(2)} />
                  </div>
                  <div>
                    <label className="label-text">Total After Tax</label>
                    <input type="text" readOnly className="input-field bg-brand-50 text-brand-700 border-brand-100 font-bold" value={totalAfterTax.toFixed(2)} />
                  </div>
                </div>
              </div>

              {/* ATMs Section */}
              <div className="bg-slate-50 p-5 rounded-xl border border-slate-100">
                <h3 className="text-sm font-bold text-slate-800 mb-4 uppercase tracking-wider">ATMs</h3>
                <div className="grid grid-cols-1 md:grid-cols-4 gap-5">
                  <div>
                    <label className="label-text">Mastercard</label>
                    <input type="number" step="0.01" className="input-field" value={formData.mastercard} onChange={e => setFormData({...formData, mastercard: e.target.value})} />
                  </div>
                  <div>
                    <label className="label-text">Span</label>
                    <input type="number" step="0.01" className="input-field" value={formData.span} onChange={e => setFormData({...formData, span: e.target.value})} />
                  </div>
                  <div>
                    <label className="label-text">Visa</label>
                    <input type="number" step="0.01" className="input-field" value={formData.visa} onChange={e => setFormData({...formData, visa: e.target.value})} />
                  </div>
                  <div>
                    <label className="label-text">Total ATMs</label>
                    <input type="text" readOnly className="input-field bg-slate-100 text-slate-500 border-transparent font-medium" value={totalAtms.toFixed(2)} />
                  </div>
                </div>
              </div>

              {/* Apps Section */}
              <div className="bg-slate-50 p-5 rounded-xl border border-slate-100">
                <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-bold text-slate-800 uppercase tracking-wider">Delivery & Online Apps</h3>
                    {user?.role === 'admin' && (
                      <Link 
                        to="/settings?tab=apps" 
                        className="text-xs text-amber-600 hover:text-amber-800 flex items-center gap-1 font-medium underline underline-offset-2 ml-1"
                        title="Manage active/hidden/disabled apps in Settings (Admin only)"
                      >
                        <SettingsIcon className="w-3 h-3" />
                        <span>Manage Apps</span>
                      </Link>
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Total Apps</label>
                    <div className="text-sm font-bold text-brand-700 bg-brand-50 px-3 py-1.5 rounded-lg border border-brand-100">
                      {totalApps.toFixed(2)}
                    </div>
                  </div>
                </div>
                
                {/* Active Apps Entry Fields */}
                {activeApps.length === 0 ? (
                  <div className="p-4 bg-white rounded-xl border border-slate-200 text-center text-xs text-slate-500">
                    No active delivery apps found.{user?.role === 'admin' ? (
                      <> You can configure and activate apps in <Link to="/settings?tab=apps" className="text-brand-600 underline font-medium">Settings</Link>.</>
                    ) : (
                      ' Please contact an administrator to configure active apps.'
                    )}
                  </div>
                ) : (
                  <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-xs grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                    {activeApps.map(app => {
                      const colorClasses = getAppColorClasses(app.color);
                      return (
                        <div key={app.id}>
                          <label className="label-text flex items-center gap-1.5 min-w-0">
                            <span className={colorClasses.text}>{renderAppIcon(app.icon, 'w-3.5 h-3.5 shrink-0')}</span>
                            <span className="truncate">{app.name}</span>
                          </label>
                          <input 
                            type="number" 
                            step="0.01" 
                            placeholder="0.00"
                            className="input-field" 
                            value={appValues[app.key] || ''} 
                            onChange={e => setAppValues({ ...appValues, [app.key]: e.target.value })} 
                          />
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Historical Apps preserved from past record */}
                {historicalAppsWithValues.length > 0 && (
                  <div className="mt-4 p-4 bg-amber-50/70 border border-amber-200/80 rounded-xl space-y-3">
                    <div className="flex items-center gap-2 text-xs font-semibold text-amber-800">
                      <EyeOff className="w-4 h-4 text-amber-600" />
                      <span>Historical / Inactive Apps Recorded in This Entry</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                      {historicalAppsWithValues.map(app => (
                        <div key={app.id}>
                          <label className="label-text flex items-center gap-1.5 text-amber-900">
                            {renderAppIcon(app.icon, 'w-3.5 h-3.5 text-amber-600')}
                            <span className="truncate">{app.name} ({app.status})</span>
                          </label>
                          <input 
                            type="number" 
                            step="0.01" 
                            placeholder="0.00"
                            className="input-field bg-white" 
                            value={appValues[app.key] || ''} 
                            onChange={e => setAppValues({ ...appValues, [app.key]: e.target.value })} 
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Fees & Petty Cash Row */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="bg-slate-50 p-5 rounded-xl border border-slate-100">
                  <h3 className="text-sm font-bold text-slate-800 mb-4 uppercase tracking-wider">Fees</h3>
                  <div className="space-y-4">
                    <div className="flex justify-between items-center">
                      <label className="label-text mb-0">Royalty Fee (8%)</label>
                      <span className="font-medium text-slate-700">{royaltyFee.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between items-center">
                      <label className="label-text mb-0">Marketing (4.5%)</label>
                      <span className="font-medium text-slate-700">{marketingFee.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between items-center pt-2 border-t border-slate-200">
                      <label className="label-text mb-0 font-bold">Total Fees</label>
                      <span className="font-bold text-slate-900">{totalFees.toFixed(2)}</span>
                    </div>
                  </div>
                </div>

                <div className="bg-slate-50 p-5 rounded-xl border border-slate-100">
                  <h3 className="text-sm font-bold text-slate-800 mb-4 uppercase tracking-wider">Petty Cash & Other</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="label-text">Advance</label>
                      <input type="number" step="0.01" className="input-field" value={formData.advance} onChange={e => setFormData({...formData, advance: e.target.value})} />
                    </div>
                    <div>
                      <label className="label-text">Used</label>
                      <input type="number" step="0.01" className="input-field" value={formData.used} onChange={e => setFormData({...formData, used: e.target.value})} />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="label-text">Bank Receive</label>
                      <input type="number" step="0.01" className="input-field" value={formData.bankReceive} onChange={e => setFormData({...formData, bankReceive: e.target.value})} />
                    </div>
                  </div>
                </div>
              </div>

              {/* Cash Sales Section */}
              <div className="bg-emerald-50 p-6 rounded-xl border border-emerald-100">
                <h3 className="text-sm font-bold text-emerald-800 mb-4 uppercase tracking-wider">Final Calculation</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div>
                    <label className="label-text text-emerald-700">Cash Sales Of Day</label>
                    <input type="text" readOnly className="input-field bg-white/50 border-emerald-200 text-emerald-800 font-medium" value={cashSalesOfDay.toFixed(2)} />
                  </div>
                  <div>
                    <label className="label-text text-emerald-800 font-bold">Final Cash Sales</label>
                    <input type="text" readOnly className="input-field bg-emerald-600 text-white border-transparent font-bold text-lg" value={finalCashSales.toFixed(2)} />
                  </div>
                </div>
              </div>

              {/* Notes Section */}
              <div>
                <label className="label-text">Notes</label>
                <textarea 
                  className="input-field" 
                  rows={3}
                  value={formData.notes}
                  onChange={e => setFormData({...formData, notes: e.target.value})}
                  placeholder="Any additional notes or comments..."
                ></textarea>
              </div>

              <div className="flex justify-end gap-3 pt-6 border-t border-slate-100">
                <button type="button" onClick={() => setIsModalOpen(false)} className="btn-secondary">
                  Cancel
                </button>
                <button type="submit" className="btn-primary">
                  {editingId ? 'Update Record' : 'Save Record'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Date-to-Date Report Modal */}
      {isReportModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6">
            <div className="flex justify-between items-center mb-6">
              <h2 className="text-xl font-bold text-slate-900 font-display">Monthly Sales Report</h2>
              <button onClick={() => setIsReportModalOpen(false)} className="text-slate-400 hover:text-slate-600 transition-colors p-1 rounded-full hover:bg-slate-100">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="space-y-5">
              <p className="text-sm text-slate-500">Select a date range to generate a comprehensive PDF report for the selected store(s).</p>
              
              {reportError && (
                <div className="bg-red-50 text-red-600 p-3 rounded-lg text-sm font-medium border border-red-100">
                  {reportError}
                </div>
              )}

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="label-text">Start Date</label>
                  <input type="date" className="input-field" value={reportStartDate} onChange={e => setReportStartDate(e.target.value)} />
                </div>
                <div>
                  <label className="label-text">End Date</label>
                  <input type="date" className="input-field" value={reportEndDate} onChange={e => setReportEndDate(e.target.value)} />
                </div>
              </div>
              <div className="pt-4 flex gap-3">
                <button onClick={() => setIsReportModalOpen(false)} className="btn-secondary flex-1 justify-center">Cancel</button>
                <button onClick={handleExportDateRangeReport} className="btn-primary flex-1 justify-center bg-indigo-600 hover:bg-indigo-700">
                  <Download className="w-4 h-4 mr-2" /> Export PDF
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
