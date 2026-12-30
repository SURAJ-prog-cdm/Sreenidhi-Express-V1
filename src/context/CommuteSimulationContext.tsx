import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  clearApiOverrides,
  loadEffectiveApiConfig,
  saveApiOverrides,
} from '../config/apiConfig';
import {
  INITIAL_BUS_FLEET,
  INITIAL_COMMUTE_HISTORY,
  INITIAL_CYBERABAD_TRAFFIC_ALERTS,
  INITIAL_FUEL_ROI,
  INITIAL_NOTIFICATION_LOGS,
  INITIAL_STUDENTS,
} from '../data/sreenidhiData';
import { audioSpeechService } from '../services/audioSpeechService';
import { firebaseSyncService } from '../services/firebaseSyncService';
import { firebaseService } from '../services/firebaseService';
import {
  calculateStopEtaSeconds,
  computeBypassDirections,
  haversineKm,
  verifyAndLoadGoogleMaps,
} from '../services/mapsService';
import {
  advanceMonotonicStopIndex,
  projectGpsOntoStops,
} from '../services/corridorProjection';
import { nativeDeviceService } from '../services/nativeDeviceService';
import { dispatchSafetyNotification } from '../services/notificationService';
import { excelService } from '../services/excelService';
import { osrmRoutingService } from '../services/osrmRoutingService';
import { commuteSafetyEngine } from '../services/commuteSafetyEngine';
import type {
  ApiIntegrationStatus,
  ApiKeysConfig,
  AuthUserSession,
  BusVehicle,
  CommuteTripHistoryEntry,
  CyberabadTrafficAlert,
  FuelRoiMetrics,
  LostItemReport,
  NotificationLogEntry,
  PortalView,
  RouteStop,
  ScheduleMode,
  StopArrivalStage,
  StudentRecord,
  TripDirection,
} from '../types/transit';

const ENABLE_AREA_SKIPPING = import.meta.env.VITE_ENABLE_AREA_SKIPPING === 'true';
const IS_DEMO_MODE = import.meta.env.VITE_DEMO_MODE === 'true';

const EMPTY_FUEL_ROI: FuelRoiMetrics = {
  totalKmBypassed: 0,
  totalMinutesSaved: 0,
  dieselLitersSaved: 0,
  rupeesSaved: 0,
  areasSkippedCount: 0,
};

const getInitialIstTripDirection = (): TripDirection => {
  const istHour = new Date(Date.now() + 5.5 * 3600 * 1000).getUTCHours();
  return istHour < 12 ? 'MORNING_TO_CAMPUS' : 'EVENING_FROM_CAMPUS';
};
import {
  CommuteSimulationContext,
  type CommuteSimulationContextValue,
  LiveTelemetryContext,
  type LiveTelemetryContextValue,
  type ToastBanner,
} from './useCommuteSimulation';

// Baseline onboard counts are gated strictly behind VITE_DEMO_MODE === 'true'
const BASELINE_OCCUPANCY: Record<string, number> = IS_DEMO_MODE
  ? {
      'route-51': 0,
      'route-14': 39,
      'route-15': 35,
      'route-18': 30,
      'route-11': 42,
      'route-22': 28,
    }
  : {};

const normalRouteId = (value: unknown) => {
  const found = String(value || '').match(/\d+/);
  return found ? `route-${Number(found[0])}` : String(value || '').trim().toLowerCase();
};
const normalStopName = (value: unknown) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

function studentFromProfile(profile: Record<string, any>, buses: BusVehicle[], user: AuthUserSession | null): StudentRecord {
  const rollNumber = String(profile['Roll Number'] || profile.rollNumber || user?.wardRoll || user?.rollNumber || '').toUpperCase();
  const routeId = normalRouteId(profile['Assigned Route'] || profile.routeId || user?.wardRouteId);
  const bus = buses.find((candidate) => candidate.routeId === routeId) || buses[0];
  const pickupValue = profile['Pickup Stop'] || profile.pickupStopId || user?.wardPickupStop || '';
  const pickupStop = bus?.stops.find((stop) =>
    normalStopName(stop.id) === normalStopName(pickupValue) ||
    normalStopName(stop.name) === normalStopName(pickupValue) ||
    normalStopName(stop.shortName) === normalStopName(pickupValue),
  );
  const pickupStopId = pickupStop?.id || String(pickupValue || bus?.stops[0]?.id || '');
  return {
    id: `stu-${rollNumber}`,
    rollNumber,
    name: String(profile['Student Name'] || profile.name || user?.wardName || user?.name || 'Student'),
    program: String(profile['Department / Program'] || profile.program || ''),
    routeId,
    pickupStopId,
    stopId: pickupStop?.id,
    areaClusterId: pickupStop?.areaClusterId,
    defaultDropStopId: pickupStopId,
    alternateReturnStopId: null,
    parentName: String(profile['Parent Name'] || profile.parentName || ''),
    parentPhoneMasked: String(profile['Parent Phone'] || profile.parentPhone || ''),
    boardingStatus: profile.boardedToday ? 'ON_BOARD' : 'WAITING',
    checkInMethod: profile.boardedToday ? 'STUDENT_SELF_TAP' : 'NONE',
    wakeUpAlarmEnabled: true,
    bleRssiDbm: -72,
    mustChangePassword: Boolean(profile.mustChangePassword || profile.must_change_password || user?.mustChangePassword),
    riderType: ((profile.riderType || (user as any)?.riderType || 'STUDENT') as string).toUpperCase() as 'STUDENT' | 'FACULTY',
    gender: (profile.gender || 'M') as 'M' | 'F',
    email: String(profile.email || profile.Email || ''),
  };
}

