import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  FileSpreadsheet,
  ShieldCheck,
  LogOut,
  AlertTriangle,
  Bell,
  Trash2,
  PackageSearch,
  Star,
  Download,
  CheckCircle2,
  Send,
  RotateCcw,
  Lock,
  Unlock,
  Navigation,
  Upload,
  Database,
  Key,
  Activity,
  Radio,
  HardDrive,
  Clock,
} from 'lucide-react';
import { useCommuteSimulation } from '../../context/useCommuteSimulation';
import { MetroSchematicMap } from '../map/MetroSchematicMap';
import { excelService } from '../../services/excelService';
import { HoldToConfirmButton } from '../common/HoldToConfirmButton';
import { ReportListSkeleton } from '../common/Skeleton';

const ENABLE_AREA_SKIPPING = import.meta.env.VITE_ENABLE_AREA_SKIPPING === 'true';

interface ScrutinyApplication {
  id: string;
  studentId: string;
  studentName: string;
  rollNumber: string;
  program: string;
  routeId: string;
  requestType: string;
  title: string;
  reason: string;
  status: 'PENDING' | 'PENDING_SCRUTINY' | 'APPROVED' | 'REJECTED';
}

const PaginationControls: React.FC<{
  totalItems: number;
  page: number;
  pageSize?: number;
  onPageChange: (nextPage: number) => void;
}> = ({ totalItems, page, pageSize = 15, onPageChange }) => {
  if (totalItems <= 0) return null;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.max(1, Math.min(page, totalPages));
  const start = (safePage - 1) * pageSize + 1;
  const end = Math.min(totalItems, safePage * pageSize);

  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2.5 text-[11px] font-semibold text-slate-600 dark:border-[#2E3646] dark:text-slate-300">
      <span>
        Showing <b>{start}</b>–<b>{end}</b> of <b>{totalItems}</b>
      </span>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={safePage <= 1}
          onClick={() => onPageChange(safePage - 1)}
          className="tactile-btn rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-1 font-bold text-slate-700 hover:bg-indigo-50 disabled:opacity-45 dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer disabled:cursor-not-allowed"
        >
          Previous
        </button>
        <span className="px-2 font-mono font-bold text-[#4F46E5] dark:text-cyan-300">
          {safePage} / {totalPages}
        </span>
        <button
          type="button"
          disabled={safePage >= totalPages}
          onClick={() => onPageChange(safePage + 1)}
          className="tactile-btn rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-1 font-bold text-slate-700 hover:bg-indigo-50 disabled:opacity-45 dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer disabled:cursor-not-allowed"
        >
          Next
        </button>
      </div>
    </div>
  );
};

