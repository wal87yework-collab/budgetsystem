import React, { useState, useEffect } from 'react';
import { where, doc, writeBatch } from 'firebase/firestore';
import { fetchCollection, invalidateCollectionCache, upsertCachedRows } from '../lib/firestoreCache';
import { db } from '../lib/firebase';
import { useAuth } from '../contexts/AuthContext';
import { CalendarDays, Save, Download, FileSpreadsheet, CheckCircle2, X } from 'lucide-react';
import { exportToPDF, exportToExcel } from '../lib/exportUtils';

const matchesScheduleSubkey = (subkey: string, row: any) => {
  const expectedPeriod = `${row.year}-${row.month}`;
  return subkey === `all:${expectedPeriod}` || subkey === `store:${row.storeId}:${expectedPeriod}`;
};

export default function Schedule() {
  const { user } = useAuth();
  const today = new Date();
  const [month, setMonth] = useState((today.getMonth() + 1).toString().padStart(2, '0'));
  const [year, setYear] = useState(today.getFullYear().toString());
  
  const [staffList, setStaffList] = useState<any[]>([]);
  const [stores, setStores] = useState<any[]>([]);
  const [filterStore, setFilterStore] = useState('All');
  
  // schedules state: { staffId: { day: { status: 'AM', hours: '2.5' } } }
  const [schedules, setSchedules] = useState<Record<string, Record<string, { status: string, hours?: string }>>>({});
  const [prevSchedules, setPrevSchedules] = useState<Record<string, Record<string, { status: string, hours?: string }>>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toastMessage, setToastMessage] = useState<{title: string, type: 'success' | 'error'} | null>(null);
  
  const showToast = (title: string, type: 'success' | 'error' = 'success') => {
    setToastMessage({ title, type });
    setTimeout(() => setToastMessage(null), 3000);
  };

  const dirtyStaffRef = React.useRef<Set<string>>(new Set());
  const saveTimeoutRef = React.useRef<NodeJS.Timeout | null>(null);

  const effectiveStore = user?.role === 'store' ? user.username : filterStore;

  useEffect(() => {
    // Fetch Stores
    let active = true;
    const storeConstraints = user?.role === 'store' ? [where('name', '==', user.username)] : [];
    fetchCollection('stores', storeConstraints, user?.role === 'store' ? `name:${user.username}` : 'all').then(storesData => {
      if (!active) return;
      setStores(storesData);
    });
    return () => { active = false; };
  }, [user, refreshKey]);

  useEffect(() => {
    // Fetch Staff based on effectiveStore
    const constraints = effectiveStore !== 'All' ? [where('storeId', '==', effectiveStore)] : [];
    let active = true;
    fetchCollection('staff', constraints, effectiveStore === 'All' ? 'all' : `store:${effectiveStore}`).then(rows => {
      if (active) setStaffList(rows);
    });
    return () => { active = false; };
  }, [effectiveStore, refreshKey]);

  useEffect(() => {
    // Fetch Schedules for the selected month/year and previous month
    const fetchSchedules = async () => {
      setLoading(true);
      const newSchedules: Record<string, Record<string, { status: string, hours?: string }>> = {};
      const newPrevSchedules: Record<string, Record<string, { status: string, hours?: string }>> = {};
      
      let prevMonthNum = parseInt(month) - 1;
      let prevYearNum = parseInt(year);
      if (prevMonthNum === 0) {
        prevMonthNum = 12;
        prevYearNum -= 1;
      }
      const prevMonthStr = prevMonthNum.toString().padStart(2, '0');
      const prevYearStr = prevYearNum.toString();

      try {
        const scope = effectiveStore !== 'All' ? [where('storeId', '==', effectiveStore)] : [];
        const scopeKey = effectiveStore === 'All' ? 'all' : `store:${effectiveStore}`;
        const [currentRows, prevRows] = await Promise.all([
          fetchCollection(
            'schedules',
            [where('month', '==', month), where('year', '==', year), ...scope],
            `${scopeKey}:${year}-${month}`,
            false,
            {
              limitCount: 1000,
              fallbackConstraints: [where('month', '==', month)],
              clientFilter: (row: any) => row.year === year && (effectiveStore === 'All' || row.storeId === effectiveStore),
            }
          ),
          fetchCollection(
            'schedules',
            [where('month', '==', prevMonthStr), where('year', '==', prevYearStr), ...scope],
            `${scopeKey}:${prevYearStr}-${prevMonthStr}`,
            false,
            {
              limitCount: 1000,
              fallbackConstraints: [where('month', '==', prevMonthStr)],
              clientFilter: (row: any) => row.year === prevYearStr && (effectiveStore === 'All' || row.storeId === effectiveStore),
            }
          )
        ]);

        currentRows.forEach(data => {
          if (data.staffId) {
            newSchedules[data.staffId] = data.days || {};
          }
        });

        prevRows.forEach(data => {
          if (data.staffId) {
            newPrevSchedules[data.staffId] = data.days || {};
          }
        });
      } catch (error) {
        console.error("Error fetching schedules:", error);
      }
      
      setSchedules(newSchedules);
      setPrevSchedules(newPrevSchedules);
      setLoading(false);
    };

    if (staffList.length > 0) {
      fetchSchedules();
    } else {
      setSchedules({});
      setPrevSchedules({});
      setLoading(false);
    }
  }, [staffList, month, year, effectiveStore, refreshKey]);

  const [dirty, setDirty] = useState(false);

  const saveStaffSchedules = async (staffIdsToSave: string[], showSuccessAlert = false) => {
    if (staffIdsToSave.length === 0) {
      if (showSuccessAlert) showToast('All changes are already saved!', 'success');
      return;
    }
    
    setSaving(true);
    try {
      const savedRows: any[] = [];
      const CHUNK_SIZE = 450;
      for (let i = 0; i < staffIdsToSave.length; i += CHUNK_SIZE) {
        const chunk = staffIdsToSave.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);
        let ops = 0;
        for (const staffId of chunk) {
          const staff = staffList.find(s => s.id === staffId);
          if (!staff) continue;
          const docId = `schedule_${staffId}_${year}_${month}`;
          const staffSchedule = schedules[staffId] || {};
          const payload = {
            staffId: staff.id,
            storeId: staff.storeId,
            month,
            year,
            days: staffSchedule,
            updatedAt: new Date().toISOString()
          };
          batch.set(doc(db, 'schedules', docId), payload);
          savedRows.push({ id: docId, ...payload });
          ops += 1;
        }
        if (ops > 0) {
          await batch.commit();
        }
      }
      upsertCachedRows('schedules', savedRows, matchesScheduleSubkey);
      if (showSuccessAlert) {
        showToast('Schedule saved successfully!', 'success');
      }
    } catch (error) {
      console.error("Error saving schedule:", error);
      if (showSuccessAlert) {
        showToast('Failed to save schedule.', 'error');
      }
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (dirty) {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = setTimeout(() => {
        const dirtyIds = Array.from(dirtyStaffRef.current) as string[];
        dirtyStaffRef.current.clear();
        saveStaffSchedules(dirtyIds, false);
        setDirty(false);
      }, 1500);
    }
    return () => {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    };
  }, [schedules, dirty]);

  const handleCellChange = (staffId: string, day: number, field: 'status' | 'hours', value: string) => {
    dirtyStaffRef.current.add(staffId);
    setDirty(true);
    setSchedules(prev => {
      const staffSchedule = prev[staffId] || {};
      const dayData = staffSchedule[day.toString()] || { status: '-' };
      
      return {
        ...prev,
        [staffId]: {
          ...staffSchedule,
          [day.toString()]: {
            ...dayData,
            [field]: value
          }
        }
      };
    });
  };

  const handleSave = async () => {
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    const dirtyIds = Array.from(dirtyStaffRef.current) as string[];
    dirtyStaffRef.current.clear();
    setDirty(false);
    await saveStaffSchedules(dirtyIds, true);
  };

  const daysInMonth = new Date(parseInt(year), parseInt(month), 0).getDate();
  const days = Array.from({ length: daysInMonth }, (_, i) => i + 1);

  const calculateTotalOvertime = (staffId: string) => {
    const currentSchedule = schedules[staffId] || {};
    const prevSchedule = prevSchedules[staffId] || {};
    let total = 0;
    
    // Previous month: 25th to end of month
    Object.entries(prevSchedule).forEach(([dayStr, day]: [string, any]) => {
      const dayNum = parseInt(dayStr);
      if (dayNum >= 25 && day.status === 'OverTime' && day.hours) {
        total += parseFloat(day.hours) || 0;
      }
    });

    // Current month: 1st to 25th
    Object.entries(currentSchedule).forEach(([dayStr, day]: [string, any]) => {
      const dayNum = parseInt(dayStr);
      if (dayNum <= 25 && day.status === 'OverTime' && day.hours) {
        total += parseFloat(day.hours) || 0;
      }
    });

    return total;
  };

  const getReportDateRange = () => {
    let prevMonthNum = parseInt(month) - 1;
    let prevYearNum = parseInt(year);
    if (prevMonthNum === 0) {
      prevMonthNum = 12;
      prevYearNum -= 1;
    }
    const prevMonthStr = prevMonthNum.toString().padStart(2, '0');
    return {
      start: `25/${prevMonthStr}/${prevYearNum}`,
      end: `25/${month}/${year}`
    };
  };

  const handleExportPDF = () => {
    const { start, end } = getReportDateRange();
    const columns = ['Staff Name', 'Store', 'Total Overtime (Hours)'];
    const data = staffList.map(s => {
      const ot = calculateTotalOvertime(s.id);
      return [s.name, s.storeId, ot > 0 ? ot.toFixed(1) : '0'];
    });
    const storeNameText = user?.role === 'store' ? user.username : (filterStore === 'All' ? 'All Stores' : filterStore);
    exportToPDF(`Overtime Summary`, columns, data, 'portrait', `Store: ${storeNameText} | Date Range: ${start} to ${end}`);
  };

  const handleExportExcel = () => {
    const { start, end } = getReportDateRange();
    const data = staffList.map(s => {
      const ot = calculateTotalOvertime(s.id);
      return {
        'Staff Name': s.name,
        'Store': s.storeId,
        'Total Overtime (Hours)': ot > 0 ? ot.toFixed(1) : '0'
      };
    });
    exportToExcel(`Overtime Summary ${start} To ${end}`, data);
  };

  const handleExportSchedulePDF = () => {
    const { start, end } = getReportDateRange();
    
    let prevMonthNum = parseInt(month) - 1;
    let prevYearNum = parseInt(year);
    if (prevMonthNum === 0) {
      prevMonthNum = 12;
      prevYearNum -= 1;
    }
    const daysInPrevMonth = new Date(prevYearNum, prevMonthNum, 0).getDate();
    
    const exportColumns = ['Staff Name', 'Store'];
    const exportDays: { day: number, isPrev: boolean }[] = [];
    
    for (let d = 25; d <= daysInPrevMonth; d++) {
      exportColumns.push(`${d}/${prevMonthNum}`);
      exportDays.push({ day: d, isPrev: true });
    }
    for (let d = 1; d <= 25; d++) {
      exportColumns.push(`${d}/${parseInt(month)}`);
      exportDays.push({ day: d, isPrev: false });
    }

    const data = staffList.map(s => {
      const row = [s.name, s.storeId];
      const currentSchedule = schedules[s.id] || {};
      const prevSchedule = prevSchedules[s.id] || {};
      
      exportDays.forEach(({ day, isPrev }) => {
        const cellData = isPrev ? prevSchedule[day.toString()] : currentSchedule[day.toString()];
        let cellText = cellData?.status || '-';
        if (cellData?.status === 'OverTime' && cellData?.hours) {
          cellText += ` (${cellData.hours}h)`;
        }
        row.push(cellText);
      });
      return row;
    });

    const storeNameText = user?.role === 'store' ? user.username : (filterStore === 'All' ? 'All Stores' : filterStore);
    exportToPDF(`Staff Schedule`, exportColumns, data, 'landscape', `Store: ${storeNameText} | Date Range: ${start} to ${end}`);
  };

  const handleExportScheduleExcel = () => {
    const { start, end } = getReportDateRange();
    
    let prevMonthNum = parseInt(month) - 1;
    let prevYearNum = parseInt(year);
    if (prevMonthNum === 0) {
      prevMonthNum = 12;
      prevYearNum -= 1;
    }
    const daysInPrevMonth = new Date(prevYearNum, prevMonthNum, 0).getDate();
    
    const exportDays: { day: number, isPrev: boolean, label: string }[] = [];
    
    for (let d = 25; d <= daysInPrevMonth; d++) {
      exportDays.push({ day: d, isPrev: true, label: `${d}/${prevMonthNum}` });
    }
    for (let d = 1; d <= 25; d++) {
      exportDays.push({ day: d, isPrev: false, label: `${d}/${parseInt(month)}` });
    }

    const data = staffList.map(s => {
      const row: any = {
        'Staff Name': s.name,
        'Store': s.storeId
      };
      const currentSchedule = schedules[s.id] || {};
      const prevSchedule = prevSchedules[s.id] || {};
      
      exportDays.forEach(({ day, isPrev, label }) => {
        const cellData = isPrev ? prevSchedule[day.toString()] : currentSchedule[day.toString()];
        let cellText = cellData?.status || '-';
        if (cellData?.status === 'OverTime' && cellData?.hours) {
          cellText += ` (${cellData.hours}h)`;
        }
        row[label] = cellText;
      });
      return row;
    });

    exportToExcel(`Staff Schedule ${start} To ${end}`, data);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-bold text-slate-900 font-display">Staff Schedule</h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button onClick={() => { invalidateCollectionCache('staff'); invalidateCollectionCache('stores'); invalidateCollectionCache('schedules'); setLoading(true); setRefreshKey(value => value + 1); }} className="btn-secondary">Refresh</button>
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
          <select 
            className="input-field py-1.5 w-auto"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
          >
            <option value="01">01</option><option value="02">02</option><option value="03">03</option>
            <option value="04">04</option><option value="05">05</option><option value="06">06</option>
            <option value="07">07</option><option value="08">08</option><option value="09">09</option>
            <option value="10">10</option><option value="11">11</option><option value="12">12</option>
          </select>
          <select 
            className="input-field py-1.5 w-auto"
            value={year}
            onChange={(e) => setYear(e.target.value)}
          >
            <option value="2025">2025</option>
            <option value="2026">2026</option>
          </select>
          <button 
            onClick={handleSave}
            disabled={saving || loading}
            className="btn-primary"
          >
            <Save className="w-4 h-4 mr-2" /> {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      </div>

      {/* Monthly Schedule */}
      <div className="card shadow-sm border mt-6">
        <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-slate-50/50 rounded-t-xl">
          <div className="flex items-center gap-2">
            <CalendarDays className="w-5 h-5 text-indigo-500" />
            <h3 className="font-semibold text-slate-800">Monthly Schedule ({month}/{year})</h3>
          </div>
          <div className="flex gap-2">
            <button onClick={handleExportSchedulePDF} className="btn-secondary py-1.5 px-3 text-xs" title="Export PDF">
              <Download className="w-3.5 h-3.5 text-red-500 mr-1.5" /> PDF
            </button>
            <button onClick={handleExportScheduleExcel} className="btn-secondary py-1.5 px-3 text-xs" title="Export Excel">
              <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-500 mr-1.5" /> Excel
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          {loading ? (
            <div className="p-8 text-center text-slate-500 font-medium">Loading schedule...</div>
          ) : staffList.length === 0 ? (
            <div className="p-8 text-center text-slate-500 font-medium">No staff found for the selected store.</div>
          ) : (
            <table className="min-w-full divide-y divide-slate-200 border-b border-slate-200">
              <thead className="bg-white">
                <tr>
                  <th scope="col" className="table-header sticky left-0 bg-white z-10 border-r border-slate-200">Staff Name</th>
                  {days.map(day => {
                    const date = new Date(parseInt(year), parseInt(month) - 1, day);
                    const dayOfWeek = date.getDay();
                    const isWeekend = dayOfWeek === 5 || dayOfWeek === 6; // Friday/Saturday in some regions, adjust if needed
                    return (
                      <th key={day} scope="col" className={`px-2 py-3 text-center text-xs font-bold text-slate-900 min-w-[80px] ${isWeekend ? 'bg-slate-50' : ''}`}>
                        <div className="flex flex-col">
                          <span className="text-slate-500 font-medium">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dayOfWeek]}</span>
                          <span className="text-sm">{day}</span>
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-slate-100">
                {staffList.map((staff) => (
                  <tr key={staff.id} className="hover:bg-slate-50 transition-colors">
                    <td className="px-4 py-3 whitespace-nowrap text-sm font-medium text-slate-900 sticky left-0 bg-white z-10 border-r border-slate-200">
                      <div className="flex flex-col">
                        <span>{staff.name}</span>
                        <span className="text-xs text-slate-500 font-normal">{staff.storeId}</span>
                      </div>
                    </td>
                    {days.map(day => {
                      const date = new Date(parseInt(year), parseInt(month) - 1, day);
                      const isWeekend = date.getDay() === 5 || date.getDay() === 6;
                      const cellData = schedules[staff.id]?.[day.toString()] || { status: '-' };
                      
                      return (
                        <td key={day} className={`px-1 py-1.5 text-center align-top border-x border-slate-100 ${isWeekend ? 'bg-slate-50/80' : ''}`}>
                          <div className="flex flex-col gap-1 items-center justify-start min-h-[46px]">
                            <select 
                              className={`text-[11px] font-medium rounded px-1 min-h-[24px] w-[60px] text-center border-transparent shadow-sm hover:border-slate-300 transition-colors cursor-pointer appearance-none ${
                                cellData.status === 'AM' ? 'bg-blue-50 text-blue-700 hover:bg-blue-100' :
                                cellData.status === 'PM' ? 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100' :
                                cellData.status === 'DayOFF' ? 'bg-slate-200 text-slate-600 hover:bg-slate-300' :
                                cellData.status === 'Cancel' ? 'bg-red-50 text-red-700 hover:bg-red-100' :
                                cellData.status === 'OverTime' ? 'bg-orange-50 text-orange-700 hover:bg-orange-100' :
                                'bg-white text-slate-400 border-slate-200'
                              }`}
                              value={cellData.status}
                              onChange={(e) => handleCellChange(staff.id, day, 'status', e.target.value)}
                            >
                              <option value="-">-</option>
                              <option value="AM">AM</option>
                              <option value="PM">PM</option>
                              <option value="DayOFF">DayOFF</option>
                              <option value="Cancel">Cancel</option>
                              <option value="OverTime">OverTime</option>
                            </select>
                            {cellData.status === 'OverTime' && (
                              <input 
                                type="number" 
                                step="0.5"
                                placeholder="Hrs"
                                className="text-[10px] bg-orange-100/50 text-orange-800 border-orange-200 rounded p-0.5 w-[50px] text-center shadow-sm placeholder:text-orange-300 focus:ring-orange-500 focus:border-orange-500" 
                                value={cellData.hours || ''}
                                onChange={(e) => handleCellChange(staff.id, day, 'hours', e.target.value)}
                              />
                            )}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Overtime Summary */}
      {!loading && staffList.length > 0 && (
        <div className="card shadow-sm border mt-6">
          <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-slate-50/50 rounded-t-xl">
            <div className="flex items-center gap-2">
               <CalendarDays className="w-5 h-5 text-indigo-500" />
               <h3 className="font-semibold text-slate-800">
                 Overtime Summary ({getReportDateRange().start} To {getReportDateRange().end})
               </h3>
            </div>
            <div className="flex gap-2">
              <button onClick={handleExportPDF} className="btn-secondary py-1.5 px-3 text-xs" title="Export PDF">
                <Download className="w-3.5 h-3.5 text-red-500 mr-1.5" /> PDF
              </button>
              <button onClick={handleExportExcel} className="btn-secondary py-1.5 px-3 text-xs" title="Export Excel">
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-500 mr-1.5" /> Excel
              </button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200">
              <thead className="bg-white">
                <tr>
                  <th scope="col" className="table-header">Staff Name</th>
                  <th scope="col" className="table-header">Store</th>
                  <th scope="col" className="table-header text-right">Total Overtime (Hours)</th>
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-slate-100">
                {staffList.map((staff) => {
                  const totalOt = calculateTotalOvertime(staff.id);
                  if (totalOt === 0) return null;
                  return (
                    <tr key={staff.id} className="hover:bg-slate-50 transition-colors">
                      <td className="table-cell font-medium text-slate-900">{staff.name}</td>
                      <td className="table-cell text-slate-500">{staff.storeId}</td>
                      <td className="table-cell text-right font-medium text-brand-600">{totalOt.toFixed(1)}</td>
                    </tr>
                  );
                })}
                {staffList.every(staff => calculateTotalOvertime(staff.id) === 0) && (
                  <tr>
                    <td colSpan={3} className="px-6 py-8 text-center text-sm text-slate-500 font-medium">No overtime recorded for this month.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
      
      {toastMessage && (
        <div className="fixed bottom-4 right-4 bg-slate-800 text-white px-4 py-3 rounded shadow-lg flex items-center gap-2 z-50 animate-in fade-in slide-in-from-bottom-4">
          {toastMessage.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-400" />
          ) : (
            <X className="w-5 h-5 text-red-400" />
          )}
          <span className="font-medium text-sm">{toastMessage.title}</span>
        </div>
      )}
    </div>
  );
}