export const CommuteSimulationProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const nativePlatform = nativeDeviceService.getPlatformLabel();
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );
  const [mobilePreviewFrame, setMobilePreviewFrame] = useState<boolean>(false);
  const [isSimDrawerOpen, setIsSimDrawerOpen] = useState<boolean>(false);
  const [livePhoneGpsActive, setLivePhoneGpsActive] = useState<boolean>(false);
  const [gpsConnectionStatus, setGpsConnectionStatus] = useState<'IDLE' | 'CONNECTED' | 'RECONNECTING'>('IDLE');
  const [gpsAccuracyMeters, setGpsAccuracyMeters] = useState<number | null>(null);
  const gpsStopWatchRef = useRef<(() => void) | null>(null);
  const [crowdBackupOptIn, setCrowdBackupOptIn] = useState<boolean>(() => {
    try {
      return localStorage.getItem('sreenidhi_crowd_backup_optin') !== 'false';
    } catch {
      return true;
    }
  });
  const [lastAdminEvent, setLastAdminEvent] = useState<{ type: string; data: any; ts: number } | null>(null);
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<any>(() =>
    typeof window !== 'undefined' ? (window as any).__sreenidhiInstallPrompt ?? null : null
  );

  const isMobileShell =
    nativeDeviceService.isNative() || isMobileViewport || mobilePreviewFrame;

  const [activeView, setActiveView] = useState<PortalView>(() => {
    try {
      const stored = localStorage.getItem('transitpulse_auth_user_v1');
      if (stored) {
        const u = JSON.parse(stored);
        if (u?.role === 'ADMIN') return 'ADMIN';
        if (u?.role === 'DRIVER') return 'DRIVER';
        if (u?.role === 'PARENT') return 'PARENT';
        if (u?.role === 'STUDENT') return 'STUDENT';
      }
    } catch {
      // ignore
    }
    return 'STUDENT_LOGIN';
  });
  const [isDark, setIsDark] = useState<boolean>(false);
  const [isApiKeyModalOpen, setIsApiKeyModalOpen] = useState<boolean>(false);
  const [latestToast, setLatestToast] = useState<ToastBanner | null>(null);

  const [apiConfig, setApiConfig] = useState<ApiKeysConfig>(() => loadEffectiveApiConfig());
  const [apiStatus, setApiStatus] = useState<ApiIntegrationStatus>(() => ({
    googleMapsMode: 'FALLBACK_LEAFLET_OSM',
    googleMapsVerified: false,
    firebaseMode: firebaseSyncService.isConfigured(loadEffectiveApiConfig())
      ? 'LIVE_FIREBASE_RTDB'
      : 'LOCAL_REACTIVE_STORE',
    notificationMode: 'CONNECTED_WEBHOOK',
  }));

  const [buses, setBuses] = useState<BusVehicle[]>(() =>
    structuredClone(INITIAL_BUS_FLEET).map((b) =>
      IS_DEMO_MODE
        ? b
        : {
            ...b,
            status: 'BOARDING_AT_BAY' as const,
            speedKmh: 0,
            boardedCount: 0,
            crowdSourcedActiveCount: 0,
            currentStopIndex: 0,
            segmentProgress: 0,
            trafficDelayMinutes: 0,
            currentLat: b.stops[0]?.lat ?? b.currentLat,
            currentLng: b.stops[0]?.lng ?? b.currentLng,
          }
    ),
  );
  const busesRef = useRef<BusVehicle[]>(buses);
  busesRef.current = buses;
  const [activeRouteId, setActiveRouteId] = useState<string>(() => {
    try {
      const stored = localStorage.getItem('transitpulse_auth_user_v1');
      if (stored) {
        const u = JSON.parse(stored);
        if (u?.wardRouteId || u?.routeId) return normalRouteId(u.wardRouteId || u.routeId) || 'route-51';
      }
    } catch {
      // ignore
    }
    return 'route-51';
  });
  const [students, setStudents] = useState<StudentRecord[]>(() =>
    IS_DEMO_MODE ? structuredClone(INITIAL_STUDENTS) : [],
  );
  const [activeStudentId, setActiveStudentId] = useState<string>('stu-51-18');
  const [tripDirection, setTripDirection] = useState<TripDirection>(getInitialIstTripDirection);
  const [scheduleMode, setScheduleModeState] = useState<ScheduleMode>('REGULAR');

  const [autoDriveEnabled, setAutoDriveEnabled] = useState<boolean>(false);
  const [arrivalStage, setArrivalStage] = useState<StopArrivalStage>('IDLE');
  const [twoMinCountdownSec, setTwoMinCountdownSec] = useState<number>(120);
  const [driverVoiceEnabled, setDriverVoiceEnabled] = useState<boolean>(true);
  const [wakeUpBannerStopName, setWakeUpBannerStopName] = useState<string | null>(null);

  const [notifications, setNotifications] = useState<NotificationLogEntry[]>(() =>
    IS_DEMO_MODE ? INITIAL_NOTIFICATION_LOGS : []
  );
  const [lostItems, setLostItems] = useState<LostItemReport[]>([]);
  const [fuelRoi, setFuelRoi] = useState<FuelRoiMetrics>(() =>
    IS_DEMO_MODE ? INITIAL_FUEL_ROI : EMPTY_FUEL_ROI
  );

  const [excelStatus, setExcelStatus] = useState(() => ({
    online: false,
    serverUrl: 'http://localhost:3001',
    fileName: 'sreenidhi_transit_master.xlsx',
    totalSheets: 6,
    lastModified: undefined as string | undefined,
  }));

  useEffect(() => {
    let mounted = true;
    const poll = async () => {
      const health = await excelService.checkBackendHealth();
      if (mounted) {
        setExcelStatus({
          online: health.online,
          serverUrl: health.serverUrl,
          fileName: health.fileName,
          totalSheets: health.totalSheets,
          lastModified: health.lastModified,
        });
      }
    };
    void poll();
    const iv = window.setInterval(poll, 7000);
    return () => {
      mounted = false;
      window.clearInterval(iv);
    };
  }, []);

  const [isInstallModalOpen, setIsInstallModalOpen] = useState(false);
  const [trafficAlerts] = useState<CyberabadTrafficAlert[]>(() =>
    IS_DEMO_MODE ? INITIAL_CYBERABAD_TRAFFIC_ALERTS : []
  );
  const [studentCommuteHistory] = useState<CommuteTripHistoryEntry[]>(() =>
    IS_DEMO_MODE ? INITIAL_COMMUTE_HISTORY : []
  );
  const activeTrafficAlert = trafficAlerts[0] || null;

  const pushToast = useCallback(
    (tone: ToastBanner['tone'], title: string, body: string) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
      setLatestToast({ id, tone, title, body });
      if (tone === 'danger') {
        void nativeDeviceService.triggerHaptic('heavy');
        void nativeDeviceService.sendMobileNotification(title, body);
      } else if (tone === 'warning') {
        void nativeDeviceService.triggerHaptic('medium');
        void nativeDeviceService.sendMobileNotification(title, body);
      } else if (tone === 'success') {
        void nativeDeviceService.triggerHaptic('light');
      }
    },
    [],
  );

  const downloadMasterExcel = useCallback(async () => {
    try {
      await excelService.downloadExcelWorkbook({
        students,
        notifications,
        lostItems,
      });
      pushToast('success', 'Excel Workbook Downloaded', 'Master transit dataset exported.');
    } catch (err: any) {
      pushToast('danger', 'Export Failed', err?.message || 'Could not download Excel workbook.');
    }
  }, [students, notifications, lostItems, pushToast]);

  const toggleDriverFlyoverBypass = useCallback(
    (routeId?: string) => {
      const targetId = routeId || activeRouteId;
      setBuses((prev) =>
        prev.map((bus) => {
          if (bus.routeId !== targetId) return bus;
          const next = !bus.flyoverBypassActive;
          pushToast(
            next ? 'success' : 'info',
            next ? 'Uppal Elevated Flyover Engaged' : 'Service Road Active',
            next
              ? 'Driver bypassed NH-163 surface traffic bottleneck via Uppal–Narapally Flyover.'
              : 'Driver returning to ground-level service road for local stops.',
          );
          audioSpeechService.speakDriverAnnouncement(
            next
              ? 'Uppal elevated flyover express bypass engaged. Surface bottlenecks cleared.'
              : 'Service road mode engaged for local stops.',
            driverVoiceEnabled,
          );
          return {
            ...bus,
            flyoverBypassActive: next,
            trafficDelayMinutes: next ? Math.max(0, bus.trafficDelayMinutes - 12) : bus.trafficDelayMinutes + 12,
          };
        }),
      );
    },
    [activeRouteId, driverVoiceEnabled, pushToast],
  );

  const updateDriverBattery = useCallback(
    (pct: number, charging = true) => {
      setBuses((prev) =>
        prev.map((bus) =>
          bus.routeId === activeRouteId
            ? { ...bus, driverBatteryPct: pct, driverBatteryCharging: charging }
            : bus,
        ),
      );
      if (pct <= 15 && !charging) {
        audioSpeechService.speakDriverAnnouncement(
          'Warning: Driver cabin terminal battery low. Plug in bus charger.',
          driverVoiceEnabled,
        );
        pushToast(
          'warning',
          'Driver Phone Battery Low',
          `Driver tablet is at ${pct}%. Connect dashboard charger to maintain live GPS.`,
        );
      }
    },
    [activeRouteId, driverVoiceEnabled, pushToast],
  );

  const [currentUser, setCurrentUser] = useState<AuthUserSession | null>(() => {
    try {
      const stored = localStorage.getItem('transitpulse_auth_user_v1');
      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  });

  const handleSetCurrentUser = useCallback((user: AuthUserSession | null) => {
    setCurrentUser(user);
    if (user) {
      try {
        localStorage.setItem('transitpulse_auth_user_v1', JSON.stringify(user));
      } catch {
        // ignore
      }
    } else {
      try {
        localStorage.removeItem('transitpulse_auth_user_v1');
      } catch {
        // ignore
      }
    }
  }, []);

  const logoutUser = useCallback(() => {
    handleSetCurrentUser(null);
    excelService.clearAuthSession();
    gpsStopWatchRef.current?.();
    gpsStopWatchRef.current = null;
    setLivePhoneGpsActive(false);
    setGpsConnectionStatus('IDLE');
    setGpsAccuracyMeters(null);
    void nativeDeviceService.releaseWakeLock();
    commuteSafetyEngine.stopSafetyWatch();
    pushToast('info', 'Logged Out', 'You have signed out of Sreenidhi Express.');
    setActiveView('STUDENT_LOGIN');
  }, [handleSetCurrentUser, pushToast]);

  const mountedAuthUserRef = useRef(currentUser);
  const logoutUserRef = useRef(logoutUser);
  logoutUserRef.current = logoutUser;

  useEffect(() => {
    if (!mountedAuthUserRef.current) return;
    if (!excelService.getAuthToken()) {
      logoutUserRef.current();
      return;
    }
    let cancelled = false;
    void excelService.refreshAuthSession().then((result) => {
      if (!cancelled && result.expired) {
        logoutUserRef.current();
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const currentUserRef = useRef(currentUser);
  currentUserRef.current = currentUser;

  const syncAuthenticatedStudent = useCallback((profile: Record<string, unknown>) => {
    const record = studentFromProfile(profile, busesRef.current, currentUserRef.current);
    if (!record.rollNumber || !record.routeId || !record.pickupStopId) return;
    setStudents((previous) => {
      const existing = previous.find((student) => student.rollNumber.toUpperCase() === record.rollNumber);
      if (!existing) return [...previous, record];
      return previous.map((student) =>
        student.rollNumber.toUpperCase() === record.rollNumber
          ? {
              ...student,
              ...record,
              alternateReturnStopId: student.alternateReturnStopId ?? record.alternateReturnStopId,
              wakeUpAlarmEnabled: student.wakeUpAlarmEnabled ?? record.wakeUpAlarmEnabled,
            }
          : student
      );
    });
    setActiveStudentId(record.id);
    setActiveRouteId(record.routeId);
  }, []);

  useEffect(() => {
    if (!currentUser || (currentUser.role !== 'STUDENT' && currentUser.role !== 'PARENT') || !excelService.getAuthToken()) return;
    let cancelled = false;
    void excelService.getStudentProfile().then((profile) => {
      if (!cancelled && profile) syncAuthenticatedStudent(profile);
    });
    return () => { cancelled = true; };
  }, [currentUser?.role, currentUser?.rollNumber, currentUser?.wardRoll, syncAuthenticatedStudent]);

  const apiConfigRef = useRef(apiConfig);
  useEffect(() => {
    apiConfigRef.current = apiConfig;
  }, [apiConfig]);

  // Sync Tailwind dark class on <html> and track responsive viewport
  useEffect(() => {
    const root = document.documentElement;
    if (isDark) root.classList.add('dark');
    else root.classList.remove('dark');
  }, [isDark]);

  useEffect(() => {
    const onResize = () => setIsMobileViewport(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    return () => {
      gpsStopWatchRef.current?.();
    };
  }, []);

  const toggleDark = useCallback(() => {
    const root = document.documentElement;
    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { finished: Promise<void> };
    };
    if (!prefersReduced && typeof doc.startViewTransition === 'function') {
      doc.startViewTransition(() => {
        flushSync(() => {
          setIsDark((d) => {
            const next = !d;
            if (next) root.classList.add('dark');
            else root.classList.remove('dark');
            return next;
          });
        });
      });
      return;
    }
    if (!prefersReduced) {
      root.classList.add('theme-transitioning');
      window.setTimeout(() => root.classList.remove('theme-transitioning'), 320);
    }
    setIsDark((d) => !d);
  }, []);
  const dismissToast = useCallback(() => setLatestToast(null), []);
  const dismissWakeUpBanner = useCallback(() => setWakeUpBannerStopName(null), []);

  const activeStudentRef = useRef<StudentRecord | null>(null);

  const appendNotification = useCallback(
    async (
      params: Omit<Parameters<typeof dispatchSafetyNotification>[0], 'apiConfig'>,
    ) => {
      const entry = await dispatchSafetyNotification({
        ...params,
        rollNumber: params.rollNumber ?? activeStudentRef.current?.rollNumber,
        apiConfig: apiConfigRef.current,
      });
      setNotifications((prev) => [entry, ...prev].slice(0, 60));

      // Only notify parent via Telegram for explicitly mapped safety events
      const catMap: Record<string, string> = {
        BUS_DELAY_ALERT: 'DELAY',
        BREAKDOWN_ALERT: 'BREAKDOWN',
        BREAKDOWN_RESCUE: 'BREAKDOWN',
        CAMPUS_ARRIVAL: 'ARRIVED_CAMPUS',
        APPROACHING_STOP: 'PRE_ARRIVAL_10M',
        PRE_ARRIVAL_10M: 'PRE_ARRIVAL_10M',
        BOARDED_CONFIRMED: 'BOARDED',
        MISSED_STOP: 'OVERSLEEP_MISSED_STOP',
        OVERSLEEP_EMERGENCY: 'OVERSLEEP_MISSED_STOP',
        EARLY_UNSCHEDULED_EXIT: 'EARLY_EXIT',
        EMERGENCY: 'EMERGENCY',
      };
      const cat = catMap[entry.eventType];
      const targetRoll = params.rollNumber ?? activeStudentRef.current?.rollNumber;
      if (cat && targetRoll) {
        void excelService.notifyParentTelegram({ category: cat, studentRoll: targetRoll });
      }

      return entry;
    },
    [],
  );

  const verifyAndHotSwapKeys = useCallback(
    async (next: ApiKeysConfig): Promise<ApiIntegrationStatus> => {
      saveApiOverrides(next);
      setApiConfig(next);

      let gmOk = false;
      let gmErr: string | undefined;
      if (next.googleMapsApiKey.trim()) {
        const res = await verifyAndLoadGoogleMaps(next.googleMapsApiKey);
        gmOk = res.ok;
        gmErr = res.error;
      }

      const fbOk = await firebaseSyncService.connect(next);
      const notifOk = true;

      const nextStatus: ApiIntegrationStatus = {
        googleMapsMode: gmOk ? 'LIVE_GOOGLE_MAPS' : 'FALLBACK_LEAFLET_OSM',
        googleMapsVerified: gmOk,
        googleMapsError: gmErr,
        firebaseMode: fbOk ? 'LIVE_FIREBASE_RTDB' : 'LOCAL_REACTIVE_STORE',
        notificationMode: 'CONNECTED_WEBHOOK',
      };
      setApiStatus(nextStatus);

      pushToast(
        gmOk || fbOk || notifOk ? 'success' : 'info',
        'API Integration Settings Updated',
        gmOk
          ? 'Live Google Maps Platform active with Hyderabad traffic & Directions API.'
          : 'Fallback OpenStreetMap / Leaflet mode active (no restart required).',
      );

      return nextStatus;
    },
    [pushToast],
  );

  const resetApiConfigToEnv = useCallback(async () => {
    const base = clearApiOverrides();
    await verifyAndHotSwapKeys(base);
  }, [verifyAndHotSwapKeys]);

  // Initial key verification on boot if .env or localStorage already had keys
  useEffect(() => {
    let active = true;
    const initial = loadEffectiveApiConfig();
    if (!initial.googleMapsApiKey && !initial.firebaseApiKey) return;

    void (async () => {
      const gmRes = initial.googleMapsApiKey.trim()
        ? await verifyAndLoadGoogleMaps(initial.googleMapsApiKey)
        : { ok: false, error: undefined };
      const fbOk = await firebaseSyncService.connect(initial);
      if (!active) return;
      setApiStatus({
        googleMapsMode: gmRes.ok ? 'LIVE_GOOGLE_MAPS' : 'FALLBACK_LEAFLET_OSM',
        googleMapsVerified: gmRes.ok,
        googleMapsError: gmRes.error,
        firebaseMode: fbOk ? 'LIVE_FIREBASE_RTDB' : 'LOCAL_REACTIVE_STORE',
        notificationMode: 'CONNECTED_WEBHOOK',
      });
    })();

    return () => {
      active = false;
    };
  }, []);

  const getDirectedStops = useCallback(
    (rawBus: BusVehicle): RouteStop[] => {
      if (!rawBus?.stops?.length) return rawBus?.stops || [];
      if (tripDirection === 'EVENING_FROM_CAMPUS') {
        const campusStop =
          rawBus.stops.find((s) => s.areaClusterId === 'cluster-campus') ||
          rawBus.stops[rawBus.stops.length - 1];
        const boardingStops = rawBus.stops
          .filter((s) => s.areaClusterId !== 'cluster-campus')
          .slice()
          .reverse();
        return [
          { ...campusStop, sequence: 1, scheduledEveningTime: campusStop.scheduledEveningTime || '05:10 PM' },
          ...boardingStops.map((s, idx) => ({ ...s, sequence: idx + 2 })),
        ];
      }
      return rawBus.stops;
    },
    [tripDirection],
  );

  const activeBus = useMemo(() => {
    const rawBus = buses.find((b) => b.routeId === activeRouteId) ?? buses[0];
    if (tripDirection === 'EVENING_FROM_CAMPUS' && rawBus) {
      return {
        ...rawBus,
        stops: getDirectedStops(rawBus),
      };
    }
    return rawBus;
  }, [buses, activeRouteId, tripDirection, getDirectedStops]);

  const activeStudent = useMemo(() => {
    if (currentUser?.role === 'STUDENT' || currentUser?.role === 'PARENT') {
      const roll = (currentUser.wardRoll || currentUser.rollNumber || '').toUpperCase();
      if (roll) {
        const found = students.find((s) => s.rollNumber.toUpperCase() === roll);
        if (found) return found;
        const effectiveRoute = currentUser.wardRouteId || activeRouteId || 'route-51';
        const routeBus = buses.find((bus) => bus.routeId === effectiveRoute) || buses[0];
        const suppliedStop = currentUser.wardPickupStop || '';
        const effectivePickup = routeBus?.stops.find((stop) =>
          normalStopName(stop.name) === normalStopName(suppliedStop) ||
          normalStopName(stop.shortName) === normalStopName(suppliedStop) ||
          normalStopName(stop.id) === normalStopName(suppliedStop),
        )?.id || suppliedStop;
        return {
          id: `stu-${roll}`,
          rollNumber: roll,
          name: currentUser.wardName || currentUser.name || 'Student',
          program: '',
          routeId: effectiveRoute,
          pickupStopId: effectivePickup,
          defaultDropStopId: effectivePickup || routeBus?.stops.slice(-1)[0]?.id || '',
          alternateReturnStopId: null,
          boardingStatus: 'WAITING',
          checkInMethod: 'NONE',
          parentName: '',
          parentPhoneMasked: '',
          wakeUpAlarmEnabled: true,
          bleRssiDbm: -72,
          riderType: currentUser.riderType,
          mustChangePassword: Boolean(currentUser.mustChangePassword),
        } as StudentRecord;
      }
    }
    const matchedFallback = students.find((s) => s.id === activeStudentId) ?? students[0];
    if (matchedFallback) return matchedFallback;
    return {
      id: 'stu-idle',
      rollNumber: '',
      name: currentUser?.name || 'Commuter',
      program: '',
      routeId: activeRouteId || 'route-51',
      pickupStopId: buses.find((b) => b.routeId === activeRouteId)?.stops[0]?.id || '',
      defaultDropStopId: buses.find((b) => b.routeId === activeRouteId)?.stops.slice(-1)[0]?.id || '',
      alternateReturnStopId: null,
      boardingStatus: 'WAITING',
      checkInMethod: 'NONE',
      parentName: '',
      parentPhoneMasked: '',
      wakeUpAlarmEnabled: true,
      bleRssiDbm: -72,
    } as StudentRecord;
  }, [students, activeStudentId, currentUser, activeRouteId, buses]);

  useEffect(() => {
    activeStudentRef.current = activeStudent;
  }, [activeStudent]);

  // Real-time GPS safety watchdog: oversleep and early-exit detection for active commuters
  useEffect(() => {
    const watchedRouteId = activeBus.routeId;
    if (currentUser?.role === 'STUDENT' && activeStudent?.boardingStatus === 'ON_BOARD') {
      const targetBus = busesRef.current.find((b) => b.routeId === watchedRouteId) ?? activeBus;
      const directed = getDirectedStops(targetBus);
      const dropStop =
        tripDirection === 'MORNING_TO_CAMPUS'
          ? directed[directed.length - 1]
          : (directed.find((s) => s.id === (activeStudent.alternateReturnStopId || activeStudent.defaultDropStopId)) ||
            directed[directed.length - 1]);
      if (dropStop) {
        commuteSafetyEngine.startStudentSafetyWatch(activeStudent, dropStop, directed, {
          onWakeUpAlert: (stopName, dist) => {
            pushToast('info', 'Wake-Up Alarm', `Approaching ${stopName} (~${dist}m). Prepare to alight.`);
          },
          onOversleepAlert: (stopName) => {
            pushToast('warning', 'Missed Stop Alert', `You appear to have missed your stop at ${stopName}. Pull-over alert sent.`);
          },
          onEarlyExitAlert: (stopName) => {
            pushToast('info', 'Early Alight Recorded', `Unscheduled early exit recorded at ${stopName}.`);
          },
          getBusLocation: () => {
            const live = busesRef.current.find((b) => b.routeId === watchedRouteId);
            return live ? { lat: live.currentLat, lng: live.currentLng } : null;
          },
        });
      }
    } else {
      commuteSafetyEngine.stopSafetyWatch();
    }
    return () => {
      commuteSafetyEngine.stopSafetyWatch();
    };
  }, [
    currentUser?.role,
    activeStudent?.rollNumber,
    activeStudent?.name,
    activeStudent?.routeId,
    activeStudent?.boardingStatus,
    activeStudent?.defaultDropStopId,
    activeStudent?.alternateReturnStopId,
    activeStudent?.wakeUpAlarmEnabled,
    activeBus.routeId,
    tripDirection,
    getDirectedStops,
    pushToast,
  ]);

  const getBusOccupiedSeats = useCallback(
    (routeId: string) => {
      const bus = buses.find((b) => b.routeId === routeId);
      const sampleOnBoard = students.filter(
        (s) =>
          s.routeId === routeId &&
          (s.boardingStatus === 'ON_BOARD' || s.boardingStatus === 'OVERSLEPT'),
      ).length;
      if (!IS_DEMO_MODE) {
        return Math.min(bus?.capacity ?? 50, Math.max(Number(bus?.boardedCount || 0), sampleOnBoard));
      }
      const base = BASELINE_OCCUPANCY[routeId] ?? 24;
      return Math.min(bus?.capacity ?? 50, base + sampleOnBoard);
    },
    [students, buses],
  );

  // Active Destination Timer ETA calculation
  const activeStudentEtaSec = useMemo(() => {
    const rawBus = buses.find((b) => b.routeId === activeStudent.routeId) ?? activeBus;
    if (!rawBus || (rawBus.status !== 'ON_ROUTE' && rawBus.status !== 'BREAKDOWN_RESCUE_ACTIVE' && rawBus.status !== 'REROUTED_SKIP_AREA')) {
      return 0;
    }
    const directedStops = getDirectedStops(rawBus);
    const targetStopId =
      tripDirection === 'MORNING_TO_CAMPUS'
        ? directedStops[directedStops.length - 1]?.id
        : activeStudent.alternateReturnStopId || activeStudent.defaultDropStopId;

    const targetIndex = directedStops.findIndex((s) => s.id === targetStopId);
    const resolvedTargetIdx = targetIndex >= 0 ? targetIndex : Math.max(0, directedStops.length - 1);
    const proj = projectGpsOntoStops(rawBus.currentLat, rawBus.currentLng, directedStops, rawBus.currentStopIndex, rawBus.segmentProgress);
    const effectiveIdx = advanceMonotonicStopIndex(
      rawBus.currentStopIndex,
      proj.segmentIndex,
      proj.isGpsProjected,
      directedStops.length,
    );

    return calculateStopEtaSeconds(
      rawBus.currentLat,
      rawBus.currentLng,
      directedStops,
      effectiveIdx,
      resolvedTargetIdx,
      rawBus.speedKmh,
      rawBus.trafficDelayMinutes,
    );
  }, [buses, activeBus, activeStudent, tripDirection, getDirectedStops]);

  // Sync active bus telemetry to Firebase if connected
  useEffect(() => {
    if (apiStatus.firebaseMode === 'LIVE_FIREBASE_RTDB') {
      void firebaseSyncService.pushBusTelemetry(activeBus);
    }
  }, [activeBus, apiStatus.firebaseMode]);

  // 2-Minute Countdown Timer Ticker (pure tick + side effects in separate effect)
  useEffect(() => {
    if (arrivalStage !== 'ARRIVED_2_MIN_TIMER') return;
    const timer = window.setInterval(() => {
      setTwoMinCountdownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [arrivalStage]);

  useEffect(() => {
    if (arrivalStage !== 'ARRIVED_2_MIN_TIMER' || twoMinCountdownSec > 0) return;
    setArrivalStage('TIMER_EXPIRED');
    setStudents((curr) =>
      curr.map((st) =>
        st.id === activeStudentId && st.boardingStatus === 'WAITING'
          ? { ...st, boardingStatus: 'UNACCOUNTED' }
          : st,
      ),
    );
    audioSpeechService.speakDriverAnnouncement(
      '2 minute stop timer expired. Check unaccounted rider manifest before departing.',
      driverVoiceEnabled,
    );
  }, [arrivalStage, twoMinCountdownSec, activeStudentId, driverVoiceEnabled]);

  // Campus TV Countdown Ticker (demo-only; never overwrite an active ON_ROUTE trip)
  useEffect(() => {
    if (!IS_DEMO_MODE) return;
    const iv = window.setInterval(() => {
      setBuses((prev) =>
        prev.map((bus) => {
          if (bus.departureCountdownSec <= 0) return bus;
          const nextSec = Math.max(0, bus.departureCountdownSec - 1);
          return {
            ...bus,
            departureCountdownSec: nextSec,
            status:
              bus.status === 'ON_ROUTE' ||
              bus.status === 'BREAKDOWN_RESCUE_ACTIVE' ||
              bus.status === 'MERGED_EXAM_MODE' ||
              bus.status === 'REROUTED_SKIP_AREA'
                ? bus.status
                : nextSec === 0
                  ? 'DEPARTED'
                  : nextSec <= 240
                    ? 'FINAL_CALL'
                    : bus.status,
          };
        }),
      );
    }, 1000);
    return () => window.clearInterval(iv);
  }, []);

  // Step Bus Forward along non-bypassed stops
  const stepBusForward = useCallback(
    (targetRouteId?: string, preserveLiveCoords = false) => {
      const rId = targetRouteId || activeRouteId;
      setBuses((prev) =>
        prev.map((bus) => {
          if (bus.routeId !== rId) return bus;
          if (bus.status === 'BREAKDOWN_RESCUE_ACTIVE') return bus;
          const directedStops = getDirectedStops(bus);
          if (!directedStops.length) return bus;

          let nextIdx = bus.currentStopIndex + 1;
          while (nextIdx < directedStops.length && directedStops[nextIdx].isBypassed) {
            nextIdx++;
          }
          if (nextIdx >= directedStops.length) {
            if (IS_DEMO_MODE) {
              nextIdx = 0;
            } else {
              let lastActive = directedStops.length - 1;
              while (lastActive > 0 && directedStops[lastActive].isBypassed) {
                lastActive--;
              }
              nextIdx = lastActive;
            }
          }

          const stop = directedStops[nextIdx];
          if (!stop) return bus;
          const updated: BusVehicle = {
            ...bus,
            currentStopIndex: nextIdx,
            segmentProgress: 0,
            currentLat: preserveLiveCoords ? bus.currentLat : stop.lat,
            currentLng: preserveLiveCoords ? bus.currentLng : stop.lng,
            trafficDelayMinutes: bus.trafficDelayMinutes > 0 ? Math.max(0, bus.trafficDelayMinutes - 1) : 0,
          };

          return updated;
        }),
      );
      const currentBus = busesRef.current.find((b) => b.routeId === rId);
      const currentDirected = currentBus ? getDirectedStops(currentBus) : [];
      const stu = students.find((s) => s.id === activeStudentId);
      if (
        currentBus &&
        currentDirected.length > 0 &&
        stu &&
        stu.routeId === rId &&
        stu.boardingStatus === 'ON_BOARD' &&
        stu.wakeUpAlarmEnabled
      ) {
        let nextIdx = currentBus.currentStopIndex + 1;
        while (nextIdx < currentDirected.length && currentDirected[nextIdx].isBypassed) {
          nextIdx++;
        }
        if (nextIdx >= currentDirected.length) {
          if (IS_DEMO_MODE) {
            nextIdx = 0;
          } else {
            let lastActive = currentDirected.length - 1;
            while (lastActive > 0 && currentDirected[lastActive].isBypassed) {
              lastActive--;
            }
            nextIdx = lastActive;
          }
        }
        const stop = currentDirected[nextIdx];
        const dropStopId =
          tripDirection === 'MORNING_TO_CAMPUS'
            ? currentDirected[currentDirected.length - 1]?.id
            : (stu.alternateReturnStopId || stu.defaultDropStopId);
        const dropStop = currentDirected.find((s) => s.id === dropStopId);
        if (stop && dropStop) {
          const distKm = haversineKm(stop.lat, stop.lng, dropStop.lat, dropStop.lng);
          if (distKm <= 1.6 && stop.id !== dropStop.id) {
            setWakeUpBannerStopName(dropStop.name);
            audioSpeechService.playWakeUpChime();
          }
        }
      }
    },
    [activeRouteId, students, activeStudentId, getDirectedStops],
  );

  // Continuous Auto-Drive loop
  useEffect(() => {
    if (!autoDriveEnabled) return;
    const iv = window.setInterval(() => {
      setBuses((prev) =>
        prev.map((bus) => {
          if (bus.routeId !== activeRouteId || bus.status === 'BREAKDOWN_RESCUE_ACTIVE') {
            return bus;
          }
          const directedStops = getDirectedStops(bus);
          if (!directedStops.length) return bus;
          let nextIdx = bus.currentStopIndex + 1;
          while (nextIdx < directedStops.length && directedStops[nextIdx].isBypassed) {
            nextIdx++;
          }
          if (nextIdx >= directedStops.length) {
            nextIdx = 0;
          }
          const currStop = directedStops[bus.currentStopIndex];
          const nextStop = directedStops[nextIdx];
          if (!currStop || !nextStop) return bus;

          const newProg = bus.segmentProgress + 0.25;
          if (newProg >= 1) {
            return {
              ...bus,
              currentStopIndex: nextIdx,
              segmentProgress: 0,
              currentLat: nextStop.lat,
              currentLng: nextStop.lng,
            };
          }
          return {
            ...bus,
            segmentProgress: newProg,
            currentLat: currStop.lat + (nextStop.lat - currStop.lat) * newProg,
            currentLng: currStop.lng + (nextStop.lng - currStop.lng) * newProg,
          };
        }),
      );
    }, 1500);
    return () => window.clearInterval(iv);
  }, [autoDriveEnabled, activeRouteId, getDirectedStops]);

  const toggleAutoDrive = useCallback(() => {
    if (!IS_DEMO_MODE) {
      setAutoDriveEnabled(false);
      return;
    }
    setAutoDriveEnabled((v) => !v);
  }, []);

  // Stage 1: 10-Min Pre-Arrival Heads-Up
  const triggerTenMinHeadsUp = useCallback(() => {
    const stu = students.find((s) => s.id === activeStudentId) ?? students[0];
    if (!stu) return;
    const bus = buses.find((b) => b.routeId === stu.routeId) ?? buses[0];
    const pickupIdx = bus.stops.findIndex((s) => s.id === stu.pickupStopId);
    const preIdx = Math.max(0, pickupIdx - 2);
    const preStop = bus.stops[preIdx];

    if (preStop) {
      setBuses((prev) =>
        prev.map((b) =>
          b.routeId === bus.routeId
            ? {
                ...b,
                currentStopIndex: preIdx,
                currentLat: preStop.lat,
                currentLng: preStop.lng,
              }
            : b,
        ),
      );
    }

    setArrivalStage('HEADS_UP_10_MIN');
    const pickupName = bus.stops[pickupIdx]?.name ?? 'your stop';
    void appendNotification({
      eventType: 'PRE_ARRIVAL_10M',
      recipient: 'STUDENT',
      recipientLabel: `${stu.name} (${stu.rollNumber})`,
      title: 'Stage 1: Bus 10 Minutes Away',
      message: `${bus.routeNumber} is ~10 mins from ${pickupName}. Confirm boarding or tap "Not Coming Today".`,
      channel: 'FCM_PUSH',
    });
    pushToast(
      'info',
      'Stage 1: 10-Min Pre-Arrival Heads-Up',
      `Sent to ${stu.name}. Early opt-outs unlock driver area skipping.`,
    );
  }, [students, activeStudentId, buses, appendNotification, pushToast]);

  // Stage 2: Stop Arrival (Start 2:00 Countdown Timer)
  const triggerStopArrivalTimer = useCallback(() => {
    const bus = activeBus ?? buses[0];
    if (!bus || !bus.stops?.length) return;
    const stopIdx = Math.max(0, Math.min(bus.currentStopIndex ?? 0, bus.stops.length - 1));
    const stop = bus.stops[stopIdx];
    const stu = students.find((s) => s.id === activeStudentId) ?? students[0];

    setTwoMinCountdownSec(120);
    setArrivalStage('ARRIVED_2_MIN_TIMER');

    const pendingAtStop = students.filter(
      (s) => s.routeId === bus.routeId && s.pickupStopId === stop?.id && s.boardingStatus === 'WAITING',
    ).length;

    audioSpeechService.speakDriverAnnouncement(
      `Approaching ${stop?.shortName ?? 'stop'}. ${pendingAtStop} student expected. 2 minute boarding timer started.`,
      driverVoiceEnabled,
    );

    // Broadcast authoritative stop timer to server so all students & driver devices sync
    void excelService.startStopTimer(stop?.name ?? 'current stop', 120);

    void appendNotification({
      eventType: 'STOP_ARRIVAL_2M',
      recipient: 'STUDENT',
      recipientLabel: `${stu?.name ?? 'Route Riders'} (${stop?.shortName ?? 'stop'})`,
      title: 'Stage 2: Bus Arrived — 2:00 Timer Started',
      message: `${bus.routeNumber} entered the 150m geofence at ${stop?.name ?? 'current stop'}. Walk to the single front gate or tap "Not Coming".`,
      channel: 'FCM_PUSH',
    });
    pushToast(
      'warning',
      `Arrived at ${stop?.shortName ?? 'stop'}`,
      '2:00 latecomer countdown started on Student & Driver screens.',
    );
  }, [activeBus, buses, students, activeStudentId, driverVoiceEnabled, appendNotification, pushToast]);

  const markStudentNotComing = useCallback(
    (studentId: string, note = 'Skipping today') => {
      const stu = students.find((s) => s.id === studentId || s.rollNumber.toUpperCase() === studentId.toUpperCase());
      if (!stu) {
        const targetRoute = currentUser?.wardRouteId || activeRouteId || 'route-51';
        const targetRoll = currentUser?.rollNumber || currentUser?.wardRoll;
        setArrivalStage('CLEARED_SKIPPED');
        setTwoMinCountdownSec(0);
        void excelService.optOutStop(targetRoute, note, targetRoll);
        return;
      }
      setStudents((prev) =>
        prev.map((s) =>
          s.id === stu.id
            ? { ...s, boardingStatus: 'NOT_COMING', notComingNote: note }
            : s,
        ),
      );
      if (stu.id === activeStudentId) {
        setArrivalStage('CLEARED_SKIPPED');
        setTwoMinCountdownSec(0);
      }

      // Broadcast student stop opt-out to server
      void excelService.optOutStop(stu.routeId, note, stu.rollNumber || stu.id);

      audioSpeechService.speakDriverAnnouncement(
        `${stu.name} marked not coming. No wait needed.`,
        driverVoiceEnabled,
      );
      void appendNotification({
        eventType: 'NOT_COMING_OPT_OUT',
        recipient: 'DRIVER',
        recipientLabel: `Driver Console (${stu.routeId.toUpperCase()})`,
        title: 'Student Opted Out — Timer Cleared',
        message: `${stu.name} (${stu.rollNumber}) marked "Not Coming": ${note}.`,
        channel: 'DRIVER_VOICE_HUD',
      });
      // Record to master Excel (dev/simulation only)
      if (import.meta.env.DEV) {
        void excelService.recordEvent('Boarding_Attendance', {
          'Roll Number': stu.rollNumber,
          'Student Name': stu.name,
          'Route ID': stu.routeId,
          'Stop Name': stu.pickupStopId,
          'Event Type': 'NOT_COMING_OPT_OUT',
          'Check-In Method': 'APP_2MIN_TIMER_ACTION',
          Notes: note,
        });
      }

      pushToast(
        'info',
        'Opt-Out Synced to Driver',
        `${stu.name} marked "Not Coming" (${note}). Driver doesn't need to wait.`,
      );
    },
    [students, activeStudentId, currentUser, activeRouteId, driverVoiceEnabled, appendNotification, pushToast],
  );

  const undoStudentNotComing = useCallback(
    (studentId: string) => {
      const stu = students.find((s) => s.id === studentId || s.rollNumber.toUpperCase() === studentId.toUpperCase());
      if (!stu) return;
      void excelService.undoOptOutStop(stu.routeId, stu.rollNumber || stu.id).then((ok) => {
        if (!ok) {
          pushToast('danger', 'Undo Failed', 'Could not revert skip status on server.');
          return;
        }
        setStudents((prev) =>
          prev.map((s) =>
            s.id === stu.id
              ? { ...s, boardingStatus: 'WAITING', notComingNote: undefined }
              : s,
          ),
        );
        if (stu.id === activeStudentId) {
          setArrivalStage('IDLE');
        }
        pushToast('success', 'Skip Undone', `${stu.name} is back on the waiting list.`);
      });
    },
    [students, activeStudentId, pushToast],
  );

  const performBoarding = useCallback(
    (studentId: string, method: 'BLE_PROXIMITY' | 'PHYSICAL_ID_CARD') => {
      const stu = students.find((s) => s.id === studentId || s.rollNumber.toUpperCase() === studentId.toUpperCase());
      if (!stu) return;

      const nowStr = new Date().toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
      });

      setStudents((prev) =>
        prev.map((s) =>
          s.id === stu.id
            ? {
                ...s,
                boardingStatus: 'ON_BOARD',
                checkInMethod: method,
                bleRssiDbm: method === 'BLE_PROXIMITY' ? -44 : -90,
                boardedAtTime: nowStr,
              }
            : s,
        ),
      );
      if (stu.id === activeStudentId) {
        setArrivalStage('CLEARED_BOARDED');
        setTwoMinCountdownSec(0);
      }

      const label =
        method === 'BLE_PROXIMITY'
          ? 'Single-Gate BLE Proximity'
          : 'Physical Sreenidhi ID Card Scan';

      audioSpeechService.speakDriverAnnouncement(
        `${stu.name} boarded via ${method === 'BLE_PROXIMITY' ? 'gate proximity' : 'ID card scan'}. Timer stopped.`,
        driverVoiceEnabled,
      );
      void appendNotification({
        eventType: 'BOARDED_CONFIRMED',
        recipient: 'STUDENT',
        recipientLabel: `${stu.name} (${stu.rollNumber})`,
        title: `${label} Verified`,
        message: `Boarded at ${nowStr}. 2-min countdown cleared.`,
        channel: 'FCM_PUSH',
      });
      // Record to master Excel (dev/simulation only)
      if (import.meta.env.DEV) {
        void excelService.recordEvent('Boarding_Attendance', {
          'Roll Number': stu.rollNumber,
          'Student Name': stu.name,
          'Route ID': stu.routeId,
          'Stop Name': stu.pickupStopId,
          'Event Type': method === 'BLE_PROXIMITY' ? 'BOARDED_BLE' : 'BOARDED_ID_SCAN',
          'Check-In Method': method === 'BLE_PROXIMITY' ? 'BLE_PROXIMITY (-44 dBm)' : 'PHYSICAL_ID_SCAN',
          Notes: `Boarded at ${nowStr}.`,
        });
      }

      pushToast(
        'success',
        `Proximity Triggered: ${stu.name} Boarded`,
        `${label} verified. 2-min timer stopped.`,
      );
    },
    [students, activeStudentId, driverVoiceEnabled, appendNotification, pushToast],
  );

  const simulateGateProximityBoarding = useCallback(
    (studentId?: string) => {
      performBoarding(studentId || activeStudentId, 'BLE_PROXIMITY');
    },
    [performBoarding, activeStudentId],
  );

  const simulatePhysicalIdScan = useCallback(
    (queryOrStudentId?: string) => {
      const target =
        students.find(
          (s) =>
            s.id === queryOrStudentId ||
            s.rollNumber.toLowerCase() === (queryOrStudentId || '').toLowerCase(),
        ) ??
        students.find((s) => s.id === activeStudentId) ??
        students[0];
      if (!target) return;
      performBoarding(target.id, 'PHYSICAL_ID_CARD');
    },
    [students, activeStudentId, performBoarding],
  );

  const toggleDriverGpsDropFailover = useCallback(
    (routeId?: string) => {
      const rId = routeId || activeRouteId;
      setBuses((prev) =>
        prev.map((bus) => {
          if (bus.routeId !== rId) return bus;
          const nextSource =
            bus.telemetrySource === 'DRIVER_PRIMARY'
              ? 'CROWD_SOURCED_STUDENTS'
              : 'DRIVER_PRIMARY';
          const onboardCount = Math.max(
            2,
            students.filter(
              (s) => s.routeId === rId && s.boardingStatus === 'ON_BOARD',
            ).length + 2,
          );
          pushToast(
            nextSource === 'CROWD_SOURCED_STUDENTS' ? 'warning' : 'success',
            nextSource === 'CROWD_SOURCED_STUDENTS'
              ? 'Driver GPS Dropped — Crowd-Sourced Failover Active'
              : 'Driver Primary GPS Restored',
            nextSource === 'CROWD_SOURCED_STUDENTS'
              ? `Live bus dot seamlessly switched to ${onboardCount} onboard student phones.`
              : 'Primary cabin tablet GPS telemetry locked.',
          );
          return {
            ...bus,
            telemetrySource: nextSource,
            crowdSourcedActiveCount: onboardCount,
          };
        }),
      );
    },
    [activeRouteId, students, pushToast],
  );

  const selectAlternateReturnStop = useCallback(
    (studentId: string, stopId: string | null) => {
      const stu = students.find((s) => s.id === studentId);
      const bus = buses.find((b) => b.routeId === (stu?.routeId || activeRouteId));
      const stop = bus?.stops.find((s) => s.id === stopId);
      setStudents((prev) =>
        prev.map((s) =>
          s.id === studentId ? { ...s, alternateReturnStopId: stopId } : s,
        ),
      );
      if (stop) {
        // Record to master Excel
        void excelService.recordEvent('Return_Trip_Changes', {
          'Roll Number': stu?.rollNumber || 'UNKNOWN',
          'Student Name': stu?.name || 'Student',
          'Route ID': stu?.routeId || activeRouteId,
          'Original Drop Stop': stu?.defaultDropStopId || 'Default Campus Stop',
          'Selected Alternate Stop': stop.name,
          'Parent Notification Status': 'DISPATCHED_SMS',
        });

        pushToast(
          'info',
          'Return Drop-Off Stop Updated',
          `${stu?.name ?? 'Student'} added extra drop-off at ${stop.name} on Driver's manifest.`,
        );
      }
    },
    [students, buses, activeRouteId, pushToast],
  );

  /* ---------------- Server-Authoritative Route Optimization ---------------- */
  const [routeOptimizationPlan, setRouteOptimizationPlan] = useState<any>(null);

  const applyOptimizationPlan = useCallback(
    async (plan: any) => {
      if (!plan) return;
      setRouteOptimizationPlan(plan);
      const rId = plan.routeId;
      const skippedClusterIds: string[] =
        ENABLE_AREA_SKIPPING && Array.isArray(plan.skippedClusterIds)
          ? plan.skippedClusterIds
          : [];

      setBuses((prev) =>
        prev.map((b) => {
          const match =
            !rId ||
            b.routeId.toLowerCase().replace(/[^a-z0-9]/g, '') ===
              rId.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (!match) return b;

          const updatedStops = b.stops.map((s) => ({
            ...s,
            isBypassed:
              ENABLE_AREA_SKIPPING &&
              s.areaClusterId !== 'cluster-campus' &&
              skippedClusterIds.includes(s.areaClusterId),
          }));

          return {
            ...b,
            skippedClusterIds: ENABLE_AREA_SKIPPING ? skippedClusterIds : [],
            stops: updatedStops,
            shortcutPath: ENABLE_AREA_SKIPPING ? b.shortcutPath : undefined,
            status:
              ENABLE_AREA_SKIPPING && skippedClusterIds.length > 0
                ? 'REROUTED_SKIP_AREA'
                : b.status === 'REROUTED_SKIP_AREA'
                ? 'ON_ROUTE'
                : b.status,
          };
        }),
      );

      const baseFuelRoi = IS_DEMO_MODE ? INITIAL_FUEL_ROI : EMPTY_FUEL_ROI;
      if (!ENABLE_AREA_SKIPPING) {
        setFuelRoi(baseFuelRoi);
        return;
      }

      // Compute savings & shortcut path via OSRM
      const currentBuses = busesRef.current;
      const bus =
        currentBuses.find(
          (b) =>
            !rId ||
            b.routeId.toLowerCase().replace(/[^a-z0-9]/g, '') ===
              rId.toLowerCase().replace(/[^a-z0-9]/g, ''),
        ) || currentBuses[0];
      if (bus && bus.stops && bus.stops.length > 0) {
        try {
          const savings = await osrmRoutingService.computeOptimizationSavings(
            bus.stops,
            skippedClusterIds,
          );
          setBuses((prev) =>
            prev.map((b) => {
              const match =
                !rId ||
                b.routeId.toLowerCase().replace(/[^a-z0-9]/g, '') ===
                  rId.toLowerCase().replace(/[^a-z0-9]/g, '');
              if (!match) return b;
              return {
                ...b,
                shortcutPath:
                  skippedClusterIds.length > 0
                    ? savings.optimizedCoordinates
                    : undefined,
              };
            }),
          );
          if (skippedClusterIds.length > 0 && (savings.savedMinutes > 0 || savings.savedKm > 0)) {
            setFuelRoi({
              totalKmBypassed: Number((baseFuelRoi.totalKmBypassed + savings.savedKm).toFixed(1)),
              totalMinutesSaved: baseFuelRoi.totalMinutesSaved + savings.savedMinutes,
              dieselLitersSaved: Number((baseFuelRoi.dieselLitersSaved + savings.savedDieselLiters).toFixed(1)),
              rupeesSaved: baseFuelRoi.rupeesSaved + savings.savedRupees,
              areasSkippedCount: skippedClusterIds.length,
            });
          } else {
            setFuelRoi(baseFuelRoi);
          }
        } catch (err) {
          console.warn('Failed to compute route optimization geometry:', err);
        }
      }
    },
    [],
  );

  const applyOptimizationPlanRef = useRef(applyOptimizationPlan);
  applyOptimizationPlanRef.current = applyOptimizationPlan;

  const setAbsenceTomorrow = useCallback(
    async (
      studentRoll: string,
      notComing: boolean,
      day?: 'TODAY' | 'TODAY_EVENING' | 'TOMORROW',
    ): Promise<{ success: boolean; error?: string; locked?: boolean; lockReason?: string | null }> => {
      const res = await excelService.setAbsenceTomorrow(notComing, studentRoll, day);
      if (res.ok) {
        if (day === 'TODAY' || day === 'TODAY_EVENING') {
          setStudents((prev) =>
            prev.map((s) =>
              s.rollNumber.toUpperCase() === studentRoll.toUpperCase()
                ? {
                    ...s,
                    boardingStatus: notComing ? 'NOT_COMING' : 'WAITING',
                    notComingNote: notComing ? 'Not Travelling Today' : undefined,
                  }
                : s,
            ),
          );
        }
        if (res.routePlan) {
          applyOptimizationPlan(res.routePlan);
        }
        const dayLabel =
          day === 'TODAY'
            ? 'Today'
            : day === 'TODAY_EVENING'
            ? "Today's Evening Return"
            : 'Tomorrow';
        pushToast(
          'info',
          notComing ? `Marked Not Travelling (${dayLabel})` : `Marked Travelling (${dayLabel})`,
          notComing
            ? `Driver and transport office notified for ${dayLabel.toLowerCase()}.`
            : `You are scheduled for ${dayLabel.toLowerCase()}'s bus run.`,
        );
        return { success: true, lockReason: res.lockReason ?? null };
      } else {
        const errorMsg =
          res.error ||
          (res.status === 409
            ? 'Cutoff passed (1 hour before bus departure). Contact the Transport Office for urgent updates.'
            : 'Failed to update absence');
        pushToast('danger', 'Absence Update Failed', errorMsg);
        return {
          success: false,
          error: errorMsg,
          locked: Boolean(res.locked || res.status === 409),
          lockReason: res.lockReason ?? null,
        };
      }
    },
    [applyOptimizationPlan, pushToast],
  );

  const setClusterOptimizationOverride = useCallback(
    async (routeId: string, clusterId: string, keep: boolean) => {
      const action = keep ? 'OVERRIDE_KEEP_CLUSTER' : 'CLEAR_OVERRIDE';
      const res = await excelService.controlRouteOptimization(routeId, action, clusterId);
      if (res.success && res.plan) {
        applyOptimizationPlan(res.plan);
        pushToast(
          'success',
          'Override Updated',
          `Cluster ${clusterId} override set to ${keep ? 'FORCE KEEP' : 'AUTO'}.`,
        );
      } else {
        pushToast('danger', 'Override Failed', res.error || 'Failed to update cluster override');
      }
      return res;
    },
    [applyOptimizationPlan, pushToast],
  );

  const toggleRoutePlanLock = useCallback(
    async (routeId: string, lock: boolean) => {
      const action = lock ? 'LOCK' : 'UNLOCK';
      const res = await excelService.controlRouteOptimization(routeId, action);
      if (res.success && res.plan) {
        applyOptimizationPlan(res.plan);
        pushToast(
          'info',
          lock ? 'Route Plan Locked' : 'Route Plan Unlocked',
          `Route ${routeId} plan for tomorrow is now ${lock ? 'locked (1h pre-departure cutoff)' : 'unlocked'}.`,
        );
      } else {
        pushToast('danger', 'Lock Failed', res.error || 'Failed to toggle route plan lock');
      }
      return res;
    },
    [applyOptimizationPlan, pushToast],
  );

  const simulateAreaOptOutAndSkip = useCallback(
    async (requestedClusterId?: string) => {
      if (!ENABLE_AREA_SKIPPING) {
        pushToast(
          'info',
          'Phase 1 Pilot Policy',
          'Area-skipping is disabled during Phase 1 pilot — all stops are served.',
        );
        return;
      }
      const bus = buses.find((b) => b.routeId === activeRouteId) ?? buses[0];
      // Default to Uppal–Boduppal or Habsiguda–Nacharam cluster
      const clusterId =
        requestedClusterId ||
        bus.stops.find(
          (s) =>
            !s.isBypassed &&
            s.areaClusterId !== 'cluster-campus' &&
            s.sequence > bus.currentStopIndex + 1,
        )?.areaClusterId ||
        'cluster-habsi-nacharam';

      const targetStops = bus.stops.filter((s) => s.areaClusterId === clusterId);
      if (targetStops.length === 0) return;

      const targetStopIds = new Set(targetStops.map((s) => s.id));
      const clusterName = targetStops[0].areaClusterName;

      // Mark all students in this cluster as NOT_COMING
      setStudents((prev) =>
        prev.map((s) =>
          s.routeId === bus.routeId && targetStopIds.has(s.pickupStopId)
            ? {
                ...s,
                boardingStatus: 'NOT_COMING',
                notComingNote: 'Area Opt-Out Bypass',
              }
            : s,
        ),
      );

      const updatedStops = bus.stops.map((s) =>
        targetStopIds.has(s.id) ? { ...s, isBypassed: true } : s,
      );
      const result = await computeBypassDirections(updatedStops, targetStops);

      setBuses((prev) =>
        prev.map((b) =>
          b.routeId === bus.routeId
            ? {
                ...b,
                status: 'REROUTED_SKIP_AREA',
                skippedClusterIds: Array.from(
                  new Set([...b.skippedClusterIds, clusterId]),
                ),
                stops: updatedStops,
                shortcutPath: result.shortcutPoints,
                trafficDelayMinutes: Math.max(
                  0,
                  b.trafficDelayMinutes - result.minutesSaved,
                ),
              }
            : b,
        ),
      );

      const liters = Number((result.kmSaved * 0.32).toFixed(2));
      const rupees = Math.round(liters * 98);
      setFuelRoi((prev) => ({
        totalKmBypassed: Number((prev.totalKmBypassed + result.kmSaved).toFixed(1)),
        totalMinutesSaved: prev.totalMinutesSaved + result.minutesSaved,
        dieselLitersSaved: Number((prev.dieselLitersSaved + liters).toFixed(1)),
        rupeesSaved: prev.rupeesSaved + rupees,
        areasSkippedCount: prev.areasSkippedCount + 1,
      }));

      audioSpeechService.speakDriverAnnouncement(
        `${clusterName} empty. Rerouting via highway bypass, saving ${result.minutesSaved} minutes.`,
        driverVoiceEnabled,
      );
      void appendNotification({
        eventType: 'AREA_SKIP_REROUTE',
        recipient: 'ALL_FLEET',
        recipientLabel: `${bus.routeNumber} (${clusterName})`,
        title: `Area Skipped — ${result.kmSaved} km & ${result.minutesSaved} mins Saved`,
        message: `All riders opted out in ${clusterName}. ${result.usedLiveGoogleDirections ? 'Google Directions API' : 'Highway shortcut'} bypass applied.`,
        channel: 'DRIVER_VOICE_HUD',
      });
      pushToast(
        'success',
        `Bypass Active: Skipped ${clusterName}`,
        `Saved ${result.kmSaved} km, ${result.minutesSaved} mins, and ~₹${rupees} diesel.`,
      );
    },
    [buses, activeRouteId, driverVoiceEnabled, appendNotification, pushToast],
  );

  const simulateEarlyMetroExit = useCallback(
    (requestedStopId?: string) => {
      const stu = students.find((s) => s.id === activeStudentId) ?? students[0];
      if (!stu) return;
      const bus = buses.find((b) => b.routeId === stu.routeId) ?? buses[0];
      if (!bus || !bus.stops?.length) return;
      const metroStop =
        bus.stops.find((s) => s.id === requestedStopId) ??
        bus.stops.find((s) => Boolean(s.metroInterchange) && s.id !== stu.defaultDropStopId) ??
        bus.stops[4] ??
        bus.stops[0];
      if (!metroStop) return;

      const stopIdx = bus.stops.findIndex((s) => s.id === metroStop.id);
      const timeStr = new Date().toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
      });

      setBuses((prev) =>
        prev.map((b) =>
          b.routeId === bus.routeId
            ? {
                ...b,
                currentStopIndex: stopIdx >= 0 ? stopIdx : b.currentStopIndex,
                currentLat: metroStop.lat,
                currentLng: metroStop.lng,
              }
            : b,
        ),
      );
      setStudents((prev) =>
        prev.map((s) =>
          s.id === stu.id
            ? { ...s, boardingStatus: 'ALIGHTED_EARLY', bleRssiDbm: -99 }
            : s,
        ),
      );
      setArrivalStage('IDLE');

      void appendNotification({
        eventType: 'EARLY_UNSCHEDULED_EXIT',
        recipient: 'PARENT',
        recipientLabel: `${stu.parentName} (${stu.parentPhoneMasked})`,
        title: `Early Deboarding Alert — ${metroStop.shortName}`,
        message: `Sreenidhi Express Safety Alert: ${stu.name} (${stu.rollNumber}) got off ${bus.routeNumber} at ${metroStop.name} at ${timeStr} instead of their regular stop (${bus.stops.find((x) => x.id === stu.defaultDropStopId)?.shortName ?? 'Assigned Stop'}).`,
        channel: 'WHATSAPP_SMS_WEBHOOK',
        phoneNumber: stu.parentPhoneMasked,
      });

      pushToast(
        'warning',
        `Parent Notified: Early Exit at ${metroStop.shortName}`,
        `BLE disconnect + stationary GPS verified. SMS/WhatsApp logged for ${stu.parentName}.`,
      );
    },
    [students, activeStudentId, buses, appendNotification, pushToast],
  );

  const simulateOversleepMissedStop = useCallback(() => {
    const stu = students.find((s) => s.id === activeStudentId) ?? students[0];
    if (!stu) return;
    const bus = buses.find((b) => b.routeId === stu.routeId) ?? buses[0];
    if (!bus || !bus.stops?.length) return;
    const campusStop =
      bus.stops.find((s) => s.areaClusterId === 'cluster-campus') ||
      bus.stops[bus.stops.length - 1];
    const eveningStops = [
      { ...campusStop, sequence: 1, scheduledEveningTime: campusStop.scheduledEveningTime || '05:10 PM' },
      ...bus.stops
        .filter((s) => s.areaClusterId !== 'cluster-campus')
        .slice()
        .reverse()
        .map((s, idx) => ({ ...s, sequence: idx + 2 })),
    ];
    const dropStopId = stu.alternateReturnStopId || stu.defaultDropStopId;
    const dropIdx = eveningStops.findIndex((s) => s.id === dropStopId);
    const pastIdx = Math.min(eveningStops.length - 1, (dropIdx >= 0 ? dropIdx : 2) + 1);
    const dropStop = eveningStops[dropIdx >= 0 ? dropIdx : 2];
    const pastStop = eveningStops[pastIdx];

    setTripDirection('EVENING_FROM_CAMPUS');
    setBuses((prev) =>
      prev.map((b) =>
        b.routeId === bus.routeId && pastStop
          ? {
              ...b,
              currentStopIndex: pastIdx,
              currentLat: pastStop.lat,
              currentLng: pastStop.lng,
            }
          : b,
      ),
    );
    setStudents((prev) =>
      prev.map((s) =>
        s.id === stu.id
          ? {
              ...s,
              boardingStatus: 'OVERSLEPT',
              bleRssiDbm: -45,
              checkInMethod: s.checkInMethod === 'NONE' ? 'BLE_PROXIMITY' : s.checkInMethod,
            }
          : s,
      ),
    );

    audioSpeechService.playOversleepEmergencyAlarm();
    audioSpeechService.speakDriverAnnouncement(
      `Emergency oversleep alert! ${stu.name} missed ${dropStop?.shortName ?? 'stop'} and is still on board. Pull over safely.`,
      driverVoiceEnabled,
    );

    void appendNotification({
      eventType: 'OVERSLEEP_EMERGENCY',
      recipient: 'PARENT',
      recipientLabel: `${stu.parentName} (${stu.parentPhoneMasked})`,
      title: `URGENT: Missed Stop Oversleep Alert — ${stu.name}`,
      message: `${stu.name} remained on board ${bus.routeNumber} >250m past ${dropStop?.name ?? 'assigned stop'}. Driver alerted to halt safely near ${pastStop?.shortName ?? 'next bay'}.`,
      channel: 'WHATSAPP_SMS_WEBHOOK',
      phoneNumber: stu.parentPhoneMasked,
    });
    pushToast(
      'danger',
      `OVERSLEEP ALERT: ${stu.name} Missed ${dropStop?.shortName ?? 'Stop'}!`,
      'Simultaneous Student alarm, Driver pull-over banner, and Parent alert fired.',
    );
  }, [students, activeStudentId, buses, driverVoiceEnabled, appendNotification, pushToast]);

  const confirmOversleepSafeDropOff = useCallback(() => {
    const oversleepers = students.filter((s) => s.boardingStatus === 'OVERSLEPT');
    if (oversleepers.length === 0) return;

    setStudents((prev) =>
      prev.map((s) =>
        s.boardingStatus === 'OVERSLEPT'
          ? { ...s, boardingStatus: 'ALIGHTED_SAFE', bleRssiDbm: -99 }
          : s,
      ),
    );

    oversleepers.forEach((stu) => {
      void appendNotification({
        eventType: 'BOARDED_CONFIRMED',
        recipient: 'PARENT',
        recipientLabel: `${stu.parentName} (${stu.parentPhoneMasked})`,
        title: `Safe Drop-Off Confirmed — ${stu.name}`,
        message: `Driver confirmed ${stu.name} has safely alighted from the bus after oversleep alert.`,
        channel: 'WHATSAPP_SMS_WEBHOOK',
        phoneNumber: stu.parentPhoneMasked,
        rollNumber: stu.rollNumber,
      });
    });

    pushToast(
      'success',
      'Student Safely Dropped Off',
      'Oversleep alarm cleared and confirmation sent to parents.',
    );
  }, [students, appendNotification, pushToast]);

  const reportLostItem = useCallback(
    (
      itemType: LostItemReport['itemType'],
      seatZone: string,
      studentId?: string,
    ) => {
      const stu = students.find((s) => s.id === (studentId || activeStudentId)) ?? students[0];
      if (!stu) return;
      const report: LostItemReport = {
        id: `lost-${Date.now()}`,
        studentId: stu.id,
        studentName: stu.name,
        routeId: stu.routeId,
        itemType,
        seatZone,
        reportedAt: new Date().toLocaleTimeString('en-IN', {
          hour: '2-digit',
          minute: '2-digit',
        }),
        acknowledgedByDriver: false,
      };
      setLostItems((prev) => [report, ...prev]);

      audioSpeechService.speakDriverAnnouncement(
        `Lost item alert. ${stu.name} reported ${itemType} left near ${seatZone}.`,
        driverVoiceEnabled,
      );
      void appendNotification({
        eventType: 'LOST_ITEM_PING',
        recipient: 'DRIVER',
        recipientLabel: `Driver (${stu.routeId.toUpperCase()})`,
        title: `Lost Item Ping: ${itemType}`,
        message: `${stu.name} (${stu.rollNumber}) left ${itemType} in ${seatZone}. Check before depot.`,
        channel: 'DRIVER_VOICE_HUD',
      });
      // Record to master Excel
      void excelService.recordEvent('Lost_Item_Claims', {
        'Claim ID': report.id,
        'Roll Number': stu.rollNumber,
        'Student Name': stu.name,
        'Route ID': stu.routeId,
        'Item Type': itemType,
        'Seat Zone': seatZone,
        Status: 'PENDING_DRIVER_CHECK',
      });

      pushToast(
        'warning',
        'Lost Item Ping Sent to Driver',
        `${itemType} (${seatZone}) flagged on Driver Console.`,
      );
    },
    [students, activeStudentId, driverVoiceEnabled, appendNotification, pushToast],
  );

  const acknowledgeLostItem = useCallback(
    (itemId: string) => {
      setLostItems((prev) =>
        prev.map((item) =>
          item.id === itemId ? { ...item, acknowledgedByDriver: true } : item,
        ),
      );
      pushToast('success', 'Lost Item Secured', 'Student notified that the driver found & secured the item.');
    },
    [pushToast],
  );

  const triggerBreakdownAndRescue = useCallback(
    (targetRouteId?: string) => {
      const rId = targetRouteId || activeRouteId;
      const brokenBus = buses.find((b) => b.routeId === rId) ?? buses[0];
      // Find trailing bus with most spare capacity (prefer Route 15 or Route 18)
      const candidates = buses
        .filter((b) => b.routeId !== brokenBus.routeId && b.status !== 'BREAKDOWN_RESCUE_ACTIVE')
        .map((b) => ({
          bus: b,
          spareSeats: b.capacity - getBusOccupiedSeats(b.routeId),
        }))
        .sort((a, b) => b.spareSeats - a.spareSeats);

      const rescue = candidates[0]?.bus ?? buses[1];
      const rescueEta = rescue.routeId === 'route-15' ? 12 : 16;

      // Move broken bus near Narapally/Ghatkesar highway stretch
      const highwayStop =
        brokenBus.stops.find((s) => s.shortName.includes('Narapally')) ??
        brokenBus.stops[Math.max(0, brokenBus.stops.length - 2)];

      setBuses((prev) =>
        prev.map((b) =>
          b.routeId === brokenBus.routeId
            ? {
                ...b,
                status: 'BREAKDOWN_RESCUE_ACTIVE',
                speedKmh: 0,
                currentLat: highwayStop?.lat ?? b.currentLat,
                currentLng: highwayStop?.lng ?? b.currentLng,
                rescueAssignedRouteId: rescue.routeId,
                rescueEtaMinutes: rescueEta,
              }
            : b,
        ),
      );

      void excelService.reportIncident(
        'BREAKDOWN',
        `${brokenBus.routeNumber} breakdown near ${highwayStop?.name ?? 'corridor'}. Rescue ${rescue.routeNumber} (ETA ~${rescueEta}m) requested.`,
        brokenBus.routeId,
      );
      void excelService.setTripDelay(rescueEta, brokenBus.routeId);
      audioSpeechService.speakDriverAnnouncement(
        `Breakdown protocol activated. Rescue ${rescue.routeNumber} paired, arriving in ${rescueEta} minutes.`,
        driverVoiceEnabled,
      );
      void appendNotification({
        eventType: 'BREAKDOWN_RESCUE',
        recipient: 'ALL_FLEET',
        recipientLabel: `${brokenBus.routeNumber} → Rescue ${rescue.routeNumber}`,
        title: `Breakdown Rescue Paired (${rescue.routeNumber})`,
        message: `${brokenBus.routeNumber} halted near ${highwayStop?.name ?? 'Ghatkesar Hwy'}. Trailing ${rescue.routeNumber} (${candidates[0]?.spareSeats ?? 14} empty seats) arriving in ${rescueEta} mins. Parents & waiting students notified.`,
        channel: 'WHATSAPP_SMS_WEBHOOK',
      });
      pushToast(
        'danger',
        `Breakdown Protocol: ${rescue.routeNumber} Dispatched`,
        `Rescue bus arrives in ${rescueEta} mins with ${candidates[0]?.spareSeats ?? 14} spare seats.`,
      );
    },
    [activeRouteId, buses, getBusOccupiedSeats, driverVoiceEnabled, appendNotification, pushToast],
  );

  const clearBreakdownStatus = useCallback(
    (targetRouteId?: string) => {
      const rId = targetRouteId || activeRouteId;
      setBuses((prev) =>
        prev.map((b) =>
          b.routeId === rId
            ? {
                ...b,
                status: 'ON_ROUTE',
                speedKmh: 34,
                rescueAssignedRouteId: null,
                rescueEtaMinutes: null,
              }
            : b,
        ),
      );
      pushToast('success', 'Bus Restored to Normal Service', 'Breakdown rescue flag cleared.');
    },
    [activeRouteId, pushToast],
  );

  const swapDriverViaWindshieldQr = useCallback(
    (routeId: string, substituteName: string) => {
      const cleanName = substituteName.trim() || 'Sub. Driver Ramesh Babu';
      setActiveRouteId(routeId);
      setBuses((prev) =>
        prev.map((b) =>
          b.routeId === routeId ? { ...b, driverName: cleanName } : b,
        ),
      );
      void excelService.swapRouteDriver(routeId, cleanName);
      audioSpeechService.speakDriverAnnouncement(
        `Windshield QR verified. Loaded ${routeId.replace('-', ' ')} manifest for ${cleanName}.`,
        driverVoiceEnabled,
      );
      pushToast(
        'success',
        'Windshield QR Swap Complete',
        `Console synced to ${routeId.toUpperCase()} for ${cleanName}.`,
      );
    },
    [driverVoiceEnabled, pushToast],
  );

  const toggleWakeUpAlarmPreference = useCallback((studentId: string) => {
    setStudents((prev) =>
      prev.map((s) =>
        s.id === studentId ? { ...s, wakeUpAlarmEnabled: !s.wakeUpAlarmEnabled } : s,
      ),
    );
  }, []);

  const setScheduleMode = useCallback(
    (mode: ScheduleMode) => {
      setScheduleModeState(mode);
      setBuses((prev) =>
        prev.map((b) => {
          if (mode === 'EXAM_HALF_DAY') {
            if (b.routeId === 'route-22') {
              return {
                ...b,
                status: 'MERGED_EXAM_MODE',
                campusParkingBay: 'Merged → Bay 15',
                departureCountdownSec: 180,
              };
            }
            return {
              ...b,
              status: b.status === 'BREAKDOWN_RESCUE_ACTIVE' ? b.status : 'BOARDING_AT_BAY',
              departureCountdownSec: 210,
            };
          }
          if (mode === 'FEST_EVENTS') {
            return {
              ...b,
              status: 'BOARDING_AT_BAY',
              departureCountdownSec: 900,
              campusParkingBay: `Fest Shuttle ${b.campusParkingBay.split(' ')[0]} ${b.routeNumber.split(' ')[1]}`,
            };
          }
          const orig = INITIAL_BUS_FLEET.find((o) => o.routeId === b.routeId);
          return {
            ...b,
            status: 'ON_ROUTE',
            campusParkingBay: orig?.campusParkingBay ?? b.campusParkingBay,
            departureCountdownSec: orig?.departureCountdownSec ?? 360,
          };
        }),
      );

      const modeLabel =
        mode === 'EXAM_HALF_DAY'
          ? 'Mid-Term / Semester Exam Half-Day Mode (1:15 PM Departure, Route 22 Merged)'
          : mode === 'FEST_EVENTS'
            ? 'Campus Fest / Sreenidhi ASCEND Mode (Late 6:30 PM Evening Shuttles)'
            : 'Regular Campus Schedule (08:45 AM / 04:15 PM)';

      void appendNotification({
        eventType: 'SCHEDULE_MODE_BROADCAST',
        recipient: 'ALL_FLEET',
        recipientLabel: 'All Sreenidhi Students & Parents',
        title: `Schedule Mode Switched: ${mode}`,
        message: `Admin activated ${modeLabel}. Campus TV boards & bays updated automatically.`,
        channel: 'FCM_PUSH',
      });
      pushToast('info', 'Fleet Schedule Mode Updated', modeLabel);
    },
    [appendNotification, pushToast],
  );

  const addRouteStop = useCallback(
    (routeId: string, stop: Omit<RouteStop, 'id' | 'sequence'>) => {
      setBuses((prev) =>
        prev.map((b) => {
          if (b.routeId !== routeId) return b;
          const newStop: RouteStop = {
            ...stop,
            id: `${routeId}-s${b.stops.length + 1}-${Date.now().toString().slice(-3)}`,
            sequence: b.stops.length + 1,
          };
          return { ...b, stops: [...b.stops, newStop] };
        }),
      );
      pushToast('success', 'Stop Added to Route', `${stop.name} added to geofence registry.`);
    },
    [pushToast],
  );

  const updateCampusParkingBay = useCallback(
    (routeId: string, row: string, bay: string) => {
      setBuses((prev) =>
        prev.map((b) =>
          b.routeId === routeId
            ? { ...b, campusParkingRow: row, campusParkingBay: bay }
            : b,
        ),
      );
      pushToast('success', 'Campus Bay Reassigned', `Updated to ${row}, ${bay} on Lobby TV Board.`);
    },
    [pushToast],
  );

  const resetDemoState = useCallback(() => {
    setBuses(structuredClone(INITIAL_BUS_FLEET));
    setStudents(IS_DEMO_MODE ? structuredClone(INITIAL_STUDENTS) : []);
    setNotifications(IS_DEMO_MODE ? INITIAL_NOTIFICATION_LOGS : []);
    setLostItems([]);
    setFuelRoi(IS_DEMO_MODE ? INITIAL_FUEL_ROI : EMPTY_FUEL_ROI);
    setAutoDriveEnabled(false);
    setArrivalStage('IDLE');
    setTwoMinCountdownSec(120);
    setScheduleModeState('REGULAR');
    setWakeUpBannerStopName(null);
    pushToast('info', 'State Reset', 'All Sreenidhi routes & live feeds restored.');
  }, [pushToast]);

  const toggleMobilePreviewFrame = useCallback(() => {
    setMobilePreviewFrame((prev) => {
      const next = !prev;
      if (!next && !isMobileViewport) {
        setIsSimDrawerOpen(false);
      }
      return next;
    });
    void nativeDeviceService.triggerHaptic('light');
  }, [isMobileViewport]);

  const stopActivePhoneGps = useCallback(() => {
    gpsStopWatchRef.current?.();
    gpsStopWatchRef.current = null;
    setLivePhoneGpsActive(false);
    setGpsConnectionStatus('IDLE');
    setGpsAccuracyMeters(null);
    void nativeDeviceService.releaseWakeLock();
  }, []);

  const gpsStartingRef = useRef(false);
  const gpsGenerationRef = useRef(0);
  const activeRouteIdRef = useRef(activeRouteId);
  activeRouteIdRef.current = activeRouteId;
  const deadZoneBreadcrumbsRef = useRef<Array<Record<string, any>>>([]);

  const setLivePhoneGps = useCallback(async (enabled: boolean): Promise<boolean> => {
    if (!enabled) {
      gpsGenerationRef.current += 1;
      gpsStartingRef.current = false;
      stopActivePhoneGps();
      return true;
    }
    if (gpsStopWatchRef.current || gpsStartingRef.current) {
      setLivePhoneGpsActive(true);
      return true;
    }

    gpsStartingRef.current = true;
    const gen = ++gpsGenerationRef.current;
    setLivePhoneGpsActive(true);
    setGpsConnectionStatus('RECONNECTING');
    void nativeDeviceService.triggerHaptic('medium');
    void nativeDeviceService.acquireWakeLock();
    let permissionDenied = false;

    let stopFn: () => void;
    try {
      stopFn = await nativeDeviceService.watchLiveGps(
      (lat, lng, speedKmh, accuracyM, heading) => {
        if (gpsGenerationRef.current !== gen) return;
        const liveRouteId = activeRouteIdRef.current;
        setGpsConnectionStatus('CONNECTED');
        if (typeof accuracyM === 'number') setGpsAccuracyMeters(accuracyM);

        const latestBus = busesRef.current.find((b) => b.routeId === liveRouteId) ?? busesRef.current[0];
        let nextTelemetryStopIndex = latestBus?.currentStopIndex ?? 0;
        if (latestBus && latestBus.status === 'ON_ROUTE') {
          const directed = getDirectedStops(latestBus);
          if (directed.length > 0) {
            const proj = projectGpsOntoStops(lat, lng, directed, latestBus.currentStopIndex, latestBus.segmentProgress);
            if (proj.isGpsProjected) {
              nextTelemetryStopIndex = advanceMonotonicStopIndex(
                latestBus.currentStopIndex,
                proj.segmentIndex,
                proj.isGpsProjected,
                directed.length,
              );
            }
          }
        }

        setBuses((prev) =>
          prev.map((b) => {
            if (b.routeId !== liveRouteId) return b;
            let nextStopIndex = b.currentStopIndex;
            let nextSegProgress = b.segmentProgress;
            if (b.status === 'ON_ROUTE') {
              const directed = getDirectedStops(b);
              if (directed.length > 0) {
                const proj = projectGpsOntoStops(lat, lng, directed, b.currentStopIndex, b.segmentProgress);
                if (proj.isGpsProjected) {
                  nextStopIndex = advanceMonotonicStopIndex(
                    b.currentStopIndex,
                    proj.segmentIndex,
                    proj.isGpsProjected,
                    directed.length,
                  );
                  nextSegProgress = proj.segmentProgress;
                }
              }
            }
            return {
              ...b,
              currentLat: lat,
              currentLng: lng,
              speedKmh,
              currentStopIndex: nextStopIndex,
              segmentProgress: nextSegProgress,
              gpsStatus: 'CONNECTED',
              gpsAccuracyMeters: accuracyM ?? b.gpsAccuracyMeters ?? null,
              gpsSource: 'DRIVER_GPS',
              isBackupGps: false,
            };
          }),
        );

        void firebaseService.publishBusTelemetry(liveRouteId, {
          routeId: liveRouteId,
          lat,
          lng,
          speedKmh,
          currentStopIndex: nextTelemetryStopIndex,
          status: latestBus?.status ?? 'ON_ROUTE',
          flyoverBypassActive: latestBus?.flyoverBypassActive ?? false,
          skippedClusterIds: latestBus?.skippedClusterIds ?? [],
          telemetrySource: 'DRIVER_PRIMARY',
          updatedAt: Date.now(),
        });

        const telemetryPayload = {
          routeId: liveRouteId,
          lat,
          lng,
          speedKmh,
          accuracyM,
          heading,
          currentStopIndex: nextTelemetryStopIndex,
          source: 'PHONE_GPS',
          timestamp: Date.now(),
        };
        void excelService.sendBusTelemetry(telemetryPayload).then((ok) => {
          if (!ok) {
            deadZoneBreadcrumbsRef.current = [...deadZoneBreadcrumbsRef.current, telemetryPayload].slice(-20);
          } else {
            deadZoneBreadcrumbsRef.current = [];
          }
        });
      },
      (errMsg) => {
        const lower = errMsg.toLowerCase();
        if (lower.includes('denied') || lower.includes('permission') || lower.includes('unavailable on this device')) {
          permissionDenied = true;
          stopActivePhoneGps();
          pushToast('warning', 'Device GPS Notice', errMsg);
        } else {
          // Transient timeout / weak signal: keep watcher & 15s watchdog running cleanly
          setGpsConnectionStatus('RECONNECTING');
        }
      },
      (status, accuracyM) => {
        setGpsConnectionStatus(status);
        if (typeof accuracyM === 'number') setGpsAccuracyMeters(accuracyM);
      },
    );
    } finally {
      gpsStartingRef.current = false;
    }

    if (gpsGenerationRef.current !== gen || permissionDenied) {
      stopFn();
      return false;
    }
    gpsStopWatchRef.current = stopFn;
    pushToast(
      'success',
      'Live Phone GPS Active',
      `Streaming device coordinates for ${activeRouteId.toUpperCase()}.`,
    );
    return true;
  }, [activeRouteId, getDirectedStops, pushToast, stopActivePhoneGps]);

  const toggleLivePhoneGps = useCallback(async (): Promise<boolean> => {
    if (livePhoneGpsActive) {
      stopActivePhoneGps();
      pushToast('info', 'Phone GPS Stream Stopped', 'Live phone GPS paused.');
      return true;
    }
    return setLivePhoneGps(true);
  }, [livePhoneGpsActive, stopActivePhoneGps, setLivePhoneGps, pushToast]);

  const toggleCrowdBackupOptIn = useCallback(() => {
    setCrowdBackupOptIn((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('sreenidhi_crowd_backup_optin', next ? 'true' : 'false');
      } catch {}
      return next;
    });
  }, []);

  const triggerPwaInstall = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    const promptEvt = deferredInstallPrompt || (typeof window !== 'undefined' ? (window as any).__sreenidhiInstallPrompt : null);
    if (!promptEvt || typeof promptEvt.prompt !== 'function') {
      return 'unavailable';
    }
    try {
      await promptEvt.prompt();
      const choice = await promptEvt.userChoice;
      (window as any).__sreenidhiInstallPrompt = null;
      setDeferredInstallPrompt(null);
      return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed';
    } catch {
      return 'unavailable';
    }
  }, [deferredInstallPrompt]);

  // Global PWA beforeinstallprompt capture
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPromptReady = (e: any) => {
      e?.preventDefault?.();
      (window as any).__sreenidhiInstallPrompt = e;
      setDeferredInstallPrompt(e);
    };
    const onCustomReady = () => {
      setDeferredInstallPrompt((window as any).__sreenidhiInstallPrompt ?? null);
    };
    const onInstalled = () => {
      (window as any).__sreenidhiInstallPrompt = null;
      setDeferredInstallPrompt(null);
      pushToast('success', 'App Installed', 'Sreenidhi Express has been added to your home screen.');
    };
    window.addEventListener('beforeinstallprompt', onPromptReady);
    window.addEventListener('sreenidhi-install-prompt-ready', onCustomReady);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPromptReady);
      window.removeEventListener('sreenidhi-install-prompt-ready', onCustomReady);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, [pushToast]);

  // Real-time server SSE bus location and telemetry subscription for students, parents, drivers and admins
  const [isBusLocationStale, setIsBusLocationStale] = useState<boolean>(false);

  const getDirectedStopsRef = useRef(getDirectedStops);
  getDirectedStopsRef.current = getDirectedStops;

  // Flush latest buffered dead-zone breadcrumb when device reconnects
  useEffect(() => {
    const flushBreadcrumbOnOnline = () => {
      const crumbs = deadZoneBreadcrumbsRef.current;
      if (!crumbs.length || !livePhoneGpsActive) return;
      const latest = crumbs[crumbs.length - 1];
      if (!latest || Date.now() - Number(latest.timestamp || 0) > 90_000) {
        deadZoneBreadcrumbsRef.current = [];
        return;
      }
      void excelService.sendBusTelemetry({ ...latest, timestamp: Date.now() }).then((ok) => {
        if (ok) deadZoneBreadcrumbsRef.current = [];
      });
    };
    window.addEventListener('online', flushBreadcrumbOnOnline);
    return () => window.removeEventListener('online', flushBreadcrumbOnOnline);
  }, [livePhoneGpsActive]);

  useEffect(() => {
    if (!currentUser || !['STUDENT', 'PARENT', 'DRIVER', 'ADMIN'].includes(currentUser.role) || !excelService.getAuthToken()) return;
    let cancelled = false;
    const route = activeRouteId || 'route-51';
    const unsub = excelService.subscribeBusLiveStream(
      route,
      (t: any) => {
        if (cancelled || !t || !t.routeId || !Number.isFinite(t.lat) || !Number.isFinite(t.lng)) return;
        if (!t.isBackupGps) {
          setIsBusLocationStale(false);
        }
        setBuses((prev) =>
          prev.map((b) => {
            if (b.routeId !== t.routeId) return b;
            const incomingIdx = typeof t.currentStopIndex === 'number' ? t.currentStopIndex : b.currentStopIndex;
            const baselineIdx = Math.max(b.currentStopIndex, incomingIdx);
            const directed = getDirectedStopsRef.current(b);
            const proj =
              directed.length > 0 && Number.isFinite(t.lat) && Number.isFinite(t.lng)
                ? projectGpsOntoStops(t.lat, t.lng, directed, baselineIdx, b.segmentProgress)
                : null;
            const resolvedStopIdx = proj?.isGpsProjected
              ? advanceMonotonicStopIndex(baselineIdx, proj.segmentIndex, true, directed.length)
              : baselineIdx;
            const resolvedProgress = proj?.isGpsProjected ? proj.segmentProgress : b.segmentProgress;
            return {
              ...b,
              status: b.status === 'BREAKDOWN_RESCUE_ACTIVE' ? b.status : 'ON_ROUTE',
              currentLat: t.lat,
              currentLng: t.lng,
              speedKmh: typeof t.speedKmh === 'number' ? t.speedKmh : b.speedKmh,
              currentStopIndex: resolvedStopIdx,
              segmentProgress: resolvedProgress,
              trafficDelayMinutes: typeof t.delayMinutes === 'number' ? t.delayMinutes : b.trafficDelayMinutes,
              flyoverBypassActive: t.flyoverBypassActive === true,
              isBackupGps: Boolean(t.isBackupGps),
              gpsSource: t.source || (t.isBackupGps ? 'CROWD_BACKUP' : 'DRIVER_GPS'),
              gpsAccuracyMeters: typeof t.accuracyM === 'number' ? t.accuracyM : b.gpsAccuracyMeters,
              minSpeedKmh: t.minSpeedKmh ?? b.minSpeedKmh,
              maxSpeedKmh: t.maxSpeedKmh ?? b.maxSpeedKmh,
              avgSpeedKmh: t.avgSpeedKmh ?? b.avgSpeedKmh,
              speedSampleCount: typeof t.speedSampleCount === 'number' ? t.speedSampleCount : b.speedSampleCount,
            };
          }),
        );
      },
      (statusEvt: any) => {
        if (cancelled) return;
        if (statusEvt.type === 'BUS_STALE') {
          setIsBusLocationStale(true);
        } else if (statusEvt.type === 'BUS_RECOVERED') {
          setIsBusLocationStale(false);
          setBuses((prev) =>
            prev.map((b) =>
              b.routeId === (statusEvt.data?.routeId || route)
                ? { ...b, isBackupGps: false, gpsSource: 'DRIVER_GPS' }
                : b,
            ),
          );
        } else if (statusEvt.type === 'BUS_DELAY') {
          const delay = Number(statusEvt.data?.delayMinutes) || 0;
          setBuses((prev) =>
            prev.map((b) =>
              b.routeId === (statusEvt.data?.routeId || route)
                ? { ...b, trafficDelayMinutes: delay }
                : b,
            ),
          );
        } else if (statusEvt.type === 'BUS_TRIP') {
          const evtRoute = statusEvt.data?.routeId || route;
          const running = Boolean(statusEvt.data?.running);
          setBuses((prev) =>
            prev.map((b) => {
              if (b.routeId !== evtRoute) return b;
              if (running) {
                return { ...b, status: 'ON_ROUTE' };
              }
              const originStop = getDirectedStopsRef.current(b)[0] ?? b.stops[0];
              return {
                ...b,
                status: 'BOARDING_AT_BAY',
                boardedCount: 0,
                speedKmh: 0,
                currentStopIndex: 0,
                segmentProgress: 0,
                trafficDelayMinutes: 0,
                currentLat: originStop?.lat ?? b.currentLat,
                currentLng: originStop?.lng ?? b.currentLng,
                isBackupGps: false,
                gpsSource: undefined,
                gpsAccuracyMeters: null,
              };
            }),
          );
          if (!running) {
            setStudents((prev) =>
              prev.map((s) =>
                s.routeId === evtRoute && (s.boardingStatus === 'ON_BOARD' || s.boardingStatus === 'NOT_COMING')
                  ? { ...s, boardingStatus: 'WAITING', checkInMethod: 'NONE', notComingNote: undefined }
                  : s,
              ),
            );
            setArrivalStage('IDLE');
            setTwoMinCountdownSec(0);
          }
        } else if (statusEvt.type === 'STOP_BOARDED') {
          const count = Number(statusEvt.data?.headcount) || 0;
          setBuses((prev) =>
            prev.map((b) =>
              b.routeId === (statusEvt.data?.routeId || route)
                ? { ...b, boardedCount: count }
                : b,
            ),
          );
        } else if (statusEvt.type === 'HEADCOUNT_UPDATED' || statusEvt.type === 'TRIP_STATE_UPDATED') {
          const evtRoute = statusEvt.data?.routeId || route;
          const rawHc = statusEvt.data?.headcount;
          const nextHeadcount = rawHc !== undefined && rawHc !== null && rawHc !== '' ? Number(rawHc) : NaN;
          const nextRunning = statusEvt.data?.running;
          const nextDelay = statusEvt.data?.delayMinutes;
          setBuses((prev) =>
            prev.map((b) => {
              if (b.routeId !== evtRoute) return b;
              if (nextRunning === false) {
                const originStop = getDirectedStopsRef.current(b)[0] ?? b.stops[0];
                return {
                  ...b,
                  boardedCount: Number.isFinite(nextHeadcount) ? nextHeadcount : 0,
                  status: 'BOARDING_AT_BAY',
                  speedKmh: 0,
                  currentStopIndex: 0,
                  segmentProgress: 0,
                  trafficDelayMinutes: 0,
                  currentLat: originStop?.lat ?? b.currentLat,
                  currentLng: originStop?.lng ?? b.currentLng,
                  isBackupGps: false,
                  gpsSource: undefined,
                  gpsAccuracyMeters: null,
                  minSpeedKmh: statusEvt.data?.minSpeedKmh ?? b.minSpeedKmh,
                  maxSpeedKmh: statusEvt.data?.maxSpeedKmh ?? b.maxSpeedKmh,
                  avgSpeedKmh: statusEvt.data?.avgSpeedKmh ?? b.avgSpeedKmh,
                  speedSampleCount: typeof statusEvt.data?.speedSampleCount === 'number' ? statusEvt.data.speedSampleCount : b.speedSampleCount,
                };
              }
              return {
                ...b,
                boardedCount: Number.isFinite(nextHeadcount) ? nextHeadcount : b.boardedCount,
                status: typeof nextRunning === 'boolean' ? (nextRunning ? 'ON_ROUTE' : 'BOARDING_AT_BAY') : b.status,
                trafficDelayMinutes: typeof nextDelay === 'number' ? nextDelay : b.trafficDelayMinutes,
                minSpeedKmh: statusEvt.data?.minSpeedKmh ?? b.minSpeedKmh,
                maxSpeedKmh: statusEvt.data?.maxSpeedKmh ?? b.maxSpeedKmh,
                avgSpeedKmh: statusEvt.data?.avgSpeedKmh ?? b.avgSpeedKmh,
                speedSampleCount: typeof statusEvt.data?.speedSampleCount === 'number' ? statusEvt.data.speedSampleCount : b.speedSampleCount,
              };
            }),
          );
          setLastAdminEvent({ type: statusEvt.type, data: statusEvt.data, ts: Date.now() });
        } else if (
          statusEvt.type === 'STOP_LOG_UPDATED' ||
          statusEvt.type === 'STOP_DWELL_RECORDED' ||
          statusEvt.type === 'REGISTRATION_CREATED' ||
          statusEvt.type === 'REGISTRATION_VERIFIED' ||
          statusEvt.type === 'ROSTER_UPDATED' ||
          statusEvt.type === 'TECH_FEEDBACK_UPDATED' ||
          statusEvt.type === 'INCIDENT_REPORTED' ||
          statusEvt.type === 'PASSWORD_RESET_REQUESTED' ||
          statusEvt.type === 'PASSWORD_RESET_COMPLETED'
        ) {
          setLastAdminEvent({ type: statusEvt.type, data: statusEvt.data, ts: Date.now() });
          if (
            (statusEvt.type === 'REGISTRATION_VERIFIED' || statusEvt.type === 'ROSTER_UPDATED') &&
            (currentUser.role === 'DRIVER' || currentUser.role === 'ADMIN')
          ) {
            void excelService.getAllStudents().then((rows) => {
              if (!Array.isArray(rows)) return;
              const currentBuses = busesRef.current;
              setStudents(rows.map((r) => studentFromProfile(r, currentBuses, null)));
            }).catch(() => {});
          }
        } else if (statusEvt.type === 'STOP_TIMER_STARTED') {
          const evtRoute = statusEvt.data?.routeId || route;
          if (evtRoute !== route) return;
          if (currentUser.role === 'STUDENT' || currentUser.role === 'PARENT') {
            const evtStop = normalStopName(statusEvt.data?.stopName || '');
            const myBus = busesRef.current.find((b) => b.routeId === route) ?? busesRef.current[0];
            const myPickup = activeStudentRef.current?.pickupStopId || '';
            const myStopObj = myBus?.stops.find(
              (s) => s.id === myPickup || normalStopName(s.name) === normalStopName(myPickup) || normalStopName(s.shortName) === normalStopName(myPickup)
            );
            const matchesMyStop =
              !evtStop ||
              (myStopObj && (normalStopName(myStopObj.name) === evtStop || normalStopName(myStopObj.shortName) === evtStop)) ||
              normalStopName(myPickup) === evtStop;
            if (!matchesMyStop) return;
          }
          const duration = Number(statusEvt.data?.durationSeconds) || 120;
          setTwoMinCountdownSec(duration);
          setArrivalStage('ARRIVED_2_MIN_TIMER');
        } else if (statusEvt.type === 'STOP_TIMER_CLEARED') {
          setTwoMinCountdownSec(0);
          setArrivalStage('IDLE');
        } else if (statusEvt.type === 'STUDENT_BOARDED') {
          const roll = statusEvt.data?.rollNumber;
          const evtRouteId = statusEvt.data?.routeId;
          const nextHeadcount = statusEvt.data?.headcount;
          if (typeof nextHeadcount === 'number' && evtRouteId) {
            setBuses((prev) =>
              prev.map((b) => (b.routeId === evtRouteId ? { ...b, boardedCount: nextHeadcount } : b))
            );
          }
          if (roll) {
            setStudents((prev) =>
              prev.map((s) =>
                s.rollNumber.toUpperCase() === roll.toUpperCase()
                  ? { ...s, boardingStatus: 'ON_BOARD', checkInMethod: statusEvt.data?.method || 'STUDENT_SELF_TAP' }
                  : s
              )
            );
            if (activeStudentRef.current?.rollNumber.toUpperCase() === roll.toUpperCase()) {
              setArrivalStage('CLEARED_ON_BOARD');
              setTwoMinCountdownSec(0);
            }
          }
        } else if (statusEvt.type === 'STUDENT_OPT_OUT') {
          const roll = statusEvt.data?.rollNumber;
          if (roll) {
            setStudents((prev) =>
              prev.map((s) =>
                s.rollNumber.toUpperCase() === roll.toUpperCase()
                  ? { ...s, boardingStatus: 'NOT_COMING', notComingNote: statusEvt.data?.note || 'Skipping stop' }
                  : s
              )
            );
            if (activeStudentRef.current?.rollNumber.toUpperCase() === roll.toUpperCase()) {
              setArrivalStage('CLEARED_SKIPPED');
              setTwoMinCountdownSec(0);
            }
          }
        } else if (statusEvt.type === 'STUDENT_OPT_OUT_UNDO') {
          const roll = statusEvt.data?.rollNumber;
          if (roll) {
            setStudents((prev) =>
              prev.map((s) =>
                s.rollNumber.toUpperCase() === roll.toUpperCase() && s.boardingStatus === 'NOT_COMING'
                  ? { ...s, boardingStatus: 'WAITING', notComingNote: undefined }
                  : s
              )
            );
            if (activeStudentRef.current?.rollNumber.toUpperCase() === roll.toUpperCase()) {
              setArrivalStage('IDLE');
            }
          }
        } else if (statusEvt.type === 'route_plan_updated' || statusEvt.type === 'ROUTE_PLAN_UPDATED') {
          const plan = statusEvt.data?.plan || statusEvt.data;
          if (plan) applyOptimizationPlanRef.current(plan);
        } else if (statusEvt.type === 'STUDENT_SAFETY_ALERT' && statusEvt.data) {
          if (currentUser.role === 'DRIVER') {
            const alertRoll = String(statusEvt.data.rollNumber || '').trim().toUpperCase();
            const alertCat = String(statusEvt.data.category || '').toUpperCase();
            if (alertRoll && alertCat.includes('OVERSLEEP')) {
              setStudents((prev) =>
                prev.map((s) =>
                  s.rollNumber.toUpperCase() === alertRoll
                    ? { ...s, boardingStatus: 'OVERSLEPT' }
                    : s,
                ),
              );
            }
            audioSpeechService.playOversleepEmergencyAlarm();
            pushToast(
              'danger',
              `SAFETY ALERT: ${statusEvt.data.category}`,
              `${statusEvt.data.studentName} (${statusEvt.data.rollNumber}): ${statusEvt.data.message}`
            );
          }
        } else if (statusEvt.type === 'PARENT_ALERT' && statusEvt.data) {
          if (currentUser.role === 'PARENT') {
            const title = statusEvt.data.title || 'Transport Alert';
            const message = statusEvt.data.message || 'New update regarding your ward transit.';
            pushToast('info', title, message);
            void nativeDeviceService.sendMobileNotification(title, message);
          }
        } else if (statusEvt.type === 'DRIVER_SWAPPED') {
          const nextDriver = typeof statusEvt.data?.driverName === 'string' ? statusEvt.data.driverName.trim() : '';
          const targetRoute = statusEvt.data?.routeId || route;
          if (nextDriver) {
            setBuses((prev) =>
              prev.map((b) => (b.routeId === targetRoute ? { ...b, driverName: nextDriver } : b))
            );
          }
        }
      },
    );

    // Initial check for active stop timer on server
    excelService.getStopTimer(route).then((res) => {
      if (cancelled || !res || !res.active || typeof res.remainingSeconds !== 'number' || res.remainingSeconds <= 0) {
        return;
      }
      if (currentUser.role === 'STUDENT' || currentUser.role === 'PARENT') {
        const evtStop = normalStopName(res.stopName || '');
        const myBus = busesRef.current.find((b) => b.routeId === route) ?? busesRef.current[0];
        const myPickup = activeStudentRef.current?.pickupStopId || '';
        const myStopObj = myBus?.stops.find(
          (s) => s.id === myPickup || normalStopName(s.name) === normalStopName(myPickup) || normalStopName(s.shortName) === normalStopName(myPickup)
        );
        const matchesMyStop =
          !evtStop ||
          (myStopObj && (normalStopName(myStopObj.name) === evtStop || normalStopName(myStopObj.shortName) === evtStop)) ||
          normalStopName(myPickup) === evtStop;
        if (!matchesMyStop) return;
      }
      setTwoMinCountdownSec(res.remainingSeconds);
      setArrivalStage('ARRIVED_2_MIN_TIMER');
    });

    // Initial fetch for server-authoritative route optimization
    excelService.getRouteOptimization(route).then((plan) => {
      if (!cancelled && plan && (plan.success || plan.routeId)) {
        applyOptimizationPlanRef.current(plan);
      }
    });

    // Hydrate authoritative live trip state & headcount on mount for all portals (Student / Driver / Admin)
    excelService.getRouteTripState(route).then((st) => {
      if (cancelled || !st.ok) return;
      setBuses((prev) =>
        prev.map((b) => {
          if (b.routeId !== route) return b;
          if (!st.running) {
            const originStop = getDirectedStopsRef.current(b)[0] ?? b.stops[0];
            return {
              ...b,
              driverName: st.driverName || b.driverName,
              boardedCount: typeof st.headcount === 'number' ? st.headcount : 0,
              status: 'BOARDING_AT_BAY',
              speedKmh: 0,
              currentStopIndex: 0,
              segmentProgress: 0,
              trafficDelayMinutes: 0,
              currentLat: originStop?.lat ?? b.currentLat,
              currentLng: originStop?.lng ?? b.currentLng,
              isBackupGps: false,
              gpsSource: undefined,
              gpsAccuracyMeters: null,
              minSpeedKmh: st.minSpeedKmh ?? b.minSpeedKmh,
              maxSpeedKmh: st.maxSpeedKmh ?? b.maxSpeedKmh,
              avgSpeedKmh: st.avgSpeedKmh ?? b.avgSpeedKmh,
              speedSampleCount: typeof st.speedSampleCount === 'number' ? st.speedSampleCount : b.speedSampleCount,
            };
          }
          return {
            ...b,
            driverName: st.driverName || b.driverName,
            boardedCount: typeof st.headcount === 'number' ? st.headcount : b.boardedCount,
            status: 'ON_ROUTE',
            trafficDelayMinutes: typeof st.delayMinutes === 'number' ? st.delayMinutes : b.trafficDelayMinutes,
            isBackupGps: Boolean(st.isBackupGps),
            gpsSource: st.isBackupGps ? 'CROWD_BACKUP' : (st.telemetrySource ? 'DRIVER_GPS' : undefined),
            minSpeedKmh: st.minSpeedKmh ?? b.minSpeedKmh,
            maxSpeedKmh: st.maxSpeedKmh ?? b.maxSpeedKmh,
            avgSpeedKmh: st.avgSpeedKmh ?? b.avgSpeedKmh,
            speedSampleCount: typeof st.speedSampleCount === 'number' ? st.speedSampleCount : b.speedSampleCount,
          };
        }),
      );
    }).catch(() => {});

    // Hydrate real SQLite student roster for Driver and Admin (never demo rows in prod)
    if (currentUser.role === 'ADMIN' || currentUser.role === 'DRIVER') {
      excelService.getAllStudents().then((rows) => {
        if (cancelled || !Array.isArray(rows) || rows.length === 0) return;
        const currentBuses = busesRef.current;
        const mapped = rows.map((r) => studentFromProfile(r, currentBuses, null));
        setStudents(mapped);
      }).catch(() => {});
    }

    return () => {
      cancelled = true;
      unsub();
    };
  }, [currentUser?.role, currentUser?.routeId, currentUser?.rollNumber, activeRouteId]);

  const updateStudentEmail = useCallback(async (email: string): Promise<{ success: boolean; message?: string }> => {
    const res = await excelService.updateStudentEmail(email);
    if (!res.success) {
      return { success: false, message: res.message || 'Could not update email address.' };
    }
    const cleanEmail = res.email ?? email.trim().toLowerCase();
    const targetRoll = (activeStudentRef.current?.rollNumber || currentUser?.rollNumber || currentUser?.wardRoll || '').toUpperCase();
    if (targetRoll) {
      setStudents((prev) =>
        prev.map((s) => (s.rollNumber.toUpperCase() === targetRoll ? { ...s, email: cleanEmail } : s)),
      );
    }
    if (currentUser) {
      const updatedUser = { ...currentUser, email: cleanEmail };
      setCurrentUser(updatedUser);
      try {
        localStorage.setItem('transitpulse_auth_user_v1', JSON.stringify(updatedUser));
      } catch {}
    }
    pushToast('success', 'Email Saved', cleanEmail ? `Password reset emails enabled for ${cleanEmail}.` : 'Optional email removed.');
    return { success: true };
  }, [currentUser, pushToast]);

  // Auto BUS_STALE failover: boarded opted-in student temporarily shares backup GPS until driver telemetry recovers
  useEffect(() => {
    if (
      currentUser?.role !== 'STUDENT' ||
      !isBusLocationStale ||
      !crowdBackupOptIn ||
      activeStudent?.boardingStatus !== 'ON_BOARD' ||
      !excelService.getAuthToken()
    ) {
      return;
    }
    let active = true;
    let stopWatcher: (() => void) | null = null;
    void nativeDeviceService.watchLiveGps(
      (lat, lng, speedKmh, accuracyM, heading) => {
        if (!active) return;
        void excelService.sendCrowdTelemetry({ lat, lng, speedKmh, accuracyM, heading });
      },
    ).then((stopFn) => {
      if (!active) {
        stopFn();
      } else {
        stopWatcher = stopFn;
      }
    });
    return () => {
      active = false;
      stopWatcher?.();
    };
  }, [currentUser?.role, isBusLocationStale, crowdBackupOptIn, activeStudent?.boardingStatus]);

  const resetTripBoarding = useCallback((routeId?: string) => {
    const targetRoute = routeId || activeRouteId;
    setBuses((prev) =>
      prev.map((b) => {
        if (b.routeId !== targetRoute) return b;
        const originStop = getDirectedStops(b)[0] ?? b.stops[0];
        return {
          ...b,
          boardedCount: 0,
          status: 'BOARDING_AT_BAY',
          speedKmh: 0,
          currentStopIndex: 0,
          segmentProgress: 0,
          trafficDelayMinutes: 0,
          currentLat: originStop?.lat ?? b.currentLat,
          currentLng: originStop?.lng ?? b.currentLng,
          isBackupGps: false,
          gpsSource: undefined,
          gpsAccuracyMeters: null,
        };
      }),
    );
    setStudents((prev) =>
      prev.map((s) =>
        s.routeId === targetRoute && (s.boardingStatus === 'ON_BOARD' || s.boardingStatus === 'NOT_COMING')
          ? { ...s, boardingStatus: 'WAITING', checkInMethod: 'NONE', notComingNote: undefined }
          : s,
      ),
    );
    setArrivalStage('IDLE');
    setTwoMinCountdownSec(0);
  }, [activeRouteId, getDirectedStops]);

  const value: CommuteSimulationContextValue = useMemo(
    () => ({
      activeView,
      setActiveView,
      isDark,
      toggleDark,
      isApiKeyModalOpen,
      setIsApiKeyModalOpen,
      latestToast,
      dismissToast,
      apiConfig,
      apiStatus,
      verifyAndHotSwapKeys,
      resetApiConfigToEnv,
      buses,
      activeRouteId,
      setActiveRouteId,
      activeBus,
      isBusLocationStale,
      students,
      activeStudentId,
      setActiveStudentId,
      syncAuthenticatedStudent,
      activeStudent,
      tripDirection,
      setTripDirection,
      scheduleMode,
      setScheduleMode,
      autoDriveEnabled,
      toggleAutoDrive,
      arrivalStage,
      twoMinCountdownSec,
      activeStudentEtaSec,
      driverVoiceEnabled,
      setDriverVoiceEnabled,
      wakeUpBannerStopName,
      dismissWakeUpBanner,
      getBusOccupiedSeats,
      notifications,
      lostItems,
      fuelRoi,
      stepBusForward,
      triggerTenMinHeadsUp,
      triggerStopArrivalTimer,
      markStudentNotComing,
      undoStudentNotComing,
      simulateGateProximityBoarding,
      simulatePhysicalIdScan,
      toggleDriverGpsDropFailover,
      selectAlternateReturnStop,
      simulateAreaOptOutAndSkip,
      simulateEarlyMetroExit,
      simulateOversleepMissedStop,
      confirmOversleepSafeDropOff,
      reportLostItem,
      acknowledgeLostItem,
      triggerBreakdownAndRescue,
      clearBreakdownStatus,
      swapDriverViaWindshieldQr,
      toggleWakeUpAlarmPreference,
      addRouteStop,
      updateCampusParkingBay,
      resetDemoState,
      nativePlatform,
      isMobileShell,
      mobilePreviewFrame,
      toggleMobilePreviewFrame,
      isSimDrawerOpen,
      setIsSimDrawerOpen,
      livePhoneGpsActive,
      gpsConnectionStatus,
      gpsAccuracyMeters,
      setLivePhoneGps,
      toggleLivePhoneGps,
      crowdBackupOptIn,
      toggleCrowdBackupOptIn,
      canInstallPwa: Boolean(deferredInstallPrompt),
      triggerPwaInstall,
      updateStudentEmail,
      lastAdminEvent,
      resetTripBoarding,
      excelStatus,
      downloadMasterExcel,
      trafficAlerts,
      activeTrafficAlert,
      isInstallModalOpen,
      setIsInstallModalOpen,
      toggleDriverFlyoverBypass,
      updateDriverBattery,
      studentCommuteHistory,
      currentUser,
      setCurrentUser: handleSetCurrentUser,
      logoutUser,
      pushToast,
      routeOptimizationPlan,
      setAbsenceTomorrow,
      setClusterOptimizationOverride,
      toggleRoutePlanLock,
    }),
    [
      activeView,
      setActiveView,
      isDark,
      toggleDark,
      isApiKeyModalOpen,
      setIsApiKeyModalOpen,
      latestToast,
      dismissToast,
      apiConfig,
      apiStatus,
      verifyAndHotSwapKeys,
      resetApiConfigToEnv,
      buses,
      activeRouteId,
      setActiveRouteId,
      activeBus,
      isBusLocationStale,
      students,
      activeStudentId,
      setActiveStudentId,
      syncAuthenticatedStudent,
      activeStudent,
      tripDirection,
      setTripDirection,
      scheduleMode,
      setScheduleMode,
      autoDriveEnabled,
      toggleAutoDrive,
      arrivalStage,
      twoMinCountdownSec,
      activeStudentEtaSec,
      driverVoiceEnabled,
      setDriverVoiceEnabled,
      wakeUpBannerStopName,
      dismissWakeUpBanner,
      getBusOccupiedSeats,
      notifications,
      lostItems,
      fuelRoi,
      stepBusForward,
      triggerTenMinHeadsUp,
      triggerStopArrivalTimer,
      markStudentNotComing,
      undoStudentNotComing,
      simulateGateProximityBoarding,
      simulatePhysicalIdScan,
      toggleDriverGpsDropFailover,
      selectAlternateReturnStop,
      simulateAreaOptOutAndSkip,
      simulateEarlyMetroExit,
      simulateOversleepMissedStop,
      confirmOversleepSafeDropOff,
      reportLostItem,
      acknowledgeLostItem,
      triggerBreakdownAndRescue,
      clearBreakdownStatus,
      swapDriverViaWindshieldQr,
      toggleWakeUpAlarmPreference,
      addRouteStop,
      updateCampusParkingBay,
      resetDemoState,
      nativePlatform,
      isMobileShell,
      mobilePreviewFrame,
      toggleMobilePreviewFrame,
      isSimDrawerOpen,
      setIsSimDrawerOpen,
      livePhoneGpsActive,
      gpsConnectionStatus,
      gpsAccuracyMeters,
      setLivePhoneGps,
      toggleLivePhoneGps,
      crowdBackupOptIn,
      toggleCrowdBackupOptIn,
      deferredInstallPrompt,
      triggerPwaInstall,
      updateStudentEmail,
      lastAdminEvent,
      resetTripBoarding,
      excelStatus,
      downloadMasterExcel,
      trafficAlerts,
      activeTrafficAlert,
      isInstallModalOpen,
      setIsInstallModalOpen,
      toggleDriverFlyoverBypass,
      updateDriverBattery,
      studentCommuteHistory,
      currentUser,
      handleSetCurrentUser,
      logoutUser,
      pushToast,
      routeOptimizationPlan,
      setAbsenceTomorrow,
      setClusterOptimizationOverride,
      toggleRoutePlanLock,
    ],
  );

  const telemetryValue: LiveTelemetryContextValue = useMemo(
    () => ({
      buses,
      activeBus,
      twoMinCountdownSec,
      activeStudentEtaSec,
      isBusLocationStale,
      arrivalStage,
    }),
    [buses, activeBus, twoMinCountdownSec, activeStudentEtaSec, isBusLocationStale, arrivalStage],
  );

  return (
    <LiveTelemetryContext.Provider value={telemetryValue}>
      <CommuteSimulationContext.Provider value={value}>
        {children}
      </CommuteSimulationContext.Provider>
    </LiveTelemetryContext.Provider>
  );
};