export const AdminDashboard: React.FC = () => {
  const {
    currentUser,
    buses,
    activeBus,
    activeRouteId,
    setActiveRouteId,
    routeOptimizationPlan,
    setClusterOptimizationOverride,
    toggleRoutePlanLock,
    logoutUser,
    downloadMasterExcel,
    pushToast,
    lastAdminEvent,
  } = useCommuteSimulation();

  const activeSampleBuses = buses.filter(
    (b) => b.status === 'ON_ROUTE' || b.status === 'BREAKDOWN_RESCUE_ACTIVE' || b.status === 'REROUTED_SKIP_AREA'
  );
  const metricsSampleBuses = activeSampleBuses.length > 0 ? activeSampleBuses : buses;
  const totalFleetBuses = metricsSampleBuses.length || 1;
  const onTimeBusesCount = metricsSampleBuses.filter((b) => (b.trafficDelayMinutes || 0) <= 5).length;
  const fleetPunctualityPct = Math.round((onTimeBusesCount / totalFleetBuses) * 100);
  const totalDelayMinutes = metricsSampleBuses.reduce((acc, b) => acc + (b.trafficDelayMinutes || 0), 0);
  const avgFleetDelayMin = (totalDelayMinutes / totalFleetBuses).toFixed(1);

  const [adminTab, setAdminTab] = useState<'VERIFY' | 'FLEET' | 'LOGS'>('VERIFY');
  const [applications, setApplications] = useState<ScrutinyApplication[]>([]);
  const [scrutinyLoadingId, setScrutinyLoadingId] = useState<string | null>(null);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);

  // Real-time backend incident queue
  const [incidents, setIncidents] = useState<any[]>([]);
  const [announcements, setAnnouncements] = useState<any[]>([]);
  const [newAnnouncementText, setNewAnnouncementText] = useState('');
  const [newAnnouncementRoute, setNewAnnouncementRoute] = useState('ALL');
  const [isPostingAnnouncement, setIsPostingAnnouncement] = useState(false);

  // Lost and found queue
  const [lostItems, setLostItems] = useState<any[]>([]);

  // Ride feedback
  const [feedbackList, setFeedbackList] = useState<any[]>([]);

  // Bulk Excel Onboarding & Live SQLite Backup State
  const [isImportingRoster, setIsImportingRoster] = useState(false);
  const [bulkImportResult, setBulkImportResult] = useState<{
    createdCount: number;
    skippedExistingCount: number;
    errors: any[];
    credentials: any[];
  } | null>(null);
  const [pendingVerifications, setPendingVerifications] = useState<Array<{
    roll_number: string;
    name: string;
    email: string;
    student_phone: string;
    route_id?: string;
    pickup_stop: string;
    rider_type?: string;
    registered_at: string;
    verification_status: string;
  }>>([]);
  const [verifyRouteChoice, setVerifyRouteChoice] = useState<Record<string, string>>({});
  const [verifyingRoll, setVerifyingRoll] = useState<string | null>(null);
  const [isBackupLoading, setIsBackupLoading] = useState(false);
  const [serverHealth, setServerHealth] = useState<{
    activeSseClients: number;
    liveRoutes: number;
    staleRoutes: string[];
    walBytes: number;
    lastBackupFile: string | null;
    lastBackupAt: number | null;
    tursoSync?: {
      enabled: boolean;
      lastRestoredAt: string | null;
      lastUploadedAt: string | null;
      lastError: string | null;
      restoreBlocked?: boolean;
    };
    uptimeSec: number;
    memoryMb: number;
  } | null>(null);
  const [swapDriverInput, setSwapDriverInput] = useState('');
  const [isSwappingDriver, setIsSwappingDriver] = useState(false);
  const [driverPinInput, setDriverPinInput] = useState('');
  const [isResettingDriverPin, setIsResettingDriverPin] = useState(false);
  const [isRemoteTripUpdating, setIsRemoteTripUpdating] = useState(false);
  const [incidentsPage, setIncidentsPage] = useState(1);
  const [announcementsPage, setAnnouncementsPage] = useState(1);
  const [feedbackPage, setFeedbackPage] = useState(1);
  const [issuedTempPassword, setIssuedTempPassword] = useState<string | null>(null);
  const [isIssuingTempPw, setIsIssuingTempPw] = useState(false);
  const [isHealthRefreshing, setIsHealthRefreshing] = useState(false);
  const [reportRouteFilter, setReportRouteFilter] = useState('');
  const [reportDateFilter, setReportDateFilter] = useState('');
  const [isReportLoading, setIsReportLoading] = useState(false);
  const [adminAccounts, setAdminAccounts] = useState<Array<{
    adminId: string;
    name: string;
    active: boolean;
    source: 'ENV' | 'DATABASE';
    createdBy: string | null;
    createdAt: string | null;
  }>>([]);
  const [newAdminId, setNewAdminId] = useState('');
  const [newAdminName, setNewAdminName] = useState('');
  const [newAdminPassword, setNewAdminPassword] = useState('');
  const [isGrantingAdmin, setIsGrantingAdmin] = useState(false);
  const [togglingAdminId, setTogglingAdminId] = useState<string | null>(null);
  const [passwordResetRequests, setPasswordResetRequests] = useState<
    Array<{
      account_roll: string;
      user_type?: string;
      name: string;
      phone_number: string;
      otp: string;
      expires_at: number;
      created_at: number;
    }>
  >([]);
  const [isRefreshingResets, setIsRefreshingResets] = useState(false);
  // Pagination State (15 rows per page)
  const PAGE_SIZE = 15;
  const [verificationPage, setVerificationPage] = useState(1);
  const [resetQueuePage, setResetQueuePage] = useState(1);
  const [logsPage, setLogsPage] = useState(1);
  const [rosterPage, setRosterPage] = useState(1);
  const [rosterSearch, setRosterSearch] = useState('');
  const [rosterRows, setRosterRows] = useState<any[]>([]);
  const [technicalFeedbackList, setTechnicalFeedbackList] = useState<any[]>([]);
  const [techFeedbackPage, setTechFeedbackPage] = useState(1);
  const [feedbackNoteById, setFeedbackNoteById] = useState<Record<number, string>>({});
  const [editingRosterRow, setEditingRosterRow] = useState<{
    originalRoll: string;
    newRollNumber: string;
    name: string;
    riderType: 'STUDENT' | 'FACULTY';
    routeId: string;
    pickupStop: string;
    phone: string;
    parentPhone: string;
    email: string;
    verificationStatus: string;
    newPassword: string;
  } | null>(null);
  const [savingRosterEdit, setSavingRosterEdit] = useState(false);
  const [confirmDeleteRoll, setConfirmDeleteRoll] = useState<{ rollNumber: string; name: string } | null>(null);
  const [deletingRoster, setDeletingRoster] = useState(false);
  const activeRouteRosterSummary = useMemo(() => {
    const norm = (val: unknown) => {
      const m = String(val || '').match(/\d+/);
      return m ? `route-${Number(m[0])}` : String(val || '').trim().toLowerCase();
    };
    const targetRoute = norm(activeRouteId);
    const matching = rosterRows.filter(
      (r) =>
        (r.verification_status || 'VERIFIED') === 'VERIFIED' &&
        norm(r['Assigned Route'] || r.route_id) === targetRoute
    );
    const hasPlan =
      routeOptimizationPlan &&
      typeof routeOptimizationPlan.totalRouteStudents === 'number';
    if (rosterRows.length === 0 && hasPlan) {
      const total = routeOptimizationPlan.totalRouteStudents;
      const studentsCount =
        typeof (routeOptimizationPlan as any).studentCount === 'number'
          ? (routeOptimizationPlan as any).studentCount
          : total;
      const facultyCount =
        typeof (routeOptimizationPlan as any).facultyCount === 'number'
          ? (routeOptimizationPlan as any).facultyCount
          : Math.max(0, total - studentsCount);
      return `${total} Registered (${studentsCount} Students • ${facultyCount} Faculty/Staff)`;
    }
    const facultyCount = matching.filter((r) => {
      const code = String(r['Roll Number'] || r.roll_number || '');
      return (
        String(r.riderType || r.rider_type || '').toUpperCase() === 'FACULTY' ||
        /^FAC-/i.test(code) ||
        /^(40|60)\d{6}$/.test(code)
      );
    }).length;
    const studentCount = Math.max(0, matching.length - facultyCount);
    return `${matching.length} Registered (${studentCount} Students • ${facultyCount} Faculty/Staff)`;
  }, [rosterRows, activeRouteId, routeOptimizationPlan]);
  const [driverUtilityReport, setDriverUtilityReport] = useState<Awaited<ReturnType<typeof excelService.getDriverUtilityLogs>>>({
    logs: [],
    tripStarts: [],
    summary: {
      totalStopsLogged: 0,
      avgDwellSec: 0,
      avgDwellFormatted: '0s',
      maxDwellSec: 0,
      longestStopName: null,
      tooShortCount: 0,
      tooLongCount: 0,
    },
  });
  const fileInputRef = useRef<HTMLInputElement>(null);

  const formatDwellText = (sec: number) => {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    const mins = Math.floor(total / 60);
    const rem = total % 60;
    return mins > 0 ? `${mins}m ${rem}s` : `${rem}s`;
  };

  const fetchDriverUtilityReport = async (routeOverride = reportRouteFilter, dateOverride = reportDateFilter) => {
    setIsReportLoading(true);
    try {
      const report = await excelService.getDriverUtilityLogs(
        routeOverride || undefined,
        dateOverride || undefined
      );
      setDriverUtilityReport(report);
    } finally {
      setIsReportLoading(false);
    }
  };

  const fetchHealth = async () => {
    setIsHealthRefreshing(true);
    try {
      const data = await excelService.getAdminHealth();
      if (data) setServerHealth(data);
    } catch {
      // Ignore
    } finally {
      setIsHealthRefreshing(false);
    }
  };

  const reloadData = async () => {
    void fetchHealth();
    const incs = await excelService.fetchIncidents(false);
    setIncidents(incs);
    const anns = await excelService.fetchAnnouncements();
    setAnnouncements(anns);
    const lost = await excelService.fetchLostItems(false);
    setLostItems(lost);
    const fb = await excelService.fetchFeedback();
    setFeedbackList(fb);
    const liveApps = await excelService.fetchApplications();
    if (Array.isArray(liveApps)) {
      setApplications(
        liveApps.map((a: any) => ({
          id: a.id,
          studentId: `stu-${a.roll_number || a.roll || a.rollNumber || '01'}`,
          studentName: a.student_name || a.name || a.studentName || 'Student',
          rollNumber: a.roll_number || a.roll || a.rollNumber || '',
          program: a.program || 'B.Tech Undergrad',
          routeId: a.route_id || a.routeId || 'route-51',
          requestType: a.request_type || a.requestType || 'ROUTE_CHANGE',
          title: a.title || 'Transport Service Request',
          reason: a.description || a.reason || '',
          status: a.status === 'PENDING_SCRUTINY' ? 'PENDING' : (a.status || 'PENDING'),
        }))
      );
    }
    const pv = await excelService.listPendingVerifications();
    setPendingVerifications(pv);
    setVerifyRouteChoice((prev) => {
      const next = { ...prev };
      for (const row of pv) {
        if (!next[row.roll_number]) next[row.roll_number] = row.route_id || 'route-51';
      }
      return next;
    });
    const adminsList = await excelService.listAdminUsers();
    setAdminAccounts(adminsList);
    const resetReqs = await excelService.getPasswordResetRequests();
    setPasswordResetRequests(resetReqs);
    const allStudents = await excelService.getAllStudents();
    setRosterRows(Array.isArray(allStudents) ? allStudents : []);
    const techFbs = await excelService.listTechnicalFeedback();
    setTechnicalFeedbackList(Array.isArray(techFbs) ? techFbs : []);
  };

  const refreshPasswordResetRequests = async () => {
    setIsRefreshingResets(true);
    try {
      const resetReqs = await excelService.getPasswordResetRequests();
      setPasswordResetRequests(resetReqs);
    } finally {
      setIsRefreshingResets(false);
    }
  };

  const handleGrantAdminAccess = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newAdminId.trim() || !newAdminPassword) return;
    setIsGrantingAdmin(true);
    try {
      const res = await excelService.grantAdminAccess({
        adminId: newAdminId.trim(),
        name: newAdminName.trim() || newAdminId.trim(),
        password: newAdminPassword,
      });
      if (res.success && res.admin) {
        pushToast('success', 'Admin Access Granted', `${res.admin.adminId} can now sign in with their credentials.`);
        setNewAdminId('');
        setNewAdminName('');
        setNewAdminPassword('');
        const adminsList = await excelService.listAdminUsers();
        setAdminAccounts(adminsList);
      } else {
        pushToast('danger', 'Grant Failed', res.message || 'Could not create admin access account.');
      }
    } finally {
      setIsGrantingAdmin(false);
    }
  };

  const handleToggleAdminStatus = async (adminId: string, nextActive: boolean) => {
    setTogglingAdminId(adminId);
    try {
      const res = await excelService.setAdminAccessStatus(adminId, nextActive);
      if (res.success) {
        pushToast(
          nextActive ? 'success' : 'warning',
          nextActive ? 'Admin Restored' : 'Admin Revoked',
          `${adminId} access has been ${nextActive ? 'restored' : 'revoked'}.`
        );
        const adminsList = await excelService.listAdminUsers();
        setAdminAccounts(adminsList);
      } else {
        pushToast('danger', 'Update Failed', res.message || 'Could not update admin access status.');
      }
    } finally {
      setTogglingAdminId(null);
    }
  };

  const handleVerifyRegistration = async (rollNumber: string, approved: boolean, fallbackRouteId?: string) => {
    setVerifyingRoll(rollNumber);
    const chosenRoute = verifyRouteChoice[rollNumber] || fallbackRouteId || 'route-51';
    try {
      const res = await excelService.verifyStudentRegistration(rollNumber, {
        approved,
        routeId: approved ? chosenRoute : undefined,
      });
      if (res.success) {
        pushToast(
          approved ? 'success' : 'warning',
          approved ? 'Rider Verified' : 'Registration Rejected',
          approved
            ? `${rollNumber} approved and assigned to ${chosenRoute}.`
            : `${rollNumber} rejected from active boarding manifest.`
        );
        await reloadData();
      } else {
        pushToast('danger', 'Verification Failed', res.message || 'Could not update student status.');
      }
    } finally {
      setVerifyingRoll(null);
    }
  };

  useEffect(() => {
    void reloadData();
  }, []);

  // Live SSE auto-refresh (zero manual Reload needed for new registrations, reset OTPs, stop dwell logs, or headcount)
  useEffect(() => {
    if (!lastAdminEvent) return;
    const { type } = lastAdminEvent;
    if (
      type === 'REGISTRATION_CREATED' ||
      type === 'REGISTRATION_VERIFIED' ||
      type === 'ROSTER_UPDATED' ||
      type === 'PASSWORD_RESET_REQUESTED' ||
      type === 'PASSWORD_RESET_COMPLETED'
    ) {
      void excelService.listPendingVerifications().then(setPendingVerifications).catch(() => {});
      void excelService.getPasswordResetRequests().then(setPasswordResetRequests).catch(() => {});
      void excelService.getAllStudents().then((rows) => setRosterRows(Array.isArray(rows) ? rows : [])).catch(() => {});
    }
    if (type === 'TECH_FEEDBACK_UPDATED') {
      void excelService.listTechnicalFeedback().then((rows) => setTechnicalFeedbackList(Array.isArray(rows) ? rows : [])).catch(() => {});
    }
    if (type === 'INCIDENT_REPORTED') {
      void excelService.fetchIncidents(true).then((rows) => setIncidents(Array.isArray(rows) ? rows : [])).catch(() => {});
    }
    if (
      type === 'STOP_LOG_UPDATED' ||
      type === 'STOP_DWELL_RECORDED' ||
      type === 'TRIP_STATE_UPDATED' ||
      type === 'HEADCOUNT_UPDATED'
    ) {
      void fetchDriverUtilityReport();
    }
  }, [lastAdminEvent]);

  useEffect(() => {
    setLogsPage(1);
    let active = true;
    const loadReport = async () => {
      setIsReportLoading(true);
      try {
        const report = await excelService.getDriverUtilityLogs(
          reportRouteFilter || undefined,
          reportDateFilter || undefined
        );
        if (active) setDriverUtilityReport(report);
      } finally {
        if (active) setIsReportLoading(false);
      }
    };
    void loadReport();
    return () => {
      active = false;
    };
  }, [reportRouteFilter, reportDateFilter]);

  const handleResolveIncident = async (id: number) => {
    const key = `inc-${id}`;
    if (busyActionKey === key) return;
    setBusyActionKey(key);
    try {
      const ok = await excelService.resolveIncident(id);
      if (ok) {
        pushToast('success', 'Incident Resolved', `Incident #${id} marked as resolved and archived.`);
        void reloadData();
      } else {
        pushToast('danger', 'Action Failed', `Could not resolve incident #${id}.`);
      }
    } finally {
      setBusyActionKey(null);
    }
  };

  const handlePostAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newAnnouncementText.trim()) return;
    setIsPostingAnnouncement(true);
    const ok = await excelService.createAnnouncement(newAnnouncementText.trim(), newAnnouncementRoute);
    setIsPostingAnnouncement(false);
    if (ok) {
      setNewAnnouncementText('');
      pushToast('success', 'Announcement Broadcasted', 'Message pushed to student & parent feeds.');
      void reloadData();
    } else {
      pushToast('danger', 'Broadcast Failed', 'Could not publish announcement.');
    }
  };

  const handleDeleteAnnouncement = async (id: number) => {
    const key = `ann-${id}`;
    if (busyActionKey === key) return;
    setBusyActionKey(key);
    try {
      const ok = await excelService.deleteAnnouncement(id);
      if (ok) {
        pushToast('info', 'Announcement Retracted', 'Announcement removed from active feeds.');
        void reloadData();
      } else {
        pushToast('danger', 'Action Failed', 'Could not remove announcement.');
      }
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleResolveLost = async (id: number) => {
    const key = `lost-${id}`;
    if (busyActionKey === key) return;
    setBusyActionKey(key);
    try {
      const ok = await excelService.resolveLostItem(id);
      if (ok) {
        pushToast('success', 'Lost Item Resolved', `Item #${id} marked as returned to owner.`);
        void reloadData();
      } else {
        pushToast('danger', 'Action Failed', `Could not update lost item #${id}.`);
      }
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleDownloadCsv = async (
    type: 'incidents' | 'feedback' | 'absences' | 'lost' | 'boardings' | 'driver_utility',
    filters?: { routeId?: string; date?: string }
  ) => {
    try {
      await excelService.downloadCsvExport(type, filters);
      pushToast('success', 'CSV Downloaded', `${type.toUpperCase()} records exported for Excel.`);
    } catch (err: any) {
      pushToast('danger', 'Export Failed', err?.message || 'Could not download CSV export.');
    }
  };

  const handleBulkFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsImportingRoster(true);
    try {
      // Dynamically import SheetJS so it stays in its own vendor chunk and never inflates mobile bundle
      const XLSX = await import('xlsx');
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });
      const firstSheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[firstSheetName];
      const rawRows: any[] = XLSX.utils.sheet_to_json(sheet);

      if (!rawRows || rawRows.length === 0) {
        pushToast('warning', 'Empty Sheet', 'No data rows found in the uploaded workbook.');
        setIsImportingRoster(false);
        return;
      }

      const mappedRiders = rawRows.map((r) => {
        const getVal = (...keys: string[]) => {
          for (const k of keys) {
            for (const rowKey of Object.keys(r)) {
              if (rowKey.trim().toLowerCase() === k.toLowerCase()) {
                return String(r[rowKey] ?? '').trim();
              }
            }
          }
          return '';
        };

        const rollNumber = getVal('Roll Number', 'roll_number', 'rollNumber', 'Employee ID', 'ID', 'Roll No');
        const name = getVal('Name', 'Student Name', 'student_name', 'Employee Name', 'Full Name');
        const program = getVal('Program', 'Department', 'Designation', 'Branch', 'Course');
        const routeId = getVal('Route', 'Route ID', 'route_id', 'routeId', 'Bus Route');
        const pickupStop = getVal('Stop', 'Pickup Stop', 'pickup_stop', 'pickupStop', 'Boarding Point', 'Stage');
        const parentPhone = getVal('Parent Phone', 'parent_phone', 'parentPhone', 'Mobile', 'Phone', 'Contact');
        const riderType = getVal('Rider Type', 'rider_type', 'riderType', 'Category', 'Role');

        return {
          rollNumber,
          name,
          program: program || 'Engineering',
          routeId: routeId || 'route-51',
          pickupStop: pickupStop || 'Campus',
          parentPhone: parentPhone || '+91 00000 00000',
          riderType: riderType.toUpperCase().includes('FACULTY') ? 'FACULTY' : 'STUDENT',
        };
      });

      const res = await excelService.bulkImportStudents(mappedRiders);
      if (res.success) {
        setBulkImportResult(res);
        pushToast(
          'success',
          'Roster Onboarded',
          `Created ${res.createdCount} new accounts (${res.skippedExistingCount} existing skipped).`
        );
      } else {
        pushToast('danger', 'Import Failed', res.errors?.[0]?.error || 'Failed to import roster.');
      }
    } catch (err: any) {
      console.error('Bulk import error:', err);
      pushToast('danger', 'Import Error', err?.message || 'Could not parse spreadsheet file.');
    } finally {
      setIsImportingRoster(false);
      e.target.value = '';
    }
  };

  const handleDownloadPinsCsv = () => {
    if (!bulkImportResult || !bulkImportResult.credentials || bulkImportResult.credentials.length === 0) {
      return;
    }
    const headers = ['Roll Number / ID', 'Name', 'Route', 'Pickup Stop', 'Rider Type', 'Temporary Password / PIN'];
    const rows = bulkImportResult.credentials.map((c) => [
      c.rollNumber,
      c.name,
      c.routeId,
      c.pickupStop,
      c.riderType,
      c.temporaryPassword,
    ]);
    const esc = (s: any) => {
      let strVal = String(s ?? '');
      if (/^[=+\-@\t\r]/.test(strVal)) strVal = "'" + strVal;
      return /[",\n\r]/.test(strVal) ? `"${strVal.replace(/"/g, '""')}"` : strVal;
    };
    const csvContent = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\r\n') + '\r\n';
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sreenidhi_onboarding_pins_${Date.now()}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 150);
  };

  const handleCreateBackup = async () => {
    setIsBackupLoading(true);
    try {
      const res = await excelService.createDatabaseBackup();
      if (res.success) {
        pushToast('success', 'WAL Backup Created', `Saved ${res.fileName} (${res.backupCount} backups stored).`);
        void fetchHealth();
      } else {
        pushToast('danger', 'Backup Failed', 'Could not create SQLite backup snapshot.');
      }
    } catch {
      pushToast('danger', 'Backup Error', 'Server backup endpoint unreachable.');
    } finally {
      setIsBackupLoading(false);
    }
  };

  const handleStatusChange = async (id: string, newStatus: 'APPROVED' | 'REJECTED') => {
    setScrutinyLoadingId(id);
    try {
      const ok = await excelService.reviewApplication(id, newStatus, 'Reviewed by Transport Incharge');
      if (ok) {
        setApplications((prev) =>
          prev.map((app) => (app.id === id ? { ...app, status: newStatus } : app))
        );
        pushToast(
          newStatus === 'APPROVED' ? 'success' : 'info',
          `Application ${newStatus}`,
          `Application ${id} status saved to transport database.`
        );
      } else {
        pushToast('danger', 'Review Failed', `Could not update scrutiny status for ${id}.`);
      }
    } finally {
      setScrutinyLoadingId(null);
    }
  };

  const activeIncidentsCount = incidents.filter((i) => i.open).length;

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 sm:space-y-5 pb-16 antialiased">
      {/* Compact Header */}
      <div className="prismatic-card flex flex-wrap items-center justify-between gap-3 rounded-3xl p-3.5 sm:p-4">
        <div className="flex items-center gap-3 min-w-[220px] flex-1">
          <div className="rounded-full bg-gradient-to-br from-[#4F46E5] to-[#06B6D4] p-0.5 shadow-sm shrink-0">
            <img
              src="/sreenidhi_express_logo.jpg"
              alt="Sreenidhi Express Logo"
              className="h-10 w-10 rounded-full object-cover"
            />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-sm sm:text-base font-extrabold tracking-tight text-slate-900 dark:text-white">
                Transport Admin
              </h1>
              <span className="inline-flex items-center gap-1 rounded-full border border-indigo-200/80 bg-indigo-50/90 px-2.5 py-0.5 text-[11px] font-bold text-[#4F46E5] dark:border-indigo-700/50 dark:bg-indigo-950/60 dark:text-cyan-300">
                <span className="h-1.5 w-1.5 rounded-full bg-[#06B6D4] animate-pulse" />
                {activeBus?.routeNumber || 'Route 51'} Pilot
              </span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              Officer: <b>{currentUser?.name || 'Transport Incharge'}</b> • <code className="font-mono">{currentUser?.id || 'SUH-ADM-01'}</code>
            </p>
          </div>
        </div>

        {/* Right Actions: Master Excel & Logout */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={downloadMasterExcel}
            className="electric-cta flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold text-white cursor-pointer"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span>Master Excel (.xlsx)</span>
          </button>

          <button
            type="button"
            onClick={logoutUser}
            className="tactile-btn flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/80 bg-[#F7F9FF] text-slate-600 transition hover:bg-rose-50 hover:text-rose-600 dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-300 dark:hover:bg-rose-950/40 dark:hover:text-rose-400 cursor-pointer"
            title="Sign Out"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 3-Tab Sub-Navigation */}
      <div className="prismatic-card grid grid-cols-3 gap-1.5 rounded-2xl p-1">
        {(
          [
            { id: 'VERIFY', label: 'Verify' },
            { id: 'FLEET', label: 'Fleet' },
            { id: 'LOGS', label: 'Logs' },
          ] as const
        ).map(({ id, label }) => (
          <button
            key={id}
            type="button"
            onClick={() => setAdminTab(id)}
            className={`tactile-btn rounded-xl py-2 text-xs font-extrabold transition cursor-pointer ${
              adminTab === id
                ? 'bg-gradient-to-r from-[#4F46E5] to-[#06B6D4] text-white shadow-sm shadow-indigo-500/20'
                : 'text-slate-500 hover:bg-indigo-50/70 hover:text-[#4F46E5] dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {adminTab === 'VERIFY' && (
        <div className="animate-panel-in space-y-4">
          {/* Electric Indigo -> Cyan Summary Hero Card */}
          <div className="electric-hero rounded-3xl p-5 text-white">
            <div className="bg-futuristic-grid pointer-events-none absolute inset-0 opacity-25" />

            <div className="relative flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-semibold text-indigo-100/90">Pending Approvals:</p>
                <p className="font-mono-timer mt-0.5 text-3xl sm:text-4xl font-black tracking-tight text-white">
                  {pendingVerifications.length}
                </p>
              </div>

              <div className="text-right">
                <span className="inline-flex items-center rounded-full bg-white/18 px-3 py-1 text-[11px] font-bold text-white ring-1 ring-white/25 backdrop-blur-xs">
                  Active Buses: {buses.length} • On-Time: {fleetPunctualityPct}%
                </span>
                <p className="mt-1.5 text-[11px] font-medium text-cyan-100/95">
                  Avg Delay: {avgFleetDelayMin}m • {activeIncidentsCount} Open Incident(s)
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() =>
                void handleDownloadCsv('driver_utility', {
                  routeId: reportRouteFilter || undefined,
                  date: reportDateFilter || undefined,
                })
              }
              className="animate-electric-sheen tactile-btn relative mt-4 flex w-full items-center justify-center gap-2 overflow-hidden rounded-xl bg-white py-2.5 text-xs font-extrabold text-[#4F46E5] shadow-md transition hover:bg-indigo-50 cursor-pointer"
            >
              <Download className="h-4 w-4" />
              <span>Export Driver Utility CSV</span>
            </button>
          </div>

          {/* Pending Verifications Card */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3.5 dark:border-[#2E3646]">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                  Pending Verifications (Self-Signup Desk)
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Approve new student and faculty accounts and assign them to a route.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void reloadData()}
                className="text-xs font-bold text-[#4F46E5] hover:underline dark:text-cyan-300 cursor-pointer"
              >
                Refresh Queue
              </button>
            </div>

            <div className="mt-3.5 space-y-2.5">
              {pendingVerifications.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-indigo-200/80 p-4 text-center text-xs italic text-slate-500 dark:border-[#2E3646] dark:text-slate-400">
                  No new accounts waiting for approval yet.
                </p>
              ) : (
                pendingVerifications
                  .slice(
                    (Math.min(verificationPage, Math.max(1, Math.ceil(pendingVerifications.length / PAGE_SIZE))) - 1) * PAGE_SIZE,
                    Math.min(verificationPage, Math.max(1, Math.ceil(pendingVerifications.length / PAGE_SIZE))) * PAGE_SIZE
                  )
                  .map((stu: any) => (
                  <div
                    key={stu.roll_number}
                    className="prismatic-subcard flex flex-wrap items-center justify-between gap-3 rounded-2xl p-3.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-black text-[#4F46E5] dark:text-cyan-300 truncate">
                          {stu.roll_number}
                        </span>
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                          String(stu.rider_type || '').toUpperCase() === 'FACULTY'
                            ? 'bg-violet-100 text-violet-800 dark:bg-violet-950/60 dark:text-violet-300'
                            : 'bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300'
                        }`}>
                          {String(stu.rider_type || '').toUpperCase() === 'FACULTY' ? 'Faculty' : 'Student'}
                        </span>
                        <span className="text-xs font-bold text-slate-900 dark:text-white">
                          • {stu.pickup_stop || 'Unassigned'}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs font-bold text-slate-900 dark:text-white">
                        {stu.name}
                      </p>
                      <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {stu.email || 'No email'} • Phone: <span className="font-mono">{stu.student_phone || 'N/A'}</span>
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label={`Assign route for ${stu.roll_number}`}
                        value={verifyRouteChoice[stu.roll_number] || stu.route_id || 'route-51'}
                        onChange={(e) =>
                          setVerifyRouteChoice((prev) => ({ ...prev, [stu.roll_number]: e.target.value }))
                        }
                        className="rounded-xl border border-slate-200/80 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                      >
                        {buses.map((b) => (
                          <option key={b.routeId} value={b.routeId}>
                            {b.routeNumber} ({b.routeName})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={verifyingRoll === stu.roll_number}
                        onClick={() => void handleVerifyRegistration(stu.roll_number, true, stu.route_id)}
                        className="tactile-btn inline-flex items-center justify-center rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-extrabold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 cursor-pointer"
                        title="Approve account"
                      >
                        ✓ Approve
                      </button>
                      <button
                        type="button"
                        disabled={verifyingRoll === stu.roll_number}
                        onClick={() => void handleVerifyRegistration(stu.roll_number, false)}
                        className="tactile-btn inline-flex items-center justify-center rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-extrabold text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-300 cursor-pointer"
                        title="Reject account"
                      >
                        ✕ Reject
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
            <PaginationControls
              totalItems={pendingVerifications.length}
              page={verificationPage}
              pageSize={PAGE_SIZE}
              onPageChange={setVerificationPage}
            />

            {passwordResetRequests.length > 0 && (
              <div className="mt-4 border-t border-slate-100 pt-3.5 dark:border-[#2E3646]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Key className="h-3.5 w-3.5 text-[#4F46E5] dark:text-cyan-300" />
                    <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                      Active Password Reset Codes
                    </h4>
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshPasswordResetRequests()}
                    disabled={isRefreshingResets}
                    className="text-[11px] font-bold text-[#4F46E5] hover:underline disabled:opacity-50 dark:text-cyan-300 cursor-pointer"
                  >
                    {isRefreshingResets ? 'Refreshing…' : 'Refresh'}
                  </button>
                </div>

                <div className="mt-2.5 space-y-2">
                  {passwordResetRequests
                    .slice(
                      (Math.min(resetQueuePage, Math.max(1, Math.ceil(passwordResetRequests.length / PAGE_SIZE))) - 1) * PAGE_SIZE,
                      Math.min(resetQueuePage, Math.max(1, Math.ceil(passwordResetRequests.length / PAGE_SIZE))) * PAGE_SIZE
                    )
                    .map((req) => {
                    const minsRemaining = Math.max(1, Math.ceil((req.expires_at - Date.now()) / 60000));
                    return (
                      <div
                        key={req.account_roll}
                        className="prismatic-subcard flex flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                            <span className="font-mono font-black text-[#4F46E5] dark:text-cyan-300">
                              {req.account_roll}
                            </span>
                            {req.user_type === 'DRIVER' && (
                              <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-black uppercase text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                DRIVER
                              </span>
                            )}
                            {req.name ? ` • ${req.name}` : ''}
                          </p>
                          <p className="text-[10px] text-slate-500 dark:text-slate-400">
                            Expires in {minsRemaining} min • Verify ID before sharing
                          </p>
                        </div>
                        <span className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1 font-mono text-sm font-black tracking-widest text-[#4F46E5] dark:border-indigo-700/60 dark:bg-indigo-950/60 dark:text-cyan-300">
                          {req.otp}
                        </span>
                      </div>
                    );
                  })}
                </div>
                <PaginationControls
                  totalItems={passwordResetRequests.length}
                  page={resetQueuePage}
                  pageSize={PAGE_SIZE}
                  onPageChange={setResetQueuePage}
                />
              </div>
            )}
          </div>

          {/* Detailed Timestamps & Stop Duration Report Panel */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3.5 dark:border-[#2E3646]">
              <div>
                <div className="flex items-center gap-2">
                  <Clock className="h-4 w-4 text-[#4F46E5] dark:text-cyan-300" />
                  <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                    Detailed Timestamps &amp; Stop Duration Report
                  </h3>
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  Live stop arrivals, departures, scheduled-vs-actual variance &amp; stopping durations (IST).
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Filter report by route"
                  value={reportRouteFilter}
                  onChange={(e) => setReportRouteFilter(e.target.value)}
                  className="rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-2.5 py-1.5 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  <option value="">All Routes</option>
                  {buses.map((b) => (
                    <option key={b.routeId} value={b.routeId}>
                      {b.routeName || b.routeId}
                    </option>
                  ))}
                </select>

                <input
                  aria-label="Filter report by date"
                  type="date"
                  value={reportDateFilter}
                  onChange={(e) => setReportDateFilter(e.target.value)}
                  className="rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-2.5 py-1.5 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                />

                {reportDateFilter && (
                  <button
                    type="button"
                    onClick={() => setReportDateFilter('')}
                    className="tactile-btn rounded-xl border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] font-bold text-[#4F46E5] hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-cyan-300 cursor-pointer"
                  >
                    All Dates
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void fetchDriverUtilityReport()}
                  disabled={isReportLoading}
                  className="tactile-btn inline-flex items-center gap-1 rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-indigo-50 hover:text-[#4F46E5] disabled:opacity-50 dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer"
                >
                  <RotateCcw className={`h-3.5 w-3.5 ${isReportLoading ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>

                <button
                  type="button"
                  onClick={() =>
                    void handleDownloadCsv('driver_utility', {
                      routeId: reportRouteFilter || undefined,
                      date: reportDateFilter || undefined,
                    })
                  }
                  className="electric-cta inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold text-white cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Export Timestamp CSV</span>
                </button>
              </div>
            </div>

            {/* Live Loading Skeleton */}
            {isReportLoading && (
              <div className="mt-4">
                <ReportListSkeleton rows={3} />
              </div>
            )}

            {/* 4 Compact KPI Summary Cards */}
            <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="prismatic-subcard rounded-2xl p-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Stops Logged
                </p>
                <p className="font-mono-timer mt-1 text-lg font-black text-slate-900 dark:text-white">
                  {driverUtilityReport.summary.totalStopsLogged}
                </p>
              </div>

              <div className="prismatic-subcard rounded-2xl p-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Avg Stop Wait Time
                </p>
                <p className="font-mono-timer mt-1 text-lg font-black text-[#4F46E5] dark:text-cyan-300">
                  {driverUtilityReport.summary.avgDwellFormatted}
                </p>
              </div>

              <div className="prismatic-subcard rounded-2xl p-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Longest Stop
                </p>
                <p className="mt-1 truncate text-xs font-extrabold text-slate-900 dark:text-white">
                  {driverUtilityReport.summary.longestStopName
                    ? `${driverUtilityReport.summary.longestStopName} (${formatDwellText(driverUtilityReport.summary.maxDwellSec)})`
                    : '—'}
                </p>
              </div>

              <div className="prismatic-subcard rounded-2xl p-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Flagged Stops
                </p>
                <p className="mt-1 text-xs font-extrabold text-slate-800 dark:text-slate-200">
                  Too Short: <span className="text-amber-600 dark:text-amber-400">{driverUtilityReport.summary.tooShortCount}</span> • Too Long:{' '}
                  <span className="text-rose-600 dark:text-rose-400">{driverUtilityReport.summary.tooLongCount}</span>
                </p>
              </div>
            </div>

            {/* Live Speed Telemetry Metrics Row */}
            <div className="mt-2.5 grid grid-cols-3 gap-2.5">
              <div className="prismatic-subcard rounded-2xl p-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Min Moving Speed
                </p>
                <p className="font-mono-timer mt-1 text-base sm:text-lg font-black text-slate-900 dark:text-white">
                  {driverUtilityReport.summary.minSpeedKmh != null ? `${driverUtilityReport.summary.minSpeedKmh} km/h` : '—'}
                </p>
              </div>
              <div className="prismatic-subcard rounded-2xl p-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Avg Speed ({driverUtilityReport.summary.speedSampleCount || 0} samples)
                </p>
                <p className="font-mono-timer mt-1 text-base sm:text-lg font-black text-[#4F46E5] dark:text-cyan-300">
                  {driverUtilityReport.summary.avgSpeedKmh != null ? `${driverUtilityReport.summary.avgSpeedKmh} km/h` : '—'}
                </p>
              </div>
              <div className="prismatic-subcard rounded-2xl p-3">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Max Speed
                </p>
                <p className="font-mono-timer mt-1 text-base sm:text-lg font-black text-emerald-700 dark:text-emerald-300">
                  {driverUtilityReport.summary.maxSpeedKmh != null ? `${driverUtilityReport.summary.maxSpeedKmh} km/h` : '—'}
                </p>
              </div>
            </div>

            {/* Latest Trip Starts Strip */}
            {driverUtilityReport.tripStarts.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {driverUtilityReport.tripStarts.map((trip) => (
                  <div
                    key={trip.route_id}
                    className="prismatic-subcard inline-flex flex-wrap items-center gap-2 rounded-2xl px-3 py-1.5 text-[11px]"
                  >
                    <span className="font-mono font-black uppercase text-[#4F46E5] dark:text-cyan-300">
                      {trip.route_id}
                    </span>
                    <span className="text-slate-600 dark:text-slate-300">
                      Started at <b>{trip.started_at_ist || trip.started_at}</b>
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                        trip.running
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                      }`}
                    >
                      {trip.running ? 'ACTIVE' : 'COMPLETED'}
                    </span>
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      Headcount: {trip.headcount || 0}
                    </span>
                    {trip.avgSpeedKmh != null && (
                      <span className="font-mono text-[10px] font-bold text-[#4F46E5] dark:text-cyan-300">
                        Speed: {trip.minSpeedKmh ?? '—'}–{trip.maxSpeedKmh ?? '—'} km/h (avg {trip.avgSpeedKmh})
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Detailed Timestamp & Stopping Duration Table */}
            {driverUtilityReport.logs.length === 0 ? (
              <p className="mt-4 rounded-2xl border border-dashed border-indigo-200/80 p-4 text-center text-xs italic text-slate-500 dark:border-[#2E3646] dark:text-slate-400">
                No stop timestamps recorded for this filter yet. Start a trip in the Driver Console and pass a stop geofence (or tap Depart Stop) to log live arrival, departure, and stopping duration.
              </p>
            ) : (
              <>
              <div className="mt-4 overflow-x-auto rounded-2xl border border-slate-200/80 dark:border-[#2E3646]">
                <table className="w-full min-w-[740px] text-left text-xs">
                  <thead className="bg-[#F7F9FF] text-[11px] font-extrabold uppercase tracking-wider text-slate-600 dark:bg-[#141821] dark:text-slate-300 border-b border-slate-200/80 dark:border-[#2E3646]">
                    <tr>
                      <th className="px-3 py-2.5">Route</th>
                      <th className="px-3 py-2.5">Stop</th>
                      <th className="px-3 py-2.5">Scheduled (IST)</th>
                      <th className="px-3 py-2.5">Arrived (IST)</th>
                      <th className="px-3 py-2.5">Departed (IST)</th>
                      <th className="px-3 py-2.5">Stop Wait Time</th>
                      <th className="px-3 py-2.5">Variance</th>
                      <th className="px-3 py-2.5">Flag</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white dark:divide-[#2E3646] dark:bg-[#1E2430]">
                    {driverUtilityReport.logs
                      .slice(
                        (Math.min(logsPage, Math.max(1, Math.ceil(driverUtilityReport.logs.length / PAGE_SIZE))) - 1) * PAGE_SIZE,
                        Math.min(logsPage, Math.max(1, Math.ceil(driverUtilityReport.logs.length / PAGE_SIZE))) * PAGE_SIZE
                      )
                      .map((row) => {
                      const delay = row.delay_minutes;
                      const varianceBadge =
                        delay === null || delay === undefined ? (
                          <span className="text-slate-400">—</span>
                        ) : delay >= -2 && delay <= 2 ? (
                          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-extrabold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                            On Time
                          </span>
                        ) : delay > 2 ? (
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                              delay > 10
                                ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                                : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                            }`}
                          >
                            +{delay} min
                          </span>
                        ) : (
                          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-extrabold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                            {delay} min
                          </span>
                        );

                      const flagClass =
                        row.flag === 'TOO_SHORT'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                          : row.flag === 'TOO_LONG'
                          ? 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300'
                          : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300';

                      return (
                        <tr key={row.id} className="hover:bg-[#F7F9FF]/70 dark:hover:bg-[#242B38]/60">
                          <td className="px-3 py-2 font-mono font-bold uppercase text-[#4F46E5] dark:text-cyan-300 whitespace-nowrap">
                            {row.route_id}
                          </td>
                          <td className="px-3 py-2 font-bold text-slate-900 dark:text-white">
                            {row.stop_name}
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
                            {row.scheduled_time || '—'}
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-700 dark:text-slate-200 whitespace-nowrap">
                            {row.arrived_at_ist || row.arrived_at}
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-700 dark:text-slate-200 whitespace-nowrap">
                            {row.departed_at_ist || row.departed_at}
                          </td>
                          <td className="px-3 py-2 font-mono font-extrabold text-slate-900 dark:text-white whitespace-nowrap">
                            {row.dwell_formatted || formatDwellText(row.dwell_sec)}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">{varianceBadge}</td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <span className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${flagClass}`}>
                              {row.flag}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <PaginationControls
                totalItems={driverUtilityReport.logs.length}
                page={logsPage}
                pageSize={PAGE_SIZE}
                onPageChange={setLogsPage}
              />
              </>
            )}
          </div>

          {/* Paginated Student Roster Card (15 rows/page) */}
          {(() => {
            const q = rosterSearch.trim().toLowerCase();
            const filteredRoster = q
              ? rosterRows.filter((r) =>
                  `${r['Roll Number'] || r.roll_number || ''} ${r['Student Name'] || r.name || ''} ${r['Pickup Stop'] || r.pickup_stop || ''} ${r['Assigned Route'] || r.route_id || ''}`
                    .toLowerCase()
                    .includes(q)
                )
              : rosterRows;
            const safeRosterPage = Math.min(rosterPage, Math.max(1, Math.ceil(filteredRoster.length / PAGE_SIZE)));
            const visibleRoster = filteredRoster.slice((safeRosterPage - 1) * PAGE_SIZE, safeRosterPage * PAGE_SIZE);
            return (
              <div className="prismatic-card rounded-3xl p-5">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3.5 dark:border-[#2E3646]">
                  <div>
                    <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                      Registered Student &amp; Faculty Roster ({filteredRoster.length})
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Authoritative SQLite commuter manifest across routes (15 per page).
                    </p>
                  </div>
                  <input
                    type="search"
                    value={rosterSearch}
                    onChange={(e) => {
                      setRosterSearch(e.target.value);
                      setRosterPage(1);
                    }}
                    placeholder="Filter roll, name, stop..."
                    className="rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-1.5 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                  />
                </div>
                {filteredRoster.length === 0 ? (
                  <p className="mt-4 rounded-2xl border border-dashed border-indigo-200/80 p-4 text-center text-xs italic text-slate-500 dark:border-[#2E3646] dark:text-slate-400">
                    No matching riders found.
                  </p>
                ) : (
                  <>
                    <div className="mt-4 overflow-x-auto rounded-2xl border border-slate-200/80 dark:border-[#2E3646]">
                      <table className="w-full min-w-[680px] text-left text-xs">
                        <thead className="bg-[#F7F9FF] text-[11px] font-extrabold uppercase tracking-wider text-slate-600 dark:bg-[#141821] dark:text-slate-300 border-b border-slate-200/80 dark:border-[#2E3646]">
                          <tr>
                            <th className="px-3 py-2.5">Roll / ID</th>
                            <th className="px-3 py-2.5">Name</th>
                            <th className="px-3 py-2.5">Route</th>
                            <th className="px-3 py-2.5">Pickup Stop</th>
                            <th className="px-3 py-2.5">Email</th>
                            <th className="px-3 py-2.5">Status</th>
                            <th className="px-3 py-2.5 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 bg-white dark:divide-[#2E3646] dark:bg-[#1E2430]">
                          {visibleRoster.map((r, idx) => {
                            const roll = r['Roll Number'] || r.roll_number || `row-${idx}`;
                            const name = r['Student Name'] || r.name || 'Rider';
                            const routeLabel = r['Assigned Route'] || r.route_id || 'UNASSIGNED';
                            const stop = r['Pickup Stop'] || r.pickup_stop || '—';
                            const email = r['Email'] || r.email || '';
                            const phone = r.student_phone || r.phone || r['Phone'] || '';
                            const riderType = ((r.riderType || r.rider_type || 'STUDENT') as string).toUpperCase() === 'FACULTY' ? 'FACULTY' : 'STUDENT';
                            const status = r.verification_status || r['Pass Status'] || r.pass_status || 'VERIFIED';
                            return (
                              <tr key={roll} className="hover:bg-[#F7F9FF]/70 dark:hover:bg-[#242B38]/60">
                                <td className="px-3 py-2 font-mono font-bold text-[#4F46E5] dark:text-cyan-300 whitespace-nowrap">
                                  {roll}
                                </td>
                                <td className="px-3 py-2 font-bold text-slate-900 dark:text-white">{name}</td>
                                <td className="px-3 py-2 font-mono uppercase text-slate-700 dark:text-slate-300 whitespace-nowrap">
                                  {routeLabel}
                                </td>
                                <td className="px-3 py-2 text-slate-700 dark:text-slate-300">{stop}</td>
                                <td className="px-3 py-2 text-slate-500 dark:text-slate-400 truncate max-w-[160px]">{email || '—'}</td>
                                <td className="px-3 py-2 whitespace-nowrap">
                                  <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-extrabold text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                                    {status}
                                  </span>
                                </td>
                                <td className="px-3 py-2 whitespace-nowrap text-right">
                                  <div className="inline-flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setIssuedTempPassword(null);
                                        setEditingRosterRow({
                                          originalRoll: String(roll),
                                          newRollNumber: String(roll),
                                          name: String(name),
                                          riderType,
                                          routeId: (() => {
                                            const raw = String(r.route_id || routeLabel || 'route-51').trim();
                                            const m = raw.match(/(\d+)/);
                                            return m ? `route-${Number(m[1])}` : raw.toLowerCase();
                                          })(),
                                          pickupStop: String(r.pickup_stop || (stop === '—' ? '' : stop)),
                                          phone: String(phone),
                                          parentPhone: String(r.parent_phone || r['Parent Phone'] || ''),
                                          email: String(email),
                                          verificationStatus: String(status),
                                          newPassword: '',
                                        });
                                      }}
                                      className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[10px] font-bold text-[#4F46E5] hover:bg-indigo-100 dark:border-indigo-700/50 dark:bg-indigo-950/50 dark:text-cyan-300 cursor-pointer"
                                    >
                                      Edit
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteRoll({ rollNumber: String(roll), name: String(name) })}
                                      className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[10px] font-bold text-rose-700 hover:bg-rose-100 dark:border-rose-800/60 dark:bg-rose-950/40 dark:text-rose-300 cursor-pointer"
                                    >
                                      Remove
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <PaginationControls
                      totalItems={filteredRoster.length}
                      page={rosterPage}
                      pageSize={PAGE_SIZE}
                      onPageChange={setRosterPage}
                    />
                  </>
                )}
              </div>
            );
          })()}

          {/* Master Scrutiny & Approval Workflow */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3 dark:border-[#2E3646]">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-5 w-5 text-[#4F46E5] dark:text-cyan-300" />
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Route &amp; Stop Requests
                </h3>
              </div>
              <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-bold text-[#4F46E5] dark:bg-indigo-950/60 dark:text-indigo-300">
                {applications.filter((a) => a.status === 'PENDING' || a.status === 'PENDING_SCRUTINY').length} Pending ({applications.length} Total)
              </span>
            </div>

            <div className="mt-4 space-y-3">
              {applications.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400 italic p-4 text-center rounded-2xl border border-dashed border-slate-200 dark:border-[#2E3646]">
                  No pending requests. All student and faculty requests have been reviewed.
                </p>
              ) : (
                applications.map((app) => (
                  <div
                    key={app.id}
                    className="prismatic-subcard flex flex-wrap items-center justify-between gap-3 rounded-2xl p-4"
                  >
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-xs font-black text-[#4F46E5] dark:text-cyan-300">
                          {app.id}
                        </span>
                        <span className="font-bold text-xs text-slate-900 dark:text-white">
                          {app.studentName} ({app.rollNumber})
                        </span>
                        <span className="rounded-md bg-white px-2 py-0.5 text-[10px] font-bold text-slate-500 dark:bg-[#1E2430] dark:text-slate-400">
                          {app.requestType.replace(/_/g, ' ')}
                        </span>
                      </div>
                      <p className="mt-1 text-xs font-semibold text-slate-900 dark:text-white">
                        {app.title}
                      </p>
                      <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {app.reason}
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
                      {app.status === 'PENDING' || app.status === 'PENDING_SCRUTINY' ? (
                        <>
                          <button
                            type="button"
                            disabled={scrutinyLoadingId === app.id}
                            onClick={() => handleStatusChange(app.id, 'APPROVED')}
                            className="electric-cta rounded-xl px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                          >
                            {scrutinyLoadingId === app.id ? 'Saving...' : 'Approve'}
                          </button>
                          <button
                            type="button"
                            disabled={scrutinyLoadingId === app.id}
                            onClick={() => handleStatusChange(app.id, 'REJECTED')}
                            className="tactile-btn rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300 disabled:opacity-50 cursor-pointer"
                          >
                            {scrutinyLoadingId === app.id ? 'Saving...' : 'Reject'}
                          </button>
                        </>
                      ) : (
                        <span
                          className={`rounded-xl px-3 py-1 text-xs font-bold ${
                            app.status === 'APPROVED'
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                              : 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300'
                          }`}
                        >
                          {app.status}
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Bug & Glitch Reports (Technical Feedback) */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 dark:border-[#2E3646]">
              <div>
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Bug &amp; Glitch Reports (Technical Feedback)
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  Live issue reports sent by Students, Faculty, Parents, and Drivers.
                </p>
              </div>
              <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-bold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                {technicalFeedbackList.filter((f) => f.status !== 'RESOLVED').length} Open ({technicalFeedbackList.length} Total)
              </span>
            </div>
            <div className="mt-4 space-y-2.5">
              {technicalFeedbackList.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-slate-200 p-4 text-center text-xs italic text-slate-500 dark:border-[#2E3646] dark:text-slate-400">
                  No technical bugs or glitches reported yet.
                </p>
              ) : (
                technicalFeedbackList
                  .slice(
                    (Math.min(techFeedbackPage, Math.max(1, Math.ceil(technicalFeedbackList.length / PAGE_SIZE))) - 1) * PAGE_SIZE,
                    Math.min(techFeedbackPage, Math.max(1, Math.ceil(technicalFeedbackList.length / PAGE_SIZE))) * PAGE_SIZE
                  )
                  .map((fb) => (
                    <div key={fb.id} className="prismatic-subcard rounded-2xl p-3.5 text-xs space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-mono text-[10px] font-bold text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                            {fb.category}
                          </span>
                          <span className="font-bold text-slate-900 dark:text-white">
                            {fb.reporter_name || fb.reporter_sub} ({fb.reporter_role})
                          </span>
                          <span className="text-[10px] text-slate-500 dark:text-slate-400">
                            Screen: {fb.screen}{(fb.ts || fb.created_at) ? ` • ${new Date(fb.ts || fb.created_at).toLocaleString('en-IN')}` : ''}
                          </span>
                        </div>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[10px] font-extrabold ${
                            fb.status === 'RESOLVED'
                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                              : fb.status === 'IN_PROGRESS'
                              ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                              : 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                          }`}
                        >
                          {fb.status || 'OPEN'}
                        </span>
                      </div>
                      <p className="text-slate-700 dark:text-slate-200">{fb.description}</p>
                      {fb.admin_note && (
                        <p className="text-[11px] font-semibold text-indigo-700 dark:text-cyan-300">
                          Admin Note: {fb.admin_note}
                        </p>
                      )}
                      {fb.status !== 'RESOLVED' && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <input
                            type="text"
                            value={feedbackNoteById[fb.id] ?? fb.admin_note ?? ''}
                            onChange={(e) => setFeedbackNoteById((prev) => ({ ...prev, [fb.id]: e.target.value }))}
                            placeholder="Optional admin note..."
                            className="flex-1 min-w-[180px] rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                          />
                          {fb.status !== 'IN_PROGRESS' && (
                            <button
                              type="button"
                              onClick={async () => {
                                const res = await excelService.adminUpdateTechnicalFeedback(
                                  fb.id,
                                  'IN_PROGRESS',
                                  feedbackNoteById[fb.id] || ''
                                );
                                if (res.success) {
                                  pushToast('info', 'Marked In Progress', `Report #${fb.id} marked In Progress.`);
                                  const rows = await excelService.listTechnicalFeedback();
                                  setTechnicalFeedbackList(Array.isArray(rows) ? rows : []);
                                } else {
                                  pushToast('danger', 'Update Failed', res.message || 'Could not update report status.');
                                }
                              }}
                              className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-[11px] font-bold text-amber-800 hover:bg-amber-100 dark:border-amber-700/60 dark:bg-amber-950/50 dark:text-amber-200 dark:hover:bg-amber-900/60 cursor-pointer"
                            >
                              In Progress
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await excelService.adminUpdateTechnicalFeedback(
                                fb.id,
                                'RESOLVED',
                                feedbackNoteById[fb.id] || 'Fixed by Transport Admin'
                              );
                              if (res.success) {
                                pushToast('success', 'Report Resolved', `Report #${fb.id} resolved.`);
                                const rows = await excelService.listTechnicalFeedback();
                                setTechnicalFeedbackList(Array.isArray(rows) ? rows : []);
                              } else {
                                pushToast('danger', 'Update Failed', res.message || 'Could not resolve report.');
                              }
                            }}
                            className="electric-cta rounded-xl px-3 py-1.5 text-[11px] font-bold text-white cursor-pointer"
                          >
                            Mark Resolved
                          </button>
                        </div>
                      )}
                    </div>
                  ))
              )}
            </div>
            <PaginationControls
              totalItems={technicalFeedbackList.length}
              page={techFeedbackPage}
              pageSize={PAGE_SIZE}
              onPageChange={setTechFeedbackPage}
            />
          </div>

          {/* Authorized Admin Access Management */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3.5 dark:border-[#2E3646]">
              <div>
                <div className="flex items-center gap-2">
                  <Key className="h-4 w-4 text-[#4F46E5] dark:text-cyan-300" />
                  <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                    Authorized Admin Access Accounts
                  </h3>
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  Grant Admin portal login credentials to additional HODs, supervisors, or coordinators.
                </p>
              </div>
              <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-bold text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                {adminAccounts.filter((a) => a.active).length} Active
              </span>
            </div>

            <form onSubmit={handleGrantAdminAccess} className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-4">
              <input
                type="text"
                value={newAdminId}
                onChange={(e) => setNewAdminId(e.target.value)}
                placeholder="Admin ID / Email"
                className="rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-2 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                required
              />
              <input
                type="text"
                value={newAdminName}
                onChange={(e) => setNewAdminName(e.target.value)}
                placeholder="Full Name (e.g. HOD CSE)"
                className="rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-2 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                required
              />
              <input
                type="password"
                value={newAdminPassword}
                onChange={(e) => setNewAdminPassword(e.target.value)}
                placeholder="Password (min 8 chars)"
                minLength={8}
                className="rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                required
              />
              <button
                type="submit"
                disabled={isGrantingAdmin}
                className="electric-cta rounded-xl px-3.5 py-2 text-xs font-extrabold text-white disabled:opacity-50 cursor-pointer"
              >
                {isGrantingAdmin ? 'Granting...' : 'Grant Admin Access'}
              </button>
            </form>

            {adminAccounts.length > 0 && (
              <div className="mt-4 space-y-2">
                {adminAccounts.map((adm) => {
                  const isSelf =
                    adm.adminId.toUpperCase() === String(currentUser?.id || '').toUpperCase();
                  return (
                    <div
                      key={`${adm.source}-${adm.adminId}`}
                      className="prismatic-subcard flex flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-black text-[#4F46E5] dark:text-cyan-300">
                            {adm.adminId}
                          </span>
                          <span className="text-xs font-bold text-slate-900 dark:text-white">
                            {adm.name}
                          </span>
                          <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-[10px] font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                            {adm.source}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                              adm.active
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                : 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300'
                            }`}
                          >
                            {adm.active ? 'ACTIVE' : 'REVOKED'}
                          </span>
                        </div>
                        {adm.createdBy && (
                          <p className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                            Granted by {adm.createdBy}
                          </p>
                        )}
                      </div>

                      {adm.source === 'DATABASE' && (
                        <button
                          type="button"
                          disabled={togglingAdminId === adm.adminId || (adm.active && isSelf)}
                          onClick={() => void handleToggleAdminStatus(adm.adminId, !adm.active)}
                          className={`tactile-btn rounded-xl px-3 py-1 text-[11px] font-extrabold disabled:opacity-45 cursor-pointer ${
                            adm.active
                              ? 'border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300'
                              : 'border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
                          }`}
                        >
                          {adm.active ? (isSelf ? 'Current Session' : 'Revoke') : 'Restore'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {adminTab === 'FLEET' && (
        <div className="animate-panel-in space-y-4">
          {/* Multi-Route Quick Fleet Switcher Strip */}
          <div className="prismatic-card rounded-3xl p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
              <span className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Fleet Overview ({buses.length} Routes)
              </span>
              <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                Click a route to inspect live map &amp; dispatch
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-2">
              {buses.map((b) => {
                const selected = b.routeId === activeRouteId;
                const live = b.status === 'ON_ROUTE' || b.status === 'BREAKDOWN_RESCUE_ACTIVE';
                return (
                  <button
                    key={b.routeId}
                    type="button"
                    onClick={() => setActiveRouteId(b.routeId)}
                    className={`rounded-2xl border p-2 text-left transition cursor-pointer ${
                      selected
                        ? 'border-[#4F46E5] bg-indigo-50/90 dark:border-cyan-400 dark:bg-indigo-950/60'
                        : 'border-slate-200/80 bg-[#F7F9FF] hover:bg-white dark:border-[#2E3646] dark:bg-[#141821]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-extrabold text-slate-900 dark:text-white">{b.routeNumber}</span>
                      <span className={`h-2 w-2 rounded-full ${live ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}`} />
                    </div>
                    <p className="mt-0.5 text-[10px] font-semibold text-slate-500 dark:text-slate-400 truncate">
                      {b.driverName || 'Assigned Driver'}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Live GPS Fleet Radar Corridor Card */}
          <div className="prismatic-card overflow-hidden rounded-3xl">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 p-3.5 dark:border-[#2E3646]">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-[#06B6D4] shadow-[0_0_8px_rgba(6,182,212,0.85)] animate-pulse" />
                <span className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Live Route Overview • {activeBus.routeNumber}
                </span>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <select
                  aria-label="Select route on map"
                  value={activeRouteId}
                  onChange={(e) => setActiveRouteId(e.target.value)}
                  className="rounded-xl border border-slate-200 bg-[#F7F9FF] px-2.5 py-1 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  {buses.map((b) => (
                    <option key={b.routeId} value={b.routeId}>
                      {b.routeNumber} — {b.routeName.split('—')[0].trim()}
                    </option>
                  ))}
                </select>
                <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[10px] font-extrabold text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                  Live Route Map
                </span>
              </div>
            </div>

            <div className="p-2.5 sm:p-3 bg-[#F7F9FF] dark:bg-[#141821]">
              <MetroSchematicMap activeBus={activeBus} />
            </div>
          </div>

          {/* Driver Swap, PIN Reset & Remote Dispatch Controls */}
          <div className="prismatic-card rounded-3xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 dark:border-[#2E3646]">
              <div>
                <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Driver Dispatch, Swap &amp; Remote Trip Control ({activeBus.routeNumber})
                </h2>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Current Driver: <b className="text-slate-900 dark:text-white">{activeBus.driverName}</b> • Status:{' '}
                  <b className="text-[#4F46E5] dark:text-cyan-300">{activeBus.status}</b>
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {(() => {
                  const isBusRunningStatus =
                    activeBus.status === 'ON_ROUTE' ||
                    activeBus.status === 'BREAKDOWN_RESCUE_ACTIVE' ||
                    activeBus.status === 'REROUTED_SKIP_AREA';
                  return (
                    <button
                      type="button"
                      disabled={isRemoteTripUpdating}
                      onClick={async () => {
                        setIsRemoteTripUpdating(true);
                        const nextRunning = !isBusRunningStatus;
                        const ok = await excelService.setTripRunning(nextRunning, activeRouteId);
                        setIsRemoteTripUpdating(false);
                        pushToast(
                          ok ? 'success' : 'danger',
                          ok ? (nextRunning ? 'Trip Started Remotely' : 'Trip Ended Remotely') : 'Remote Update Failed',
                          ok ? `${activeBus.routeNumber} trip state updated.` : 'Could not update trip state.'
                        );
                      }}
                      className="electric-cta rounded-xl px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                    >
                      {isBusRunningStatus ? 'End Trip Remotely' : 'Start Trip Remotely'}
                    </button>
                  );
                })()}
                {[0, 5, 10, 20].map((min) => (
                  <button
                    key={min}
                    type="button"
                    disabled={isRemoteTripUpdating}
                    onClick={async () => {
                      setIsRemoteTripUpdating(true);
                      const ok = await excelService.setTripDelay(min, activeRouteId);
                      setIsRemoteTripUpdating(false);
                      pushToast(
                        ok ? (min > 0 ? 'warning' : 'success') : 'danger',
                        ok ? (min > 0 ? `+${min}m Delay Set` : 'Marked On-Time') : 'Delay Failed',
                        ok ? `Updated delay for ${activeBus.routeNumber}.` : 'Could not broadcast delay.'
                      );
                    }}
                    className="tactile-btn rounded-xl border border-slate-200 bg-[#F7F9FF] px-2.5 py-1.5 text-[11px] font-bold text-slate-800 hover:bg-indigo-50 dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer"
                  >
                    {min === 0 ? 'On Time' : `+${min}m`}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!swapDriverInput.trim()) return;
                  setIsSwappingDriver(true);
                  const res = await excelService.swapRouteDriver(activeRouteId, swapDriverInput.trim());
                  setIsSwappingDriver(false);
                  if (res.success) {
                    pushToast('success', 'Driver Swapped', `${activeBus.routeNumber} assigned to ${res.driverName}.`);
                    setSwapDriverInput('');
                  } else {
                    pushToast('danger', 'Swap Failed', 'Could not swap route driver.');
                  }
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={swapDriverInput}
                  onChange={(e) => setSwapDriverInput(e.target.value)}
                  placeholder="Relief driver full name..."
                  className="flex-1 rounded-xl border border-slate-200 bg-[#F7F9FF] px-3 py-2 text-xs font-semibold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                  maxLength={80}
                />
                <button
                  type="submit"
                  disabled={isSwappingDriver || !swapDriverInput.trim()}
                  className="tactile-btn rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-bold text-white disabled:opacity-50 dark:bg-white/10 cursor-pointer"
                >
                  {isSwappingDriver ? 'Saving...' : 'Swap Driver'}
                </button>
              </form>

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!/^\d{6,12}$/.test(driverPinInput.trim())) {
                    pushToast('warning', 'Invalid PIN', 'Enter a 6 to 12 digit PIN.');
                    return;
                  }
                  setIsResettingDriverPin(true);
                  const res = await excelService.resetRouteDriverPin(activeRouteId, driverPinInput.trim());
                  setIsResettingDriverPin(false);
                  if (res.success) {
                    pushToast('success', 'Driver PIN Updated', `New PIN activated for ${activeBus.routeNumber}.`);
                    setDriverPinInput('');
                  } else {
                    pushToast('danger', 'PIN Reset Failed', res.message || 'Could not update driver PIN.');
                  }
                }}
                className="flex gap-2"
              >
                <input
                  type="password"
                  inputMode="numeric"
                  value={driverPinInput}
                  onChange={(e) => setDriverPinInput(e.target.value.replace(/\D/g, '').slice(0, 12))}
                  placeholder="New Driver PIN (6+ digits)"
                  className="flex-1 rounded-xl border border-slate-200 bg-[#F7F9FF] px-3 py-2 font-mono text-xs font-bold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                />
                <button
                  type="submit"
                  disabled={isResettingDriverPin || driverPinInput.length < 6}
                  className="tactile-btn rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-bold text-[#4F46E5] disabled:opacity-50 dark:border-indigo-700/50 dark:bg-indigo-950/50 dark:text-cyan-300 cursor-pointer"
                >
                  {isResettingDriverPin ? 'Updating...' : 'Set Driver PIN'}
                </button>
              </form>
            </div>
          </div>

          {/* Route Selector & Optimization Status / Area Attendance Matrix */}
          {!ENABLE_AREA_SKIPPING ? (
            <div className="prismatic-card rounded-3xl p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-50 to-cyan-50 text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                    <Navigation className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-sm font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                        Fleet Route Status
                      </h2>
                      <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[10px] font-bold text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                        {activeRouteRosterSummary}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      Phase 1 Pilot Policy: Area-skipping is disabled — all stops remain active. Enable via{' '}
                      <code className="font-mono text-[11px] font-semibold text-[#4F46E5] dark:text-cyan-300">
                        VITE_ENABLE_AREA_SKIPPING=true
                      </code>{' '}
                      for Phase 2.
                    </p>
                  </div>
                </div>

                <select
                  aria-label="Select fleet route"
                  value={activeRouteId}
                  onChange={(e) => setActiveRouteId(e.target.value)}
                  className="rounded-xl border border-slate-200 bg-[#F7F9FF] px-3 py-1.5 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  {buses.map((b) => (
                    <option key={b.routeId} value={b.routeId}>
                      {b.routeNumber} ({b.routeName})
                    </option>
                  ))}
                </select>
              </div>
            </div>
          ) : (
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4 dark:border-[#2E3646]">
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-50 to-cyan-50 text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                  <Navigation className="h-4 w-4" />
                </span>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-sm font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                      Route Optimization &amp; Area Attendance Matrix
                    </h2>
                    <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[10px] font-bold text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                      {activeRouteRosterSummary}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Bypasses area clusters when 100% of registered riders have active absences.
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2.5 flex-wrap">
                <select
                  value={activeRouteId}
                  onChange={(e) => setActiveRouteId(e.target.value)}
                  className="rounded-xl border border-slate-200 bg-[#F7F9FF] px-3 py-1.5 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  {buses.map((b) => (
                    <option key={b.routeId} value={b.routeId}>
                      {b.routeNumber} ({b.routeName})
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => toggleRoutePlanLock(activeRouteId, !routeOptimizationPlan?.locked)}
                  className={`flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                    routeOptimizationPlan?.locked
                      ? 'bg-amber-100 text-amber-900 border border-amber-300 hover:bg-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800'
                      : 'electric-cta text-white'
                  }`}
                >
                  {routeOptimizationPlan?.locked ? (
                    <>
                      <Lock className="h-3.5 w-3.5" />
                      <span>Locked (1h Pre-Departure) — Unlock</span>
                    </>
                  ) : (
                    <>
                      <Unlock className="h-3.5 w-3.5" />
                      <span>Open (Lock Overnight Plan)</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:border-[#2E3646] dark:text-slate-400">
                    <th className="pb-2">Area Cluster</th>
                    <th className="pb-2">Stops</th>
                    <th className="pb-2 text-center">Registered</th>
                    <th className="pb-2 text-center">Absent</th>
                    <th className="pb-2 text-center">Coming</th>
                    <th className="pb-2 text-center">Status</th>
                    <th className="pb-2 text-right">Admin Override</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#2E3646]">
                  {(routeOptimizationPlan?.clusters || []).map((cluster: any) => {
                    const isOverridden =
                      Array.isArray(routeOptimizationPlan?.overrideKeepClusters) &&
                      routeOptimizationPlan.overrideKeepClusters.includes(cluster.clusterId);
                    return (
                      <tr key={cluster.clusterId} className="hover:bg-indigo-50/40 dark:hover:bg-white/[0.02]">
                        <td className="py-2.5 font-bold text-slate-900 dark:text-white">
                          {cluster.clusterName}
                        </td>
                        <td className="py-2.5 text-slate-500 dark:text-slate-400">
                          {(cluster.stops || []).map((s: any) => s.shortName || s.name).join(' • ')}
                        </td>
                        <td className="py-2.5 text-center font-mono font-semibold">
                          <div>{cluster.totalRegisteredStudents || cluster.totalStudents}</div>
                          {(cluster.facultyCount > 0 || cluster.studentCount > 0) && (
                            <div className="text-[10px] text-slate-500 dark:text-slate-400">
                              {cluster.studentCount || 0}S • {cluster.facultyCount || 0}F
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 text-center font-mono font-bold text-amber-600 dark:text-amber-400">
                          {cluster.absentStudents}
                        </td>
                        <td className="py-2.5 text-center font-mono font-bold text-emerald-600 dark:text-emerald-400">
                          {cluster.comingStudents}
                        </td>
                        <td className="py-2.5 text-center">
                          {cluster.isCampus ? (
                            <span className="rounded-full bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 px-2 py-0.5 text-[10px] font-bold">
                              CAMPUS HUB
                            </span>
                          ) : cluster.isSkipped ? (
                            <span className="rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 px-2 py-0.5 text-[10px] font-bold">
                              BYPASS (0 Riders)
                            </span>
                          ) : isOverridden ? (
                            <span className="rounded-full bg-indigo-100 text-[#4F46E5] dark:bg-indigo-950 dark:text-indigo-300 px-2 py-0.5 text-[10px] font-bold">
                              FORCE KEPT
                            </span>
                          ) : (
                            <span className="rounded-full bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 px-2 py-0.5 text-[10px] font-bold">
                              ACTIVE STOP
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 text-right">
                          {!cluster.isCampus && (
                            <button
                              type="button"
                              onClick={() => setClusterOptimizationOverride(activeRouteId, cluster.clusterId, !isOverridden)}
                              className={`tactile-btn rounded-lg px-2.5 py-1 text-[11px] font-bold transition cursor-pointer ${
                                isOverridden
                                  ? 'bg-indigo-100 text-[#4F46E5] hover:bg-indigo-200 dark:bg-indigo-950/70 dark:text-indigo-300'
                                  : 'border border-slate-200 bg-[#F7F9FF] text-slate-800 hover:bg-white dark:border-[#2E3646] dark:bg-[#141821] dark:text-white'
                              }`}
                            >
                              {isOverridden ? 'Clear Keep Override' : 'Force Keep Stop'}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
          )}

          {/* Live Incident Queue */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3 dark:border-[#2E3646]">
              <div className="flex items-center gap-2">
                <AlertTriangle className={`h-5 w-5 ${activeIncidentsCount > 0 ? 'text-rose-500 animate-bounce' : 'text-slate-400'}`} />
                <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Live Incident Queue ({activeIncidentsCount} Open)
                </h2>
              </div>
              <button
                type="button"
                onClick={reloadData}
                className="text-xs font-bold text-[#4F46E5] hover:underline dark:text-cyan-300 cursor-pointer"
              >
                Refresh Feed
              </button>
            </div>

            <div className="mt-3.5 space-y-2.5">
              {incidents.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400 italic p-2">
                  No incidents reported today. All routes operating under normal conditions.
                </p>
              ) : (() => {
                const sorted = [...incidents].sort(
                  (a, b) => Number(Boolean(b.open)) - Number(Boolean(a.open)) || (b.ts || 0) - (a.ts || 0)
                );
                const clampedIncidentsPage = Math.min(incidentsPage, Math.max(1, Math.ceil(sorted.length / 10)));
                const paged = sorted.slice((clampedIncidentsPage - 1) * 10, clampedIncidentsPage * 10);
                return (
                  <>
                    {paged.map((inc) => (
                      <div
                        key={inc.id}
                        className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-3.5 ${
                          inc.open
                            ? 'border-rose-300 bg-rose-50/70 dark:bg-rose-950/30'
                            : 'prismatic-subcard opacity-60'
                        }`}
                      >
                        <div>
                          <div className="flex items-center gap-2">
                            <span
                              className={`rounded-md px-2 py-0.5 text-[10px] font-black uppercase ${
                                inc.kind === 'SOS' ? 'bg-rose-600 text-white' : 'bg-amber-500 text-white'
                              }`}
                            >
                              {inc.kind}
                            </span>
                            <span className="font-extrabold text-xs text-slate-900 dark:text-white">
                              {inc.route_id} • Reported by {inc.who}
                            </span>
                            <span className="text-[10px] text-slate-500 dark:text-slate-400">
                              {new Date(inc.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">{inc.msg}</p>
                        </div>

                        {inc.open ? (
                          <button
                            type="button"
                            disabled={busyActionKey === `inc-${inc.id}`}
                            onClick={() => handleResolveIncident(inc.id)}
                            className="tactile-btn flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-extrabold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            <span>{busyActionKey === `inc-${inc.id}` ? 'Saving...' : 'Mark Resolved'}</span>
                          </button>
                        ) : (
                          <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400">✓ Resolved</span>
                        )}
                      </div>
                    ))}
                    <PaginationControls
                      totalItems={sorted.length}
                      page={clampedIncidentsPage}
                      pageSize={10}
                      onPageChange={setIncidentsPage}
                    />
                  </>
                );
              })()}
            </div>
          </div>

          {/* Announcements Composer */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex items-center gap-2 border-b border-slate-100 pb-3 dark:border-[#2E3646]">
              <Bell className="h-5 w-5 text-[#4F46E5] dark:text-cyan-300" />
              <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                Campus Route Announcements Composer
              </h2>
            </div>

            <form onSubmit={handlePostAnnouncement} className="mt-3.5 space-y-3">
              <div className="flex flex-wrap gap-2">
                <select
                  value={newAnnouncementRoute}
                  onChange={(e) => setNewAnnouncementRoute(e.target.value)}
                  className="rounded-xl border border-slate-200 bg-[#F7F9FF] px-3 py-2 text-xs font-bold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  <option value="ALL">Broadcast to All Routes</option>
                  {buses.map((b) => (
                    <option key={b.routeId} value={b.routeId}>
                      {b.routeNumber} ({b.routeName.split('—')[0].trim()})
                    </option>
                  ))}
                </select>

                <input
                  type="text"
                  value={newAnnouncementText}
                  onChange={(e) => setNewAnnouncementText(e.target.value)}
                  placeholder="e.g. Warangal Highway heavy rain advisory: Bus arriving with 10m caution."
                  className="flex-1 min-w-[240px] rounded-xl border border-slate-200 bg-[#F7F9FF] px-3 py-2 text-xs text-slate-900 outline-none focus:border-[#4F46E5] dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                  maxLength={280}
                  required
                />

                <button
                  type="submit"
                  disabled={isPostingAnnouncement || !newAnnouncementText.trim()}
                  className="electric-cta flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>{isPostingAnnouncement ? 'Broadcasting...' : 'Publish'}</span>
                </button>
              </div>
            </form>

            {announcements.length > 0 && (() => {
              const clampedAnnouncementsPage = Math.min(announcementsPage, Math.max(1, Math.ceil(announcements.length / 8)));
              return (
              <div className="mt-4 space-y-2 border-t border-slate-100 pt-3 dark:border-[#2E3646]">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Active Notices Shown to Students &amp; Parents ({announcements.length}):
                </p>
                {announcements
                  .slice((clampedAnnouncementsPage - 1) * 8, clampedAnnouncementsPage * 8)
                  .map((ann) => (
                  <div
                    key={ann.id}
                    className="prismatic-subcard flex items-center justify-between rounded-xl p-2.5 text-xs"
                  >
                    <div>
                      <span className="font-bold text-[#4F46E5] dark:text-cyan-300">[{ann.route_id}]:</span>{' '}
                      <span className="text-slate-900 dark:text-white">{ann.msg}</span>
                      <span className="ml-2 text-[10px] text-slate-500 dark:text-slate-400">
                        {new Date(ann.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busyActionKey === `ann-${ann.id}`}
                      onClick={() => handleDeleteAnnouncement(ann.id)}
                      className="p-1.5 text-slate-400 hover:text-rose-500 disabled:opacity-40 cursor-pointer"
                      aria-label="Delete Announcement"
                      title="Delete Announcement"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
                <PaginationControls
                  totalItems={announcements.length}
                  page={clampedAnnouncementsPage}
                  pageSize={8}
                  onPageChange={setAnnouncementsPage}
                />
              </div>
              );
            })()}
          </div>
        </div>
      )}

      {adminTab === 'LOGS' && (
        <div className="animate-panel-in space-y-4">
          {/* Live Server Health Strip */}
          <div className="prismatic-card rounded-3xl p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-50 to-cyan-50 text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                  <Activity className="h-4 w-4" />
                </span>
                <div>
                  <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                    Live Server Health &amp; Diagnostics
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Real-time SSE streams, SQLite WAL storage, and backups.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <div className="prismatic-subcard flex items-center gap-1.5 rounded-xl px-2.5 py-1">
                  <Radio className="h-3.5 w-3.5 text-[#06B6D4] animate-pulse" />
                  <span className="text-slate-500 dark:text-slate-400">SSE:</span>
                  <span className="font-bold text-slate-900 dark:text-white">{serverHealth?.activeSseClients ?? 0}</span>
                </div>

                <div className="prismatic-subcard flex items-center gap-1.5 rounded-xl px-2.5 py-1">
                  <span className="text-slate-500 dark:text-slate-400">Routes:</span>
                  <span className="font-bold text-emerald-600 dark:text-emerald-400">{serverHealth?.liveRoutes ?? 0} live</span>
                  {serverHealth?.staleRoutes && serverHealth.staleRoutes.length > 0 && (
                    <span className="font-bold text-amber-600 dark:text-amber-400">({serverHealth.staleRoutes.length} stale)</span>
                  )}
                </div>

                <div className="prismatic-subcard flex items-center gap-1.5 rounded-xl px-2.5 py-1">
                  <HardDrive className="h-3.5 w-3.5 text-[#4F46E5]" />
                  <span className="text-slate-500 dark:text-slate-400">WAL:</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-white">
                    {serverHealth ? (serverHealth.walBytes < 1024 ? `${serverHealth.walBytes} B` : `${(serverHealth.walBytes / 1024).toFixed(1)} KB`) : '0 B'}
                  </span>
                </div>

                <div className="prismatic-subcard flex items-center gap-1.5 rounded-xl px-2.5 py-1">
                  <span className="text-slate-500 dark:text-slate-400">Last Backup:</span>
                  <span className="font-bold text-slate-900 dark:text-white">
                    {serverHealth?.lastBackupAt ? new Date(serverHealth.lastBackupAt).toLocaleTimeString() : 'None'}
                  </span>
                </div>

                {serverHealth?.tursoSync?.enabled && (
                  <div className="prismatic-subcard flex items-center gap-1.5 rounded-xl px-2.5 py-1">
                    <span className="text-slate-500 dark:text-slate-400">Cloud Sync:</span>
                    <span
                      className={`font-bold ${
                        serverHealth.tursoSync.restoreBlocked
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-emerald-600 dark:text-emerald-400'
                      }`}
                    >
                      {serverHealth.tursoSync.restoreBlocked ? 'BLOCKED (Restart)' : 'Turso Active'}
                    </span>
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleCreateBackup}
                  disabled={isBackupLoading}
                  className="electric-cta flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                >
                  <Database className="h-3.5 w-3.5" />
                  <span>{isBackupLoading ? 'Backing Up...' : 'SQLite WAL Backup'}</span>
                </button>

                <button
                  type="button"
                  onClick={fetchHealth}
                  disabled={isHealthRefreshing}
                  title="Refresh Server Health"
                  className="tactile-btn rounded-xl border border-slate-200 bg-[#F7F9FF] p-1.5 text-slate-700 hover:bg-indigo-50 dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer"
                >
                  <RotateCcw className={`h-3.5 w-3.5 ${isHealthRefreshing ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>
          </div>

          {/* Bulk Onboard Roster (.xlsx) & SQLite WAL Backup */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4 dark:border-[#2E3646]">
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-50 to-cyan-50 text-[#4F46E5] dark:bg-indigo-950/60 dark:text-cyan-300">
                  <Upload className="h-4 w-4" />
                </span>
                <div>
                  <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                    Bulk Onboard Roster (.xlsx) &amp; System Backup
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Onboard up to 500 riders via .xlsx/.csv with activation PINs and SQLite WAL backups.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleBulkFileChange}
                  accept=".xlsx,.xls,.csv"
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isImportingRoster}
                  className="electric-cta flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>{isImportingRoster ? 'Parsing Sheet...' : 'Bulk Onboard Roster (.xlsx)'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleCreateBackup}
                  disabled={isBackupLoading}
                  className="tactile-btn flex items-center gap-1.5 rounded-xl border border-slate-200 bg-[#F7F9FF] px-3.5 py-2 text-xs font-bold text-slate-800 hover:bg-indigo-50 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white cursor-pointer"
                >
                  <Database className="h-3.5 w-3.5 text-[#4F46E5]" />
                  <span>{isBackupLoading ? 'Backing Up...' : 'Create SQLite WAL Backup'}</span>
                </button>
              </div>
            </div>

            {bulkImportResult && (
              <div className="mt-4 rounded-2xl border border-indigo-200 bg-indigo-50/60 p-4 dark:border-indigo-900/60 dark:bg-indigo-950/30">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                  <div>
                    <h4 className="text-xs font-extrabold text-indigo-950 dark:text-indigo-200 flex items-center gap-1.5">
                      <Key className="h-4 w-4 text-[#4F46E5] dark:text-cyan-300" />
                      <span>One-Time Rider Activation PINs ({bulkImportResult.createdCount} Accounts Created)</span>
                    </h4>
                    <p className="text-[11px] text-indigo-700 dark:text-indigo-300 mt-0.5">
                      {bulkImportResult.skippedExistingCount} existing preserved • {bulkImportResult.errors?.length || 0} errors skipped.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleDownloadPinsCsv}
                      className="electric-cta flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-bold text-white cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Download Onboarding PINs (CSV)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setBulkImportResult(null)}
                      className="tactile-btn rounded-xl border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-bold text-[#4F46E5] hover:bg-indigo-50 dark:border-indigo-800 dark:bg-[#1E2430] dark:text-indigo-300 cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>

                {bulkImportResult.credentials && bulkImportResult.credentials.length > 0 && (
                  <div className="overflow-x-auto max-h-64 rounded-xl border border-indigo-200 bg-white dark:border-indigo-900 dark:bg-[#141821]">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 bg-[#F7F9FF] dark:bg-[#1E2430] text-slate-600 dark:text-slate-300 font-bold border-b border-slate-200 dark:border-[#2E3646]">
                        <tr>
                          <th className="px-3 py-2">Roll Number</th>
                          <th className="px-3 py-2">Name</th>
                          <th className="px-3 py-2">Route</th>
                          <th className="px-3 py-2">Stop</th>
                          <th className="px-3 py-2">Role</th>
                          <th className="px-3 py-2">Activation PIN</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-[#2E3646] font-medium">
                        {bulkImportResult.credentials.map((c, idx) => (
                          <tr key={idx}>
                            <td className="px-3 py-1.5 font-mono font-bold text-slate-900 dark:text-white">{c.rollNumber}</td>
                            <td className="px-3 py-1.5 text-slate-700 dark:text-slate-300">{c.name}</td>
                            <td className="px-3 py-1.5 uppercase text-slate-500 dark:text-slate-400">{c.routeId}</td>
                            <td className="px-3 py-1.5 text-slate-500 dark:text-slate-400">{c.pickupStop}</td>
                            <td className="px-3 py-1.5">
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                  c.riderType === 'FACULTY'
                                    ? 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300'
                                    : 'bg-indigo-100 text-[#4F46E5] dark:bg-indigo-950 dark:text-indigo-300'
                                }`}
                              >
                                {c.riderType}
                              </span>
                            </td>
                            <td className="px-3 py-1.5">
                              <span className="font-mono font-extrabold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 dark:text-emerald-300 dark:bg-emerald-950 dark:border-emerald-800">
                                {c.temporaryPassword}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 1-Click CSV Export Bar */}
          <div className="prismatic-card rounded-3xl p-4 sm:p-5">
            <div className="flex items-center gap-2 mb-3">
              <Download className="h-4 w-4 text-[#4F46E5] dark:text-cyan-300" />
              <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                1-Click Administrative CSV Data Exports
              </h3>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => handleDownloadCsv('incidents')}
                className="tactile-btn rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-indigo-50 hover:text-[#4F46E5] dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer"
              >
                Export Incidents (CSV)
              </button>
              <button
                type="button"
                onClick={() => handleDownloadCsv('feedback')}
                className="tactile-btn rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-indigo-50 hover:text-[#4F46E5] dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer"
              >
                Export Feedback (CSV)
              </button>
              <button
                type="button"
                onClick={() => handleDownloadCsv('absences')}
                className="tactile-btn rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-indigo-50 hover:text-[#4F46E5] dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer"
              >
                Export Absences (CSV)
              </button>
              <button
                type="button"
                onClick={() => handleDownloadCsv('lost')}
                className="tactile-btn rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-indigo-50 hover:text-[#4F46E5] dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer"
              >
                Export Lost &amp; Found (CSV)
              </button>
              <button
                type="button"
                onClick={() => handleDownloadCsv('boardings')}
                className="tactile-btn rounded-xl border border-slate-200/80 bg-[#F7F9FF] px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-indigo-50 hover:text-[#4F46E5] dark:border-[#2E3646] dark:bg-[#141821] dark:text-slate-200 cursor-pointer"
              >
                Export Boarding Roster (CSV)
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleDownloadCsv('driver_utility', {
                    routeId: reportRouteFilter || undefined,
                    date: reportDateFilter || undefined,
                  })
                }
                className="electric-cta rounded-xl px-3 py-1.5 text-xs font-bold text-white cursor-pointer"
              >
                Export Driver Utility CSV
              </button>
            </div>
          </div>

          {/* Lost & Found Desk & Student Ride Feedback Dual Grid */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="prismatic-card rounded-3xl p-5">
              <div className="flex items-center gap-2 border-b border-slate-100 pb-3 dark:border-[#2E3646]">
                <PackageSearch className="h-5 w-5 text-[#4F46E5] dark:text-cyan-300" />
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Campus Lost &amp; Found Desk
                </h3>
              </div>
              <div className="mt-3.5 space-y-2.5 max-h-56 overflow-y-auto">
                {lostItems.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400 italic p-2">
                    No items reported missing today.
                  </p>
                ) : (
                  lostItems.map((item) => (
                    <div
                      key={item.id}
                      className="prismatic-subcard flex items-center justify-between rounded-xl p-2.5 text-xs"
                    >
                      <div>
                        <p className="font-bold text-slate-900 dark:text-white">{item.msg}</p>
                        <p className="text-[10px] text-slate-500 dark:text-slate-400">
                          Reported by {item.who} • {new Date(item.ts).toLocaleDateString('en-IN')}
                        </p>
                      </div>
                      {item.open ? (
                        <button
                          type="button"
                          disabled={busyActionKey === `lost-${item.id}`}
                          onClick={() => handleResolveLost(item.id)}
                          className="tactile-btn rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                        >
                          {busyActionKey === `lost-${item.id}` ? 'Saving...' : 'Returned'}
                        </button>
                      ) : (
                        <span className="text-[11px] font-bold text-emerald-600">✓ Returned</span>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="prismatic-card rounded-3xl p-5">
              <div className="flex items-center gap-2 border-b border-slate-100 pb-3 dark:border-[#2E3646]">
                <Star className="h-5 w-5 text-amber-500 fill-amber-500" />
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Student Ride Feedback
                </h3>
              </div>
              <div className="mt-3.5 space-y-2.5 max-h-56 overflow-y-auto">
                {feedbackList.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400 italic p-2">
                    No ride ratings submitted yet today.
                  </p>
                ) : (() => {
                  const clampedFeedbackPage = Math.min(feedbackPage, Math.max(1, Math.ceil(feedbackList.length / 10)));
                  return (
                  <>
                    {feedbackList
                      .slice((clampedFeedbackPage - 1) * 10, clampedFeedbackPage * 10)
                      .map((fb) => (
                      <div
                        key={fb.id}
                        className="prismatic-subcard rounded-xl p-2.5 text-xs"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-slate-900 dark:text-white">
                            {fb.student_name} ({fb.roll_number})
                          </span>
                          <span className="font-mono text-amber-500 font-bold">
                            {'★'.repeat(Math.max(0, Math.min(5, Math.round(Number(fb.rating) || 0))))} ({Math.max(0, Math.min(5, Math.round(Number(fb.rating) || 0)))}/5)
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-400">
                          &quot;{fb.msg}&quot;
                        </p>
                      </div>
                    ))}
                    <PaginationControls
                      totalItems={feedbackList.length}
                      page={clampedFeedbackPage}
                      pageSize={10}
                      onPageChange={setFeedbackPage}
                    />
                  </>
                  );
                })()}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Edit User Credentials Modal */}
      {editingRosterRow && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-roster-modal-title"
        >
          <div className="prismatic-card w-full max-w-lg rounded-3xl p-5 shadow-2xl space-y-3.5">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2.5 dark:border-[#2E3646]">
              <h3 id="edit-roster-modal-title" className="text-sm font-extrabold text-slate-900 dark:text-white">
                Edit User Credentials — {editingRosterRow.originalRoll}
              </h3>
              <button
                type="button"
                onClick={() => setEditingRosterRow(null)}
                className="text-xs font-bold text-slate-500 hover:text-slate-800 dark:text-slate-400 cursor-pointer"
              >
                Close
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
              <div>
                <label className="block text-[10px] font-bold text-slate-500">Roll / Faculty ID</label>
                <input
                  type="text"
                  value={editingRosterRow.newRollNumber}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, newRollNumber: e.target.value.toUpperCase() })}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-mono font-bold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-500">Full Name</label>
                <input
                  type="text"
                  value={editingRosterRow.name}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, name: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-bold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-500">User Type</label>
                <select
                  value={editingRosterRow.riderType}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, riderType: e.target.value as 'STUDENT' | 'FACULTY' })}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-bold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  <option value="STUDENT">Student</option>
                  <option value="FACULTY">Faculty / Staff</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-500">Assigned Route</label>
                <select
                  value={editingRosterRow.routeId}
                  onChange={(e) => {
                    const nextRoute = e.target.value;
                    const nextStops = buses.find((b) => b.routeId === nextRoute)?.stops || [];
                    const firstStop =
                      nextStops.find((s) => s.areaClusterId !== 'cluster-campus')?.name ||
                      nextStops[0]?.name ||
                      '';
                    setEditingRosterRow({ ...editingRosterRow, routeId: nextRoute, pickupStop: firstStop });
                  }}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-bold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  {buses.map((b) => (
                    <option key={b.routeId} value={b.routeId}>
                      {b.routeNumber} ({b.routeId})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-500">Pickup Stop</label>
                <select
                  value={editingRosterRow.pickupStop}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, pickupStop: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-bold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  {editingRosterRow.pickupStop && (
                    <option value={editingRosterRow.pickupStop}>{editingRosterRow.pickupStop}</option>
                  )}
                  {(buses.find((b) => b.routeId === editingRosterRow.routeId)?.stops || buses[0]?.stops || [])
                    .filter((st) => st.name !== editingRosterRow.pickupStop)
                    .map((st) => (
                      <option key={st.id} value={st.name}>
                        {st.name}
                      </option>
                    ))}
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-500">Verification Status</label>
                <select
                  value={editingRosterRow.verificationStatus}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, verificationStatus: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 font-bold text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                >
                  <option value="VERIFIED">VERIFIED</option>
                  <option value="PENDING_VERIFICATION">PENDING_VERIFICATION</option>
                  <option value="REJECTED">REJECTED</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-500">Rider Phone</label>
                <input
                  type="text"
                  value={editingRosterRow.phone}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, phone: e.target.value })}
                  placeholder="10-digit rider phone"
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold text-slate-500">Parent / Emergency Phone</label>
                <input
                  type="text"
                  value={editingRosterRow.parentPhone}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, parentPhone: e.target.value })}
                  placeholder="10-digit parent phone"
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[10px] font-bold text-slate-500">Email</label>
                <input
                  type="email"
                  value={editingRosterRow.email}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, email: e.target.value })}
                  placeholder="student@sreenidhi.edu.in"
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                />
              </div>
            </div>
            <div className="text-xs space-y-2">
              <div>
                <label className="block text-[10px] font-bold text-slate-500">
                  Set New Password (optional — leave blank to keep current password)
                </label>
                <input
                  type="password"
                  value={editingRosterRow.newPassword}
                  onChange={(e) => setEditingRosterRow({ ...editingRosterRow, newPassword: e.target.value })}
                  placeholder="Min 8 characters to overwrite password"
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-slate-900 dark:border-[#2E3646] dark:bg-[#141821] dark:text-white"
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-dashed border-indigo-200/80 p-2.5 dark:border-[#2E3646]">
                <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  Or issue a one-time Temporary PIN (forces user change on next sign-in)
                </span>
                <button
                  type="button"
                  disabled={isIssuingTempPw}
                  onClick={async () => {
                    setIsIssuingTempPw(true);
                    const res = await excelService.issueTempStudentPassword(editingRosterRow.originalRoll);
                    setIsIssuingTempPw(false);
                    if (res.success && res.temporaryPassword) {
                      setIssuedTempPassword(res.temporaryPassword);
                      pushToast('success', 'Temporary PIN Issued', `Share ${res.temporaryPassword} securely with ${editingRosterRow.name}.`);
                    } else {
                      pushToast('danger', 'Failed', res.message || 'Could not issue temporary PIN.');
                    }
                  }}
                  className="rounded-xl bg-indigo-50 px-3 py-1.5 text-[11px] font-bold text-[#4F46E5] hover:bg-indigo-100 dark:bg-indigo-950/60 dark:text-cyan-300 cursor-pointer"
                >
                  {isIssuingTempPw ? 'Generating...' : 'Generate One-Time PIN'}
                </button>
              </div>
              {issuedTempPassword && (
                <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-2.5 font-mono text-xs font-extrabold text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200">
                  One-Time PIN: {issuedTempPassword}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setEditingRosterRow(null);
                  setIssuedTempPassword(null);
                }}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-700 dark:border-[#2E3646] dark:text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingRosterEdit}
                onClick={async () => {
                  const trimmedRoll = editingRosterRow.newRollNumber.trim().toUpperCase();
                  const trimmedName = editingRosterRow.name.trim();
                  if (!trimmedRoll || !trimmedName) {
                    pushToast('warning', 'Missing Required Field', 'Roll / Faculty ID and Full Name cannot be blank.');
                    return;
                  }
                  setSavingRosterEdit(true);
                  const res = await excelService.adminUpdateStudent(editingRosterRow.originalRoll, {
                    newRollNumber: trimmedRoll,
                    name: trimmedName,
                    riderType: editingRosterRow.riderType,
                    routeId: editingRosterRow.routeId,
                    pickupStop: editingRosterRow.pickupStop,
                    phone: editingRosterRow.phone.trim(),
                    parentPhone: editingRosterRow.parentPhone.trim(),
                    email: editingRosterRow.email.trim(),
                    verificationStatus: editingRosterRow.verificationStatus,
                    newPassword: editingRosterRow.newPassword.trim() || undefined,
                  });
                  setSavingRosterEdit(false);
                  if (res.success) {
                    pushToast('success', 'Credentials Updated', `Saved updates for ${editingRosterRow.newRollNumber}.`);
                    setEditingRosterRow(null);
                    setIssuedTempPassword(null);
                    void reloadData();
                  } else {
                    pushToast('danger', 'Update Failed', res.message || 'Could not update user.');
                  }
                }}
                className="electric-cta rounded-xl px-4 py-2 text-xs font-extrabold text-white disabled:opacity-50 cursor-pointer"
              >
                {savingRosterEdit ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Remove User Modal */}
      {confirmDeleteRoll && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-remove-modal-title"
        >
          <div className="prismatic-card w-full max-w-md rounded-3xl p-5 shadow-2xl space-y-3">
            <h3 id="confirm-remove-modal-title" className="text-sm font-extrabold text-rose-600 dark:text-rose-400">
              Remove User Permanently?
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-300">
              Are you sure you want to remove <b>{confirmDeleteRoll.name}</b> ({confirmDeleteRoll.rollNumber})? Their login credentials, boarding records, and active sessions will be permanently deleted.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteRoll(null)}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-700 dark:border-[#2E3646] dark:text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <HoldToConfirmButton
                durationMs={1000}
                variant="danger"
                disabled={deletingRoster}
                label={deletingRoster ? 'Removing...' : 'Hold to Remove'}
                holdingLabel="Keep holding…"
                confirmedLabel="Removed"
                onConfirm={async () => {
                  setDeletingRoster(true);
                  const res = await excelService.adminDeleteStudent(confirmDeleteRoll.rollNumber);
                  setDeletingRoster(false);
                  if (res.success) {
                    pushToast('success', 'User Removed', `${confirmDeleteRoll.rollNumber} was permanently removed.`);
                    setConfirmDeleteRoll(null);
                    void reloadData();
                  } else {
                    pushToast('danger', 'Remove Failed', res.message || 'Could not delete user.');
                  }
                }}
                className="px-4 py-2 text-xs"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
