import React, { useState, useEffect, useRef } from 'react';
import {
  LogOut,
  CreditCard,
  Phone,
  PhoneCall,
  Clock,
  CalendarX,
  Star,
  PackageSearch,
  AlertCircle,
  CheckCircle2,
  BellRing,
  Bell,
  KeyRound,
  ShieldAlert,
  Home,
  Map as MapIcon,
  Bus,
  MoreHorizontal,
} from 'lucide-react';
import { useCommuteSimulation } from '../../context/useCommuteSimulation';
import { MetroSchematicMap } from '../map/MetroSchematicMap';
import { excelService } from '../../services/excelService';
import { calculateStopEtaSeconds, getGoogleMapsLiveEta } from '../../services/mapsService';
import { haversineMeters, projectGpsOntoStops } from '../../services/corridorProjection';
import { nativeDeviceService } from '../../services/nativeDeviceService';
import { TechnicalFeedbackCard } from '../common/TechnicalFeedbackCard';
import { HoldToConfirmButton } from '../common/HoldToConfirmButton';
import { PhoneOnboardingModal } from '../notifications/PhoneOnboardingModal';
import { LiveTransitTracker } from '../notifications/LiveTransitTracker';
import { MobileAlertCard } from '../notifications/MobileAlertCard';
import { SmsMessageDrawer } from '../notifications/SmsMessageDrawer';

function hasLiveBusGpsSource(bus: { gpsSource?: string; isBackupGps?: boolean; speedKmh?: number }, includeSpeed = true): boolean {
  return (
    bus.gpsSource === 'DRIVER_GPS' ||
    bus.gpsSource === 'PHONE_GPS' ||
    bus.gpsSource === 'CROWD_BACKUP' ||
    Boolean(bus.isBackupGps) ||
    (includeSpeed && (bus.speedKmh ?? 0) > 0)
  );
}

function formatHms(totalSec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSec) ? totalSec : 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function formatEtaWindow(totalSec: number): string {
  if (totalSec <= 45) return 'Arriving Now';
  if (totalSec <= 180) return '1–3 min';
  const mins = Math.round(totalSec / 60);
  return `${Math.max(1, mins - 1)}–${mins + 2} min`;
}

function formatArrivalClockWindow(totalSec: number): string {
  const nowMs = Date.now();
  const start = new Date(nowMs + Math.max(0, totalSec - 60) * 1000);
  const end = new Date(nowMs + (totalSec + 120) * 1000);
  const fmt = (d: Date) =>
    d
      .toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      })
      .replace(/\b(am|pm)\b/i, (m) => m.toUpperCase());
  return `${fmt(start)} – ${fmt(end)}`;
}

function isMorningIstShift(): boolean {
  const istHour = new Date(Date.now() + 5.5 * 3600 * 1000).getUTCHours();
  return istHour < 12;
}

function formatProjectedIstClock(etaSec: number): string {
  const arrival = new Date(Date.now() + Math.max(0, etaSec) * 1000);
  return arrival
    .toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    })
    .replace(/\b(am|pm)\b/i, (m) => m.toUpperCase());
}

const ENABLE_PARENT_PORTAL = import.meta.env.VITE_ENABLE_PARENT_PORTAL === 'true';
const ENABLE_AREA_SKIPPING = import.meta.env.VITE_ENABLE_AREA_SKIPPING === 'true';

export const StudentPortal: React.FC = () => {
  const {
    activeStudent,
    activeBus,
    currentUser,
    setCurrentUser,
    logoutUser,
    twoMinCountdownSec,
    arrivalStage,
    markStudentNotComing,
    pushToast,
    routeOptimizationPlan,
    setAbsenceTomorrow,
    getBusOccupiedSeats,
    crowdBackupOptIn,
    toggleCrowdBackupOptIn,
    updateStudentEmail,
    resetTripBoarding,
    tripDirection,
    wakeUpBannerStopName,
    dismissWakeUpBanner,
    toggleWakeUpAlarmPreference,
    selectAlternateReturnStop,
    setIsInstallModalOpen,
    canInstallPwa,
    triggerPwaInstall,
  } = useCommuteSimulation();

  const [emailDraft, setEmailDraft] = useState<string>(
    () => (activeStudent?.email !== undefined ? activeStudent.email : currentUser?.email || ''),
  );
  const [isSavingEmail, setIsSavingEmail] = useState(false);

  useEffect(() => {
    const resolved = activeStudent?.email !== undefined ? activeStudent.email : currentUser?.email || '';
    setEmailDraft(resolved);
  }, [activeStudent?.email, currentUser?.email]);

  const [showApplyModal, setShowApplyModal] = useState(false);
  const [applyServiceType, setApplyServiceType] = useState('ROUTE_CHANGE');
  const [applyReason, setApplyReason] = useState('Requesting route or drop stop update.');

  // Parent app link code
  const [parentLinkCode, setParentLinkCode] = useState<string | null>(null);
  const [isGeneratingParentCode, setIsGeneratingParentCode] = useState<boolean>(false);

  // Real-time ticking Hour:Minute:Second countdown calculated by learned traffic / GPS
  const [countdownSec, setCountdownSec] = useState<number>(0);
  const [learnedMedians, setLearnedMedians] = useState<Record<string, { medianSec: number; sampleCount: number }>>({});
  const [etaDetails, setEtaDetails] = useState<{
    distanceKm: number;
    distanceText: string;
    source: string;
    expectedClockTime: string;
  }>({
    distanceKm: 4.8,
    distanceText: '4.8 km',
    source: 'Live GPS + Road ETA',
    expectedClockTime: '08:14:32 AM',
  });

  // v20.2 Portal Tab & Hybrid Self-Check-In State
  const [portalTab, setPortalTab] = useState<'HOME' | 'MAP' | 'HELP' | 'MORE'>('HOME');
  const [showAbsenceBar, setShowAbsenceBar] = useState(false);
  const [isSelfCheckingIn, setIsSelfCheckingIn] = useState(false);
  const [localSelfBoarded, setLocalSelfBoarded] = useState(false);
  const [autoProximityEnabled, setAutoProximityEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('sreenidhi_auto_checkin_v1');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });
  const [liveFixDistanceM, setLiveFixDistanceM] = useState<number | null>(null);
  const [liveFixAccuracyM, setLiveFixAccuracyM] = useState<number | null>(null);
  const autoCheckInCooldownRef = useRef<number>(0);

  // Absence State ("Not Travelling" + 1h Pre-Departure Cutoff), isolated per shift/day
  const [absenceDay, setAbsenceDay] = useState<'TODAY' | 'TODAY_EVENING' | 'TOMORROW'>('TODAY');
  const [absenceByDay, setAbsenceByDay] = useState<
    Record<'TODAY' | 'TODAY_EVENING' | 'TOMORROW', { absent: boolean; locked: boolean; lockReason: string | null }>
  >({
    TODAY: { absent: false, locked: false, lockReason: null },
    TODAY_EVENING: { absent: false, locked: false, lockReason: null },
    TOMORROW: { absent: false, locked: false, lockReason: null },
  });
  const isAbsentTomorrow = absenceByDay[absenceDay].absent;
  const absenceLocked = absenceByDay[absenceDay].locked;
  const absenceLockReason = absenceByDay[absenceDay].lockReason;
  const setIsAbsentTomorrow = (val: boolean) =>
    setAbsenceByDay((prev) => ({ ...prev, [absenceDay]: { ...prev[absenceDay], absent: val } }));
  const setAbsenceLocked = (val: boolean) =>
    setAbsenceByDay((prev) => ({ ...prev, [absenceDay]: { ...prev[absenceDay], locked: val } }));
  const setAbsenceLockReason = (val: string | null) =>
    setAbsenceByDay((prev) => ({ ...prev, [absenceDay]: { ...prev[absenceDay], lockReason: val } }));
  const [isUpdatingAbsence, setIsUpdatingAbsence] = useState(false);
  const [telegramLink, setTelegramLink] = useState<{ code: string; deepLink?: string } | null>(null);
  const [isGeneratingTelegram, setIsGeneratingTelegram] = useState(false);

  // Two-Step SOS Confirmation State
  const [confirmSos, setConfirmSos] = useState(false);
  const [isSendingSos, setIsSendingSos] = useState(false);

  // Lost & Found Form State
  const [lostDescription, setLostDescription] = useState('');
  const [isSubmittingLost, setIsSubmittingLost] = useState(false);

  // Ride Rating & Feedback State
  const [feedbackRating, setFeedbackRating] = useState(5);
  const [feedbackMsg, setFeedbackMsg] = useState('');
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);
  const [isSubmittingFeedback, setIsSubmittingFeedback] = useState(false);
  const [isSubmittingApply, setIsSubmittingApply] = useState(false);

  // Mobile Phone & Notification States (E-Commerce Style Alerts)
  const [studentPhone, setStudentPhone] = useState<string>('');
  const [isPhoneVerified, setIsPhoneVerified] = useState<boolean>(false);
  const [isPhoneModalOpen, setIsPhoneModalOpen] = useState<boolean>(false);
  const [isSmsDrawerOpen, setIsSmsDrawerOpen] = useState<boolean>(false);
  const [busDelayMinutes, setBusDelayMinutes] = useState<number>(0);
  const [isTripActive, setIsTripActive] = useState<boolean>(false);

  // Forced Temporary Password Change Modal State
  const [isPasswordModalOpen, setIsPasswordModalOpen] = useState<boolean>(false);
  const [passwordCleared, setPasswordCleared] = useState<boolean>(false);
  const [currentPw, setCurrentPw] = useState<string>('');
  const [newPw, setNewPw] = useState<string>('');
  const [confirmPw, setConfirmPw] = useState<string>('');
  const [pwError, setPwError] = useState<string | null>(null);
  const [isSubmittingPw, setIsSubmittingPw] = useState<boolean>(false);

  useEffect(() => {
    if (!passwordCleared && (currentUser?.mustChangePassword || (activeStudent as any)?.mustChangePassword)) {
      setIsPasswordModalOpen(true);
    }
  }, [passwordCleared, currentUser?.mustChangePassword, (activeStudent as any)?.mustChangePassword]);

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwError(null);
    if (newPw.length < 8) {
      setPwError('New password must be at least 8 characters.');
      return;
    }
    if (newPw !== confirmPw) {
      setPwError('New passwords do not match.');
      return;
    }
    setIsSubmittingPw(true);
    try {
      const res = await excelService.changePassword(currentPw, newPw);
      if (res.success) {
        setPasswordCleared(true);
        setIsPasswordModalOpen(false);
        if (currentUser) {
          setCurrentUser({
            ...currentUser,
            ...(res.token ? { token: res.token } : {}),
            mustChangePassword: false,
          });
        }
        pushToast('success', 'Password Updated', 'Your temporary password has been permanently updated.');
      } else {
        setPwError(res.message || 'Current password incorrect.');
      }
    } finally {
      setIsSubmittingPw(false);
    }
  };

  const activeBusStatusRef = useRef(activeBus?.status);
  activeBusStatusRef.current = activeBus?.status;

  // Load backend contact & bus states on mount (wait until forced temporary password change clears)
  useEffect(() => {
    if (currentUser?.mustChangePassword || (activeStudent as any)?.mustChangePassword) {
      return;
    }
    let mounted = true;

    const roll = currentUser?.role === 'STUDENT' ? (currentUser.rollNumber || activeStudent?.rollNumber || '') : (activeStudent?.rollNumber || '');
    if (roll) {
      excelService.getContactInfo(roll)
        .then((data) => {
          if (mounted && data && data.studentPhone) {
            setStudentPhone(data.studentPhone);
            setIsPhoneVerified(Boolean(data.studentPhoneVerified));
          } else if (mounted && data && !data.studentPhone) {
            const prompted = sessionStorage.getItem('student_phone_prompted');
            if (!prompted) {
              setIsPhoneModalOpen(true);
              sessionStorage.setItem('student_phone_prompted', '1');
            }
          }
        })
        .catch((err) => console.error('Failed to load contact info', err));
    }

    excelService.getBusState(activeBus?.routeId || 'route-51')
      .then((data) => {
        if (mounted && data.success) {
          setIsTripActive(Boolean(data.running));
          setBusDelayMinutes(data.delayMinutes || 0);
          if (!data.running) {
            setLocalSelfBoarded(false);
            if (activeBus?.status === 'ON_ROUTE' || activeBus?.speedKmh > 0) {
              resetTripBoarding(activeBus?.routeId || 'route-51');
            }
          }
        }
      })
      .catch((err) => console.error('Failed to load bus state', err));

    // 15-second fallback poll in case SSE misses trip end/start
    const statePollId = window.setInterval(() => {
      excelService.getBusState(activeBus?.routeId || 'route-51')
        .then((data) => {
          if (!mounted || !data.success) return;
          const runningNow = Boolean(data.running);
          setIsTripActive(runningNow);
          setBusDelayMinutes(data.delayMinutes || 0);
          if (!runningNow) {
            setLocalSelfBoarded(false);
            if (activeBusStatusRef.current === 'ON_ROUTE') {
              resetTripBoarding(activeBus?.routeId || 'route-51');
            }
          }
        })
        .catch(() => {});
    }, 15_000);

    return () => {
      mounted = false;
      window.clearInterval(statePollId);
    };
  }, [activeStudent?.rollNumber, activeBus?.routeId, currentUser?.mustChangePassword, (activeStudent as any)?.mustChangePassword]);

  useEffect(() => {
    if (activeBus?.status === 'ON_ROUTE' || activeBus?.status === 'BREAKDOWN_RESCUE_ACTIVE') {
      setIsTripActive(true);
    } else if (activeBus?.status) {
      setIsTripActive(false);
      setLocalSelfBoarded(false);
    }
  }, [activeBus?.status]);

  // Fetch learned Hyderabad traffic segment medians (₹0 ML / Median model)
  useEffect(() => {
    let mounted = true;
    if (activeBus?.routeId) {
      excelService.fetchEtaModel(activeBus.routeId).then((res) => {
        if (mounted && res?.segments) {
          setLearnedMedians(res.segments);
        }
      });
    }
    return () => {
      mounted = false;
    };
  }, [activeBus?.routeId]);

  // Calculate dynamic ETA whenever bus GPS, telemetry, or target changes
  useEffect(() => {
    let isMounted = true;
    const calculateEta = async () => {
      const targetStopId =
        (tripDirection === 'EVENING_FROM_CAMPUS' && activeStudent?.alternateReturnStopId)
          ? activeStudent.alternateReturnStopId
          : (activeStudent?.pickupStopId || activeBus.stops[0]?.id);
      const studentStop =
        activeBus.stops.find((s) => s.id === targetStopId) ||
        activeBus.stops[0];
      if (!studentStop) return;

      const tripLive = isTripActive && (activeBus.status === 'ON_ROUTE' || activeBus.status === 'BREAKDOWN_RESCUE_ACTIVE');
      if (!tripLive) {
        setCountdownSec(0);
        setEtaDetails({
          distanceKm: 0,
          distanceText: 'Scheduled',
          source: 'Waiting for Trip Start',
          expectedClockTime: '',
        });
        return;
      }

      const targetStopIndex = activeBus.stops.findIndex((s) => s.id === studentStop.id);
      const safeTargetIndex = targetStopIndex >= 0 ? targetStopIndex : 0;
      const hasLiveCoord =
        Number.isFinite(activeBus.currentLat) &&
        Number.isFinite(activeBus.currentLng) &&
        hasLiveBusGpsSource(activeBus, true);
      const liveProj = hasLiveCoord
        ? projectGpsOntoStops(activeBus.currentLat, activeBus.currentLng, activeBus.stops)
        : null;
      const projAdvanceIdx = liveProj
        ? (liveProj.isGpsProjected && liveProj.segmentProgress > 0.1 ? liveProj.segmentIndex + 1 : liveProj.segmentIndex)
        : activeBus.currentStopIndex;
      const liveStopIdx = liveProj
        ? Math.min(Math.max(activeBus.currentStopIndex, projAdvanceIdx), Math.max(0, activeBus.stops.length - 1))
        : activeBus.currentStopIndex;

      const res = await getGoogleMapsLiveEta(
        { lat: activeBus.currentLat, lng: activeBus.currentLng },
        { lat: studentStop.lat, lng: studentStop.lng },
        activeBus.speedKmh,
        activeBus.trafficDelayMinutes,
      );

      if (!isMounted) return;

      let finalSeconds = 0;
      let finalSource = 'Live GPS + Road ETA';
      const hasLearned = Object.keys(learnedMedians).length > 0;

      if (res.source === 'GOOGLE_MAPS_DIRECTIONS' && safeTargetIndex > liveStopIdx) {
        finalSeconds = res.seconds;
        finalSource = 'Google Maps Directions';
      } else if (hasLearned) {
        finalSeconds = calculateStopEtaSeconds(
          activeBus.currentLat,
          activeBus.currentLng,
          activeBus.stops,
          liveStopIdx,
          safeTargetIndex,
          activeBus.speedKmh,
          activeBus.trafficDelayMinutes,
          learnedMedians,
        );
        finalSource = 'Learned Traffic ETA';
      } else {
        finalSeconds = calculateStopEtaSeconds(
          activeBus.currentLat,
          activeBus.currentLng,
          activeBus.stops,
          liveStopIdx,
          safeTargetIndex,
          activeBus.speedKmh,
          activeBus.trafficDelayMinutes,
        );
        finalSource = 'Live GPS + Road ETA';
      }

      if (Number.isFinite(finalSeconds) && finalSeconds >= 0) {
        setCountdownSec(finalSeconds);
        const arrivalDate = new Date(Date.now() + finalSeconds * 1000);
        const timeStr = arrivalDate.toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        setEtaDetails({
          distanceKm: finalSeconds === 0 ? 0 : res.distanceKm,
          distanceText: finalSeconds === 0 ? 'At / Past Stop' : res.distanceText,
          source: finalSource,
          expectedClockTime: timeStr,
        });
      }
    };

    void calculateEta();
    return () => {
      isMounted = false;
    };
  }, [
    activeBus.currentLat,
    activeBus.currentLng,
    activeBus.speedKmh,
    activeBus.trafficDelayMinutes,
    activeBus.currentStopIndex,
    activeBus.status,
    activeBus.gpsSource,
    activeBus.isBackupGps,
    activeBus.stops,
    activeStudent?.pickupStopId,
    activeStudent?.alternateReturnStopId,
    tripDirection,
    learnedMedians,
    isTripActive,
  ]);

  // Active 1-second countdown ticker
  useEffect(() => {
    const timer = setInterval(() => {
      setCountdownSec((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const studentName = currentUser?.role === 'STUDENT' ? currentUser.name : (activeStudent?.name || 'Rider');
  const studentRoll = currentUser?.role === 'STUDENT' ? (currentUser.rollNumber || activeStudent?.rollNumber || '') : (activeStudent?.rollNumber || '');
  const isFaculty = activeStudent?.riderType === 'FACULTY' || /^(FAC-|4000|6000)/i.test(studentRoll);
  const routeNumber = activeBus?.routeNumber || 'Route 51';
  const effectiveStudentStopId =
    (tripDirection === 'EVENING_FROM_CAMPUS' && activeStudent?.alternateReturnStopId)
      ? activeStudent.alternateReturnStopId
      : (activeStudent?.pickupStopId || activeBus.stops[0]?.id);
  const assignedStopName =
    activeBus.stops.find((s) => s.id === effectiveStudentStopId)?.name ||
    activeBus.stops[0]?.name ||
    'Campus Terminal';

  // Active countdown display (retained for secondary 2-min doorstep alert if needed)
  const displayCountdownWindow =
    arrivalStage === 'ARRIVED_2_MIN_TIMER' && twoMinCountdownSec > 0
      ? 'Arriving Now'
      : formatEtaWindow(countdownSec);
  void displayCountdownWindow;

  const handleApplySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingApply) return;
    setIsSubmittingApply(true);
    try {
      const res = await excelService.submitApplication({
        requestType: applyServiceType,
        title: isFaculty ? 'Faculty Transit Request' : 'Student Transit Request',
        description: applyReason,
      });
      if (res && res.success) {
        pushToast('success', 'Request Sent', 'Request sent! The Transport Office will review it soon.');
        setShowApplyModal(false);
      } else {
        pushToast('danger', 'Submission Failed', 'Could not submit application.');
      }
    } catch (err: any) {
      pushToast('danger', 'Submission Failed', err?.message || 'Could not submit application.');
    } finally {
      setIsSubmittingApply(false);
    }
  };

  const handleGenerateParentCode = async () => {
    setIsGeneratingParentCode(true);
    try {
      const code = await excelService.createParentAccessCode();
      if (code) {
        setParentLinkCode(code);
        pushToast('success', 'Parent Access Code Generated', `New code ${code} ready. Previous parent codes and sessions were revoked.`);
      } else {
        pushToast('danger', 'Generation Failed', 'Could not generate parent access code.');
      }
    } finally {
      setIsGeneratingParentCode(false);
    }
  };

  const handleRevokeParentAccess = async () => {
    setIsGeneratingParentCode(true);
    try {
      const ok = await excelService.revokeParentAccessCodes();
      if (ok) {
        setParentLinkCode(null);
        pushToast('info', 'Parent Access Revoked', 'All active parent tracking codes and sessions have been signed out.');
      } else {
        pushToast('danger', 'Revoke Failed', 'Could not revoke parent access right now.');
      }
    } finally {
      setIsGeneratingParentCode(false);
    }
  };

  const getAbsenceLockMessage = (reason: string | null) => {
    if (reason === 'ADMIN_LOCKED') {
      return 'Locked by Transport Admin — an Admin can unlock this under Fleet';
    }
    if (reason === 'TRIP_RUNNING') {
      return 'Bus has already started — choose Tomorrow to mark Not Coming';
    }
    return 'Closed 1 hour before departure — choose Tomorrow or contact Transport Office';
  };

  const isOnBoardCleared =
    localSelfBoarded ||
    activeStudent?.boardingStatus === 'ON_BOARD' ||
    arrivalStage === 'CLEARED_ON_BOARD' ||
    arrivalStage === 'CLEARED_BOARDED';

  const autoCheckBusRef = useRef({
    lat: activeBus.currentLat,
    lng: activeBus.currentLng,
    gpsSource: activeBus.gpsSource,
    isBackupGps: activeBus.isBackupGps,
    isSelfCheckingIn,
  });

  useEffect(() => {
    autoCheckBusRef.current = {
      lat: activeBus.currentLat,
      lng: activeBus.currentLng,
      gpsSource: activeBus.gpsSource,
      isBackupGps: activeBus.isBackupGps,
      isSelfCheckingIn,
    };
  }, [
    activeBus.currentLat,
    activeBus.currentLng,
    activeBus.gpsSource,
    activeBus.isBackupGps,
    isSelfCheckingIn,
  ]);

  const currentShiftDay: 'TODAY' | 'TODAY_EVENING' = isMorningIstShift() ? 'TODAY' : 'TODAY_EVENING';
  const isAbsentCurrentShift =
    absenceByDay[currentShiftDay].absent || activeStudent?.boardingStatus === 'NOT_COMING';

  useEffect(() => {
    const tripLive = isTripActive && (activeBus.status === 'ON_ROUTE' || activeBus.status === 'BREAKDOWN_RESCUE_ACTIVE');
    if (!tripLive || !autoProximityEnabled || isOnBoardCleared || isAbsentCurrentShift) {
      setLiveFixDistanceM(null);
      setLiveFixAccuracyM(null);
      return;
    }
    if (typeof navigator === 'undefined' || !navigator.geolocation) return;

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const accuracyM = Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : 999;
        setLiveFixAccuracyM(accuracyM);

        const snap = autoCheckBusRef.current;
        if (!Number.isFinite(snap.lat) || !Number.isFinite(snap.lng)) return;
        const distM = haversineMeters(lat, lng, snap.lat, snap.lng);
        setLiveFixDistanceM(Math.round(distM));

        const busHasLiveGps =
          snap.gpsSource === 'DRIVER_GPS' ||
          snap.gpsSource === 'PHONE_GPS' ||
          snap.gpsSource === 'CROWD_BACKUP' ||
          snap.isBackupGps;
        if (!busHasLiveGps || accuracyM > 100 || distM > 150 + Math.min(accuracyM, 40)) return;
        const now = Date.now();
        if (now - autoCheckInCooldownRef.current < 15_000 || snap.isSelfCheckingIn) return;
        autoCheckInCooldownRef.current = now;

        void excelService.selfCheckInBoarding({ lat, lng, accuracyM }).then((res) => {
          if (res.success) {
            setLocalSelfBoarded(true);
            void nativeDeviceService.triggerHaptic('medium');
            pushToast(
              'success',
              'Auto Checked In ✓',
              `Automatically marked On Board within 150 m of the bus (${Math.round(distM)} m).`
            );
          }
        });
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
    );

    return () => {
      navigator.geolocation.clearWatch(watchId);
    };
  }, [
    isTripActive,
    autoProximityEnabled,
    isOnBoardCleared,
    isAbsentCurrentShift,
    activeBus.status,
    pushToast,
  ]);

  const handleSelfCheckIn = async () => {
    if (isSelfCheckingIn || isOnBoardCleared) return;
    setIsSelfCheckingIn(true);
    try {
      const fix = await nativeDeviceService.getCurrentFix();
      const res = await excelService.selfCheckInBoarding(fix);
      if (res.success) {
        setLocalSelfBoarded(true);
        void nativeDeviceService.triggerHaptic('medium');
        pushToast(
          'success',
          res.alreadyBoarded ? 'Already Checked In' : 'On Board ✓',
          'Driver headcount and transit milestones updated.'
        );
      } else {
        pushToast('warning', 'Check-In Unavailable', res.message || 'Ask your driver to mark you on board.');
      }
    } catch (err: any) {
      pushToast('warning', 'GPS Required for Check-In', err?.message || 'Enable phone GPS or ask your driver to mark you on board.');
    } finally {
      setIsSelfCheckingIn(false);
    }
  };

  useEffect(() => {
    let active = true;
    const requestedDay = absenceDay;
    void excelService.getAbsenceTomorrow(studentRoll, requestedDay).then((res) => {
      if (active) {
        setAbsenceByDay((prev) => ({
          ...prev,
          [requestedDay]: {
            absent: Boolean(res.absentTomorrow),
            locked: Boolean(res.locked),
            lockReason: res.lockReason ?? null,
          },
        }));
      }
    });
    return () => {
      active = false;
    };
  }, [studentRoll, absenceDay]);

  const handleToggleAbsence = async () => {
    setIsUpdatingAbsence(true);
    const nextState = !isAbsentTomorrow;
    const res = await setAbsenceTomorrow(studentRoll, nextState, absenceDay);
    setIsUpdatingAbsence(false);
    if (res.locked) {
      setAbsenceLocked(true);
      setAbsenceLockReason(res.lockReason ?? null);
    } else if (res.success) {
      setAbsenceLocked(false);
      setAbsenceLockReason(res.lockReason ?? null);
    }
    if (res.success) {
      setIsAbsentTomorrow(nextState);
    }
  };

  const handleConfirmSos = async () => {
    setIsSendingSos(true);
    let coordNote = '';
    try {
      const fix = await nativeDeviceService.getCurrentFix();
      coordNote = ` @ ${fix.lat.toFixed(5)},${fix.lng.toFixed(5)} (±${fix.accuracyM}m)`;
    } catch {
      if (Number.isFinite(activeBus?.currentLat) && Number.isFinite(activeBus?.currentLng)) {
        coordNote = ` @ bus ${activeBus.currentLat.toFixed(5)},${activeBus.currentLng.toFixed(5)}`;
      }
    }
    const ok = await excelService.reportIncident(
      'SOS',
      `${isFaculty ? 'Faculty' : 'Student'} SOS triggered by ${studentName} (${studentRoll}) near ${assignedStopName}${coordNote}`,
      activeBus.routeId
    );
    setIsSendingSos(false);
    setConfirmSos(false);
    if (ok) {
      pushToast('danger', 'SOS Dispatched', 'Emergency notification dispatched to Transport Office and linked Parent.');
    } else {
      pushToast('danger', 'SOS Delivery Failed', 'Server unreachable or offline. Please call Campus Transport Desk (+91 77999 56801) immediately.');
    }
  };

  const handleSubmitLost = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lostDescription.trim() || isSubmittingLost) return;
    setIsSubmittingLost(true);
    const ok = await excelService.reportLostItem(lostDescription.trim(), `${studentName} (${studentRoll})`);
    setIsSubmittingLost(false);
    if (ok) {
      setLostDescription('');
      pushToast('success', 'Reported to Transport Office', 'Staff will check the vehicle and notify you.');
    } else {
      pushToast('danger', 'Submission Failed', 'Could not send report. Check your internet connection.');
    }
  };

  const handleSubmitFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingFeedback) return;
    setIsSubmittingFeedback(true);
    const ok = await excelService.submitFeedback(feedbackRating, feedbackMsg, activeBus.routeId);
    setIsSubmittingFeedback(false);
    if (ok) {
      setFeedbackSubmitted(true);
      pushToast('success', 'Feedback Received', 'Thank you for rating your daily campus ride!');
    } else {
      pushToast('danger', 'Submission Failed', 'Could not save rating. Please try again when online.');
    }
  };

  const firstName = (studentName || 'Commuter').trim().split(/\s+/)[0] || 'Commuter';
  const routeNum = routeNumber.replace(/^Route\s*/i, '').trim() || routeNumber;
  const studentTargetIdx = activeBus.stops.findIndex((s) => s.id === effectiveStudentStopId);
  const busHasPassedStudentStop = Boolean(
    isTripActive &&
      studentTargetIdx >= 0 &&
      activeBus.currentStopIndex > studentTargetIdx &&
      !isOnBoardCleared
  );
  const heroEtaLabel = !isTripActive
    ? 'Not Started'
    : arrivalStage === 'ARRIVED_2_MIN_TIMER' && twoMinCountdownSec > 0
      ? 'Arriving Now'
      : busHasPassedStudentStop
        ? 'Passed Stop'
        : formatEtaWindow(countdownSec);
  const clockWindowLabel = !isTripActive
    ? 'Waiting for Trip Start'
    : busHasPassedStudentStop
      ? 'Stop already passed'
      : formatArrivalClockWindow(countdownSec);
  const recentUpdateText = (() => {
    if (arrivalStage === 'ARRIVED_2_MIN_TIMER' && twoMinCountdownSec > 0) {
      return `Bus arrived at ${assignedStopName} — 2-minute boarding timer active.`;
    }
    if (activeBus.status === 'BREAKDOWN_RESCUE_ACTIVE') {
      return 'Breakdown rescue dispatch active — standby shuttle en route.';
    }
    if (busDelayMinutes > 0) {
      return `+${busDelayMinutes} min traffic advisory reported on ${routeNumber} corridor.`;
    }
    if (ENABLE_AREA_SKIPPING && routeOptimizationPlan?.skippedClusterIds?.length) {
      return `${routeOptimizationPlan.skippedClusterIds.length} empty area cluster(s) bypassed for highway express timing.`;
    }
    if (!isTripActive) {
      return `Scheduled trip start — next pickup at ${assignedStopName}.`;
    }
    return `Bus #${routeNum} live via ${etaDetails.source} (${etaDetails.distanceText} away).`;
  })();

  const studentStopObj = activeBus?.stops.find((s) => s.id === activeStudent?.pickupStopId);
  const studentClusterId = activeStudent?.areaClusterId || studentStopObj?.areaClusterId || '';
  const isClusterBypassed = Boolean(
    ENABLE_AREA_SKIPPING &&
      routeOptimizationPlan?.skippedClusterIds?.includes(studentClusterId)
  );
  const isDownstreamBypass = Boolean(
    ENABLE_AREA_SKIPPING &&
      tripDirection === 'MORNING_TO_CAMPUS' &&
      studentStopObj &&
      routeOptimizationPlan?.skippedClusterIds?.length &&
      !isClusterBypassed &&
      activeBus?.stops.some(
        (s) =>
          s.sequence < studentStopObj.sequence &&
          routeOptimizationPlan.skippedClusterIds.includes(s.areaClusterId)
      )
  );

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 pb-28 antialiased">
      {/* Two-Row Greeting Header (Always Visible at Top, Zero Truncation) */}
      <div className="prismatic-card rounded-3xl p-3.5 sm:p-4">
        {/* Row 1: Logo + Unclipped Greeting + Bell / Logout */}
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="rounded-full bg-[#E53C2E]/90 p-0.5 shrink-0">
              <img
                src="/sreenidhi_express_logo.jpg"
                alt="Sreenidhi Express Logo"
                className="h-10 w-10 rounded-full object-cover"
              />
            </div>
            <h1 className="text-sm sm:text-base font-extrabold leading-snug tracking-tight text-slate-900 dark:text-white">
              Welcome Back, {firstName}
            </h1>
          </div>

          {/* Circular Notification Bell & Logout Buttons */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setIsSmsDrawerOpen(true)}
              className="tactile-btn relative flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/80 bg-[#F1F5F9] text-slate-700 transition hover:border-slate-300 hover:bg-slate-200/70 hover:text-slate-950 dark:border-white/10 dark:bg-[#1A2130] dark:text-slate-300 dark:hover:text-white cursor-pointer"
              title="Live Transit SMS & App Messages"
            >
              <Bell className="h-4 w-4" />
              <span className="absolute -top-0.5 -right-0.5 flex h-2.5 w-2.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#E53C2E] opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[#E53C2E]"></span>
              </span>
            </button>
            <button
              type="button"
              onClick={logoutUser}
              className="tactile-btn flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/80 bg-[#F1F5F9] text-slate-700 transition hover:bg-rose-50 hover:text-rose-600 dark:border-white/10 dark:bg-[#1A2130] dark:text-slate-300 dark:hover:bg-rose-950/40 dark:hover:text-rose-400 cursor-pointer"
              title="Sign Out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Row 2: Full Roll Number / Employee ID + Route Pill */}
        <div className="mt-2.5 pt-2.5 border-t border-slate-100 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[11px] font-bold text-slate-600 dark:text-slate-300 break-all">
            {isFaculty ? 'Employee ID' : 'Roll No'}: {studentRoll}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200/90 bg-slate-100 px-2.5 py-0.5 text-[10px] font-extrabold text-slate-800 dark:border-white/10 dark:bg-[#1A2130] dark:text-slate-200 shrink-0">
            <span className="h-1.5 w-1.5 rounded-full bg-[#E53C2E] animate-pulse" />
            Route {routeNum} • SUH Campus
          </span>
        </div>
      </div>

      {/* 1 km Wake-Up Alarm Banner */}
      {wakeUpBannerStopName && (
        <div className="rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 dark:border-white/10 dark:bg-[#131822]">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <BellRing className="h-4 w-4 text-[#E53C2E] shrink-0 animate-bounce" />
              <div>
                <p className="text-[11px] font-extrabold uppercase tracking-wide text-[#E53C2E]">
                  Wake-Up Alarm (1 km Ahead)
                </p>
                <p className="text-xs font-semibold text-slate-900 dark:text-white">
                  Approaching your stop: {wakeUpBannerStopName}. Please get ready to alight.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={dismissWakeUpBanner}
              className="tactile-btn rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-bold text-white dark:bg-white dark:text-slate-950 cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* 2-Minute Stop Arrival Countdown & Not Coming Opt-Out Action */}
      {arrivalStage === 'ARRIVED_2_MIN_TIMER' && twoMinCountdownSec > 0 && (
        <div className="rounded-2xl border border-amber-300/80 bg-amber-50/70 px-3.5 py-2.5 dark:border-amber-700/50 dark:bg-amber-950/30">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Clock className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <div>
                <p className="text-[11px] font-extrabold uppercase tracking-wide text-amber-800 dark:text-amber-200">
                  Bus at {assignedStopName} (2-Min Timer)
                </p>
                <p className="font-mono-timer text-sm font-extrabold text-amber-900 dark:text-white">
                  {formatHms(twoMinCountdownSec)} remaining
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={async () => {
                await markStudentNotComing(activeStudent?.id || 'stu-01', 'Skipped by student at stop approaching');
                pushToast('info', 'Stop Skipped', 'Driver notified that you are not boarding this trip.');
              }}
              className="tactile-btn rounded-xl bg-[#E53C2E] px-3 py-1.5 text-xs font-extrabold text-white hover:bg-[#C82D21] cursor-pointer shrink-0"
            >
              Not Coming
            </button>
          </div>
        </div>
      )}

      {/* Proactive Proximity Heads-Up Departure Banner */}
      {isTripActive && countdownSec > 0 && countdownSec <= 120 && (
        <div className="flex items-center gap-2.5 rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-semibold text-slate-900 dark:border-white/10 dark:bg-[#131822] dark:text-slate-100">
          <BellRing className="h-4 w-4 shrink-0 text-[#E53C2E]" />
          <span>Bus arriving at {assignedStopName} now! Head to the boarding point.</span>
        </div>
      )}
      {isTripActive && countdownSec > 120 && countdownSec <= 600 && (
        <div className="flex items-center gap-2.5 rounded-2xl border border-amber-300/70 bg-amber-50/60 px-3.5 py-2.5 text-xs font-semibold text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/25 dark:text-amber-200">
          <Clock className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>About {Math.round(countdownSec / 60)} min away: Please reach your bus stop!</span>
        </div>
      )}

      {portalTab === 'HOME' && (
        <div className="animate-panel-in space-y-4">
          {/* Primary Obsidian Hero Card */}
          <div className="electric-hero rounded-3xl p-5 text-white">
            {/* Top row */}
            <div className="relative flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-white/10">
                  <Bus className="h-4 w-4 text-white" />
                </span>
                <span className="text-sm font-extrabold tracking-tight">Bus #{routeNum}</span>
                <span className="rounded-full bg-white/10 px-2.5 py-0.5 font-mono text-[10px] font-bold text-slate-200 ring-1 ring-white/15">
                  👥 {getBusOccupiedSeats(activeBus.routeId)}/{activeBus.capacity} Onboard
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {activeBus.isBackupGps && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-[10px] font-bold text-slate-200 ring-1 ring-white/20">
                    Live updates from riders on the bus
                  </span>
                )}
                {!isTripActive ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-[11px] font-bold text-slate-300 ring-1 ring-white/15">
                    Scheduled
                  </span>
                ) : busDelayMinutes > 0 ? (
                  <span className="inline-flex items-center rounded-full bg-amber-500/20 px-3 py-1 text-[11px] font-bold text-amber-200 ring-1 ring-amber-400/40">
                    +{busDelayMinutes}m Delay
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-[11px] font-bold text-white ring-1 ring-white/20">
                    <span className="h-1.5 w-1.5 rounded-full bg-[#E53C2E] animate-pulse" />
                    On Time
                  </span>
                )}
              </div>
            </div>

            {/* Split Metric Row */}
            <div className="relative mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-2xl border border-white/10 bg-white/[0.04] p-4">
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-400">Estimated Arrival</p>
                <p className="font-mono-timer mt-1 text-4xl sm:text-5xl font-extrabold tracking-[-0.04em] leading-none text-white">
                  {heroEtaLabel}
                </p>
                <p className="mt-1.5 text-[10px] font-medium text-slate-400 truncate">
                  ±2 min buffer • {clockWindowLabel}
                </p>
              </div>
              <div className="min-w-0 sm:border-l sm:border-white/10 sm:pl-4 pt-3 sm:pt-0 border-t sm:border-t-0 border-white/10">
                <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-400">Your Stop</p>
                <p className="mt-1 text-base sm:text-lg font-extrabold leading-snug text-white line-clamp-2">
                  {assignedStopName}
                </p>
                <p className="mt-1 text-[10px] font-medium text-slate-400 truncate">
                  {etaDetails.distanceText} • {etaDetails.source}
                </p>
              </div>
            </div>

            {/* Bottom 2-Button Action Row */}
            <div className="relative mt-4 flex items-center gap-2.5">
              {isOnBoardCleared ? (
                <span className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-500/20 px-4 py-2.5 text-xs font-extrabold text-emerald-200 ring-1 ring-emerald-400/40">
                  On Board ✓
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSelfCheckIn()}
                  disabled={isSelfCheckingIn || !isTripActive}
                  className="electric-cta tactile-btn relative flex-1 overflow-hidden rounded-xl px-4 py-2.5 text-xs font-extrabold text-white disabled:opacity-55 cursor-pointer"
                >
                  {isSelfCheckingIn ? 'Checking In...' : isTripActive ? "I'm On Board" : 'Wait for Bus to Start'}
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  if (!showAbsenceBar && !isAbsentTomorrow) {
                    setShowAbsenceBar(true);
                    return;
                  }
                  setShowAbsenceBar(true);
                  if (absenceLocked) {
                    pushToast(
                      'warning',
                      'Cutoff Passed',
                      getAbsenceLockMessage(absenceLockReason)
                    );
                  } else {
                    void handleToggleAbsence();
                  }
                }}
                disabled={isUpdatingAbsence}
                className={`tactile-btn rounded-xl px-3.5 py-2.5 text-xs font-bold transition disabled:opacity-60 cursor-pointer ${
                  isAbsentTomorrow
                    ? 'bg-amber-500/25 text-amber-100 ring-1 ring-amber-400/50 hover:bg-amber-500/35'
                    : 'bg-white/10 text-white ring-1 ring-white/15 hover:bg-white/18'
                }`}
              >
                {isAbsentTomorrow
                  ? `Not Coming (${absenceDay === 'TODAY' ? 'Today' : absenceDay === 'TODAY_EVENING' ? 'Evening' : 'Tomorrow'}) ✓`
                  : showAbsenceBar
                  ? `Confirm Skip (${absenceDay === 'TODAY' ? 'Today' : absenceDay === 'TODAY_EVENING' ? 'Evening' : 'Tomorrow'})`
                  : 'Not Coming'}
              </button>
            </div>
            <div className="relative mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400 leading-snug">
              <div>
                • <b className="text-slate-200">I&apos;m On Board:</b> Tap once you get on the bus (works within 150 m of live bus).<br />
                • <b className="text-slate-200">Not Coming:</b> Let the driver know you won&apos;t take the bus so they don&apos;t wait.
              </div>
              {!isOnBoardCleared && (
                <button
                  type="button"
                  onClick={() => {
                    const next = !autoProximityEnabled;
                    setAutoProximityEnabled(next);
                    try {
                      localStorage.setItem('sreenidhi_auto_checkin_v1', String(next));
                    } catch {
                      // ignore
                    }
                  }}
                  className={`rounded-full px-2.5 py-1 text-[10px] font-bold ring-1 transition cursor-pointer ${
                    autoProximityEnabled
                      ? 'bg-emerald-500/20 text-emerald-200 ring-emerald-400/40'
                      : 'bg-white/10 text-slate-300 ring-white/15'
                  }`}
                >
                  Auto Check-In (150m): {autoProximityEnabled ? 'ON' : 'OFF'}
                  {autoProximityEnabled && liveFixDistanceM !== null
                    ? ` • ${liveFixDistanceM}m${liveFixAccuracyM !== null ? ` (±${liveFixAccuracyM}m)` : ''}`
                    : ''}
                </button>
              )}
            </div>
          </div>

          {/* Inline Absence Day Selector & 1h Cutoff Caption */}
          {(showAbsenceBar || isAbsentTomorrow) ? (
            <div className="prismatic-card animate-panel-in rounded-3xl p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div
                    className={`rounded-xl p-2 ${
                      isAbsentTomorrow
                        ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                        : 'bg-slate-100 text-slate-900 dark:bg-[#1A2130] dark:text-slate-100'
                    }`}
                  >
                    <CalendarX className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-extrabold text-slate-900 dark:text-white">
                        Not Coming (
                        {absenceDay === 'TODAY'
                          ? 'Today Morning'
                          : absenceDay === 'TODAY_EVENING'
                          ? 'Evening Return'
                          : 'Tomorrow'}
                        )
                      </span>
                      <div className="prismatic-subcard inline-flex rounded-xl p-0.5 text-[10px] font-bold">
                        <button
                          type="button"
                          onClick={() => setAbsenceDay('TODAY')}
                          className={`rounded-lg px-2 py-0.5 cursor-pointer transition ${
                            absenceDay === 'TODAY'
                              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          Today
                        </button>
                        <button
                          type="button"
                          onClick={() => setAbsenceDay('TODAY_EVENING')}
                          className={`rounded-lg px-2 py-0.5 cursor-pointer transition ${
                            absenceDay === 'TODAY_EVENING'
                              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          Evening
                        </button>
                        <button
                          type="button"
                          onClick={() => setAbsenceDay('TOMORROW')}
                          className={`rounded-lg px-2 py-0.5 cursor-pointer transition ${
                            absenceDay === 'TOMORROW'
                              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          Tomorrow
                        </button>
                      </div>
                    </div>
                    <p className="mt-0.5 text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                      {absenceLocked
                        ? getAbsenceLockMessage(absenceLockReason)
                        : 'Cutoff: 1 hour before bus departure'}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleToggleAbsence}
                    disabled={isUpdatingAbsence || absenceLocked}
                    className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none disabled:opacity-50 ${
                      isAbsentTomorrow ? 'bg-[#E53C2E]' : 'bg-slate-300 dark:bg-slate-700'
                    }`}
                    role="switch"
                    aria-checked={isAbsentTomorrow}
                  >
                    <span
                      className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition duration-200 ease-in-out ${
                        isAbsentTomorrow ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAbsenceBar(false)}
                    className="rounded-lg px-2 py-1 text-[10px] font-bold text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                  >
                    Hide
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between px-1.5 text-[11px] text-slate-500 dark:text-slate-400">
              <span>Cutoff: 1 hour before bus departure</span>
              <button
                type="button"
                onClick={() => setShowAbsenceBar(true)}
                className="font-bold text-slate-900 underline underline-offset-2 hover:opacity-75 dark:text-slate-200 cursor-pointer"
              >
                Today / Tomorrow options
              </button>
            </div>
          )}

          {/* Area Cluster Bypass Notice */}
          {isClusterBypassed && (
            <div className="rounded-2xl border border-amber-300 bg-amber-50/90 p-3 text-[11px] text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
              <span className="font-bold">⚠️ Area Cluster Bypassed:</span> 100% of riders in your area marked absent. Bus uses the highway express route.
            </div>
          )}
          {isDownstreamBypass && (
            <div className="rounded-2xl border border-emerald-300 bg-emerald-50/90 p-3 text-[11px] text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-200">
              <span className="font-bold">⚡ Earlier Arrival Notice:</span> Upstream area cluster skipped. Bus may arrive 5–10 minutes earlier.
            </div>
          )}

          {/* Rounded Live Route Schematic Preview Card */}
          <div className="prismatic-card overflow-hidden rounded-3xl">
            <div className="p-2.5 sm:p-3 bg-[#F1F5F9] dark:bg-[#0B0E14]">
              <MetroSchematicMap
                activeBus={activeBus}
                highlightStopId={studentStopObj?.id || activeStudent?.pickupStopId || activeBus.stops[0]?.id}
                compact
              />
            </div>
            <button
              type="button"
              onClick={() => setPortalTab('MAP')}
              className="flex w-full items-center justify-center gap-1.5 border-t border-slate-200/80 bg-white py-2.5 text-xs font-extrabold text-slate-900 transition hover:bg-slate-50 dark:border-white/8 dark:bg-[#131822] dark:text-white dark:hover:bg-[#1A2130] cursor-pointer"
            >
              <span>View Full Route Map →</span>
            </button>
          </div>

          {/* Compact Recent Updates + Driver Strip */}
          <div className="prismatic-card flex items-center justify-between gap-3 rounded-2xl px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Recent Updates
              </p>
              <p className="mt-0.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                {recentUpdateText}
              </p>
              <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Driver: <b className="text-slate-800 dark:text-slate-200">{activeBus.driverName || 'Assigned Driver'}</b> ({activeBus.driverPhone || '+91 77999 56801'})
              </p>
            </div>
            <a
              href={`tel:${activeBus.driverPhone ? activeBus.driverPhone.replace(/\s+/g, '') : '+917799956801'}`}
              title={`Call ${activeBus.driverName || 'Driver'}`}
              className="electric-cta flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-white"
            >
              <Phone className="h-4 w-4" />
            </a>
          </div>
        </div>
      )}

      {portalTab === 'MAP' && (
        <div className="animate-panel-in space-y-4">
          <div className="prismatic-card overflow-hidden rounded-3xl">
            <div className="flex items-center justify-between border-b border-slate-200/70 p-3.5 dark:border-white/8">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-[#E53C2E] animate-pulse" />
                <span className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Live Route Map • {routeNumber}
                </span>
              </div>
              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[10px] font-extrabold text-slate-700 dark:bg-[#1A2130] dark:text-slate-300">
                Live Route Map
              </span>
            </div>

            <div className="p-2.5 sm:p-3 bg-[#F1F5F9] dark:bg-[#0B0E14]">
              <MetroSchematicMap
                activeBus={activeBus}
                highlightStopId={studentStopObj?.id || activeStudent?.pickupStopId || activeBus.stops[0]?.id}
              />
            </div>
          </div>

          {/* Live Stop-by-Stop ETA & Projected Arrival Timestamps (Map Tab Only) */}
          <div className="prismatic-card rounded-3xl p-4 sm:p-5 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 dark:border-white/8">
              <div className="flex items-center gap-2 min-w-0">
                <Clock className="h-4 w-4 shrink-0 text-slate-900 dark:text-slate-200" />
                <h2 className="text-xs sm:text-sm font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Live Stop-by-Stop ETA &amp; Timestamps
                </h2>
              </div>
              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[10px] font-extrabold text-slate-700 dark:bg-[#1A2130] dark:text-slate-300 shrink-0">
                {activeBus.stops.length} Stops • {isMorningIstShift() ? 'Morning Shift' : 'Evening Shift'}
              </span>
            </div>

            <div className="mt-3 space-y-2">
              {(() => {
                const tripLive = isTripActive && (activeBus.status === 'ON_ROUTE' || activeBus.status === 'BREAKDOWN_RESCUE_ACTIVE');
                const hasLiveCoord =
                  tripLive &&
                  Number.isFinite(activeBus.currentLat) &&
                  Number.isFinite(activeBus.currentLng) &&
                  hasLiveBusGpsSource(activeBus, true);
                const liveProj = hasLiveCoord
                  ? projectGpsOntoStops(activeBus.currentLat, activeBus.currentLng, activeBus.stops)
                  : null;
                const projAdvanceIdx = liveProj
                  ? (liveProj.isGpsProjected && liveProj.segmentProgress > 0.1 ? liveProj.segmentIndex + 1 : liveProj.segmentIndex)
                  : activeBus.currentStopIndex;
                const effectiveCurrentIdx = tripLive
                  ? liveProj
                    ? Math.min(Math.max(activeBus.currentStopIndex, projAdvanceIdx), Math.max(0, activeBus.stops.length - 1))
                    : activeBus.currentStopIndex
                  : 0;

                return activeBus.stops.map((stop, idx) => {
                const isYourStop = stop.id === effectiveStudentStopId;
                const isNextStop = tripLive ? idx === effectiveCurrentIdx : idx === 0;
                const isPassed = tripLive && idx < effectiveCurrentIdx;
                const scheduledStr = isMorningIstShift()
                  ? stop.scheduledMorningTime
                  : stop.scheduledEveningTime;
                const stopEtaSec = !tripLive || isPassed
                  ? 0
                  : calculateStopEtaSeconds(
                      activeBus.currentLat,
                      activeBus.currentLng,
                      activeBus.stops,
                      effectiveCurrentIdx,
                      idx,
                      activeBus.speedKmh,
                      activeBus.trafficDelayMinutes,
                      learnedMedians
                    );
                const countdownText =
                  stopEtaSec <= 45
                    ? isNextStop
                      ? 'At Stop'
                      : 'Due now'
                    : `in ${Math.max(1, Math.round(stopEtaSec / 60))} min`;

                return (
                  <div
                    key={stop.id}
                    className={`prismatic-subcard flex items-center justify-between gap-2 rounded-2xl px-3 py-2.5 transition ${
                      isYourStop
                        ? 'ring-1 ring-slate-900/25 bg-white dark:ring-white/25 dark:bg-[#1A2130]'
                        : isNextStop
                        ? 'ring-1 ring-[#E53C2E]/45 bg-rose-50/40 dark:bg-rose-950/20'
                        : isPassed
                        ? 'opacity-65'
                        : ''
                    }`}
                  >
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <span
                        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-extrabold ${
                          isNextStop
                            ? 'bg-[#E53C2E] text-white'
                            : isYourStop
                            ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                            : isPassed
                            ? 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                            : 'bg-slate-200/80 text-slate-700 dark:bg-white/10 dark:text-slate-300'
                        }`}
                      >
                        {stop.sequence}
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-extrabold text-slate-900 dark:text-white break-words">
                            {stop.name}
                          </span>
                          {isYourStop && (
                            <span className="rounded-full bg-slate-900 px-2 py-0.5 text-[9px] font-black uppercase tracking-wide text-white dark:bg-white dark:text-slate-950">
                              YOUR STOP
                            </span>
                          )}
                          {isNextStop && (
                            <span className="rounded-full bg-[#E53C2E] px-2 py-0.5 text-[9px] font-black uppercase tracking-wide text-white">
                              NEXT
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                          Scheduled: <span className="font-mono text-slate-700 dark:text-slate-300">{scheduledStr || '—'}</span>
                        </p>
                      </div>
                    </div>

                    <div className="shrink-0 text-right">
                      {isPassed ? (
                        <span className="inline-flex items-center rounded-full bg-slate-200/80 px-2.5 py-0.5 text-[10px] font-bold text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                          Passed
                        </span>
                      ) : (
                        <>
                            <p className="font-mono-timer text-xs font-black text-slate-900 dark:text-white">
                            {!tripLive ? scheduledStr || 'Scheduled' : countdownText}
                          </p>
                          <p className="font-mono text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                            {!tripLive ? (isNextStop ? 'Not Started' : 'Scheduled') : `~${formatProjectedIstClock(stopEtaSec)}`}
                          </p>
                        </>
                      )}
                    </div>
                  </div>
                );
                });
              })()}
            </div>
          </div>

          <LiveTransitTracker
            routeId={activeBus.routeId}
            routeName={activeBus.routeName}
            pickupStop={assignedStopName}
            isTripStarted={isTripActive}
            delayMinutes={busDelayMinutes}
            formattedCountdown={heroEtaLabel}
            studentName={studentName}
            rollNumber={studentRoll}
          />
        </div>
      )}

      {portalTab === 'HELP' && (
        <div className="animate-panel-in space-y-4">
          {/* Transport Assistance & Helpline */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex items-center gap-2">
              <PhoneCall className="h-5 w-5 text-slate-900 dark:text-slate-200" />
              <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                Transport Assistance &amp; Help Desk
              </h2>
            </div>

            <div className="mt-4 space-y-3">
              <div className="prismatic-subcard flex items-center justify-between rounded-2xl p-3.5">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Assigned Bus Driver ({routeNumber})
                  </p>
                  <p className="text-xs font-extrabold text-slate-900 dark:text-white">
                    {activeBus.driverName || 'Assigned Driver'}
                  </p>
                  <p className="font-mono text-xs font-bold text-slate-700 dark:text-slate-300">
                    {activeBus.driverPhone || '+91 77999 56801'}
                  </p>
                </div>

                <a
                  href={`tel:${activeBus.driverPhone ? activeBus.driverPhone.replace(/\s+/g, '') : '+917799956801'}`}
                  className="electric-cta inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold text-white"
                >
                  <Phone className="h-3.5 w-3.5" />
                  <span>Call Driver</span>
                </a>
              </div>

              <div className="prismatic-subcard flex items-center justify-between rounded-2xl p-3.5">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Sreenidhi Transport Helpline
                  </p>
                  <p className="text-xs font-extrabold text-slate-900 dark:text-white">
                    Campus Transport Desk
                  </p>
                  <p className="font-mono text-xs font-bold text-slate-700 dark:text-slate-300">
                    +91 77999 56801 / +91 77999 56802
                  </p>
                </div>

                <a
                  href="tel:+917799956801"
                  className="tactile-btn inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200"
                >
                  <Phone className="h-3.5 w-3.5" />
                  <span>Call Helpline</span>
                </a>
              </div>

              <div className="rounded-2xl border border-dashed border-slate-300 p-3 text-[11px] text-slate-500 dark:border-white/15 dark:text-slate-400">
                <p>
                  <b>Campus EPABX:</b> +91 8415-395222 / 395444 • <b>General:</b> +91 9948119481
                </p>
                <p className="mt-0.5">
                  <b>Campus:</b> Yamnampet, Ghatkesar, Hyderabad - 501301 (Telangana)
                </p>
              </div>
            </div>
          </div>

          {/* Emergency SOS Flow */}
          <div className="prismatic-card rounded-3xl p-4">
            {confirmSos ? (
              <div className="space-y-2.5">
                <p className="text-xs font-bold text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
                  <AlertCircle className="h-4 w-4" />
                  Send an emergency SOS to the transport office?
                </p>
                <div className="flex gap-2">
                  <HoldToConfirmButton
                    durationMs={1100}
                    variant="danger"
                    disabled={isSendingSos}
                    label={isSendingSos ? 'Dispatching SOS...' : 'Hold to Send SOS'}
                    holdingLabel="Keep holding for SOS…"
                    confirmedLabel="SOS Sent"
                    onConfirm={handleConfirmSos}
                    className="flex-1 py-2.5 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => setConfirmSos(false)}
                    className="tactile-btn flex-1 rounded-xl border border-slate-200 py-2.5 text-xs font-bold text-slate-600 dark:border-white/10 dark:text-slate-300 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-bold text-slate-900 dark:text-white">
                    Emergency Assistance &amp; Safety SOS
                  </p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Instant distress alert dispatched with live coordinates
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setConfirmSos(true)}
                  className="tactile-btn rounded-xl bg-rose-600 px-4 py-2 text-xs font-extrabold text-white shadow-xs hover:bg-rose-700 cursor-pointer"
                >
                  SOS
                </button>
              </div>
            )}
          </div>

          <TechnicalFeedbackCard
            defaultScreen="Student & Faculty Portal — Help"
            routeId={activeBus.routeId}
          />
        </div>
      )}

      {/* Secondary Utilities on MORE Tab */}
      {portalTab === 'MORE' && (
        <div className="animate-panel-in space-y-4">
          {ENABLE_PARENT_PORTAL && !isFaculty && (
            <div className="prismatic-card rounded-3xl p-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="rounded-2xl bg-slate-100 p-2.5 text-slate-900 dark:bg-[#1A2130] dark:text-slate-100">
                    <KeyRound className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="text-xs font-bold text-slate-900 dark:text-white">
                      Parent Access Code
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Share this 10-character code with your parent so they can track your bus.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleGenerateParentCode}
                    disabled={isGeneratingParentCode}
                    className="electric-cta rounded-xl px-3.5 py-2 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                  >
                    {isGeneratingParentCode ? 'Updating...' : parentLinkCode ? 'Refresh Code' : 'Generate Code'}
                  </button>
                  <HoldToConfirmButton
                    durationMs={900}
                    variant="danger"
                    disabled={isGeneratingParentCode}
                    label="Revoke Access"
                    holdingLabel="Keep holding…"
                    confirmedLabel="Revoked"
                    onConfirm={handleRevokeParentAccess}
                    className="px-3 py-2 text-xs"
                  />
                </div>
              </div>

              {parentLinkCode && (
                <div className="prismatic-subcard mt-3 rounded-2xl p-3 flex items-center justify-between">
                  <div>
                    <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">
                      Share with Parent:
                    </span>
                    <p className="font-mono text-sm font-black text-slate-900 dark:text-white tracking-widest">
                      {parentLinkCode}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (navigator.clipboard?.writeText) {
                        void navigator.clipboard.writeText(parentLinkCode).then(
                          () => pushToast('success', 'Code Copied', 'Parent access code copied to clipboard.'),
                          () => pushToast('info', 'Copy Code', `Share this code manually: ${parentLinkCode}`),
                        );
                      } else {
                        pushToast('info', 'Copy Code', `Share this code manually: ${parentLinkCode}`);
                      }
                    }}
                    className="tactile-btn rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800 dark:bg-white dark:text-slate-950 cursor-pointer"
                  >
                    Copy
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Important Shortcut: Route & Shuttle Requests right below Parent Access Code */}
          <div>
            <button
              type="button"
              onClick={() => setShowApplyModal(true)}
              className="prismatic-card tactile-btn flex w-full items-center justify-between gap-3 rounded-3xl p-4 text-left cursor-pointer"
            >
              <div className="flex items-center gap-2.5">
                <div className="rounded-2xl bg-slate-100 p-2.5 text-slate-900 dark:bg-[#1A2130] dark:text-slate-100">
                  <CreditCard className="h-5 w-5" />
                </div>
                <div>
                  <p className="text-xs font-extrabold text-slate-900 dark:text-white">
                    Route &amp; Shuttle Requests
                  </p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Change pickup stop or request temporary seat changes.
                  </p>
                </div>
              </div>
              <span className="rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-bold text-white dark:bg-white dark:text-slate-950 shrink-0">
                Open
              </span>
            </button>
          </div>

          <div className="prismatic-card rounded-3xl p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Password Reset Email (Optional)
                </h2>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  Save an email address to receive 6-digit password reset codes automatically.
                </p>
              </div>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setIsSavingEmail(true);
                const r = await updateStudentEmail(emailDraft);
                setIsSavingEmail(false);
                if (!r.success) pushToast('warning', 'Email Update', r.message || 'Check email format.');
              }}
              className="flex flex-col sm:flex-row gap-2"
            >
              <input
                type="email"
                value={emailDraft}
                onChange={(e) => setEmailDraft(e.target.value)}
                placeholder="name@sreenidhi.edu.in (optional)"
                className="flex-1 rounded-xl border border-slate-200 bg-[#F1F5F9] px-3 py-2 text-xs font-semibold text-slate-900 outline-none focus:border-slate-900 dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
              />
              <button
                type="submit"
                disabled={isSavingEmail}
                className="tactile-btn rounded-xl bg-slate-900 px-4 py-2 text-xs font-extrabold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-200 cursor-pointer shrink-0"
              >
                {isSavingEmail ? 'Saving...' : 'Save Email'}
              </button>
            </form>

            <div className="border-t border-slate-100 pt-3 dark:border-white/10 flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-bold text-slate-900 dark:text-white">
                  1 km Stop Wake-Up Alarm
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Play an alert chime 1 km before your destination stop.
                </p>
              </div>
              <button
                type="button"
                onClick={() => activeStudent?.id && toggleWakeUpAlarmPreference(activeStudent.id)}
                className={`tactile-btn shrink-0 rounded-full px-3.5 py-1.5 text-xs font-extrabold transition cursor-pointer ${
                  activeStudent?.wakeUpAlarmEnabled !== false
                    ? 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-400/50 dark:bg-emerald-950/60 dark:text-emerald-300'
                    : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                }`}
              >
                {activeStudent?.wakeUpAlarmEnabled !== false ? 'Alarm ON' : 'Alarm OFF'}
              </button>
            </div>

            <div className="border-t border-slate-100 pt-3 dark:border-white/10 space-y-1.5">
              <label className="block text-xs font-bold text-slate-900 dark:text-white">
                Alternate Evening Drop Stop (Optional)
              </label>
              <select
                aria-label="Alternate Evening Drop Stop"
                value={activeStudent?.alternateReturnStopId || ''}
                onChange={(e) => activeStudent?.id && selectAlternateReturnStop(activeStudent.id, e.target.value || null)}
                className="w-full rounded-xl border border-slate-200 bg-[#F1F5F9] px-3 py-2 text-xs font-semibold text-slate-900 focus:border-slate-900 focus:outline-none dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
              >
                <option value="">Default Drop Stop ({assignedStopName})</option>
                {(activeBus?.stops || [])
                  .filter((s) => s.areaClusterId !== 'cluster-campus' && !/suh\s*campus/i.test(s.shortName || s.name))
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
              </select>
            </div>

            <div className="border-t border-slate-100 pt-3 dark:border-white/10 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-bold text-slate-900 dark:text-white">
                    Telegram Live Alerts (Optional)
                  </p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Link Telegram to receive safety alerts and 6-digit password reset codes.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isGeneratingTelegram}
                  onClick={async () => {
                    setIsGeneratingTelegram(true);
                    try {
                      const res = await excelService.createTelegramLinkCode();
                      if (res?.code) {
                        setTelegramLink(res);
                        pushToast('success', 'Telegram Code Ready', `Send /start ${res.code} to the Sreenidhi Telegram Bot.`);
                      } else {
                        pushToast('warning', 'Unavailable', 'Could not create Telegram link code.');
                      }
                    } finally {
                      setIsGeneratingTelegram(false);
                    }
                  }}
                  className="tactile-btn shrink-0 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800 dark:bg-white dark:text-slate-950 cursor-pointer"
                >
                  {isGeneratingTelegram ? 'Generating...' : 'Connect Telegram'}
                </button>
              </div>
              {telegramLink && (
                <div className="prismatic-subcard flex flex-wrap items-center justify-between gap-2 rounded-2xl p-2.5 text-xs">
                  <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                    /start {telegramLink.code}
                  </span>
                  {telegramLink.deepLink && (
                    <a
                      href={telegramLink.deepLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="rounded-lg bg-[#E53C2E] px-2.5 py-1 text-[11px] font-bold text-white"
                    >
                      Open Bot
                    </a>
                  )}
                </div>
              )}
            </div>

            <div className="border-t border-slate-100 pt-3 dark:border-white/10 flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-bold text-slate-900 dark:text-white">
                  Install Mobile App (PWA)
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Add Sreenidhi Express to your phone home screen for 1-tap launch.
                </p>
              </div>
              <button
                type="button"
                onClick={() => (canInstallPwa ? void triggerPwaInstall() : setIsInstallModalOpen(true))}
                className="tactile-btn shrink-0 rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-bold text-white dark:bg-white/10 cursor-pointer"
              >
                {canInstallPwa ? '1-Tap Install' : 'Install Guide'}
              </button>
            </div>

            <div className="border-t border-slate-100 pt-3 dark:border-white/10 flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-bold text-slate-900 dark:text-white">
                  Help Share Bus Location (Backup)
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  While On Board, share anonymous location only if the driver&apos;s GPS drops.
                </p>
              </div>
              <button
                type="button"
                onClick={toggleCrowdBackupOptIn}
                className={`tactile-btn shrink-0 rounded-full px-3.5 py-1.5 text-xs font-extrabold transition cursor-pointer ${
                  crowdBackupOptIn
                    ? 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-400/50 dark:bg-emerald-950/60 dark:text-emerald-300'
                    : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                }`}
              >
                {crowdBackupOptIn ? 'Enabled' : 'Disabled'}
              </button>
            </div>
          </div>

          <MobileAlertCard
            userType={isFaculty ? 'FACULTY' : 'STUDENT'}
            rollNumber={studentRoll}
            phoneNumber={studentPhone}
            isVerified={isPhoneVerified}
            onOpenPhoneModal={() => setIsPhoneModalOpen(true)}
            onNotificationSent={() => setIsSmsDrawerOpen(true)}
          />

          {/* Lost & Found Item Form */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex items-center gap-2">
              <PackageSearch className="h-5 w-5 text-slate-900 dark:text-slate-200" />
              <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                Lost Something on the Bus?
              </h2>
            </div>
            <form onSubmit={handleSubmitLost} className="mt-3 space-y-2.5">
              <textarea
                value={lostDescription}
                onChange={(e) => setLostDescription(e.target.value)}
                rows={2}
                placeholder="Describe the item (e.g. Blue water bottle, left on seat 12 on Route 51)"
                className="w-full rounded-2xl border border-slate-200 bg-[#F1F5F9] p-3 text-xs text-slate-900 outline-none focus:border-slate-900 dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
                maxLength={280}
                required
              />
              <button
                type="submit"
                disabled={isSubmittingLost || !lostDescription.trim()}
                className="electric-cta rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
              >
                {isSubmittingLost ? 'Reporting...' : 'Report to Transport Office'}
              </button>
            </form>
          </div>

          {/* Ride Quality Feedback & 1-5 Star Rating */}
          <div className="prismatic-card rounded-3xl p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Star className="h-5 w-5 text-amber-500 fill-amber-500" />
                <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
                  Rate Today&apos;s Ride Experience
                </h2>
              </div>
              {feedbackSubmitted && (
                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Feedback Sent
                </span>
              )}
            </div>

            {!feedbackSubmitted ? (
              <form onSubmit={handleSubmitFeedback} className="mt-3 space-y-2.5">
                <div className="flex items-center gap-1.5">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button
                      key={star}
                      type="button"
                      aria-label={`Rate ${star} out of 5 stars`}
                      onClick={() => setFeedbackRating(star)}
                      className="p-1 cursor-pointer transition hover:scale-110"
                    >
                      <Star
                        className={`h-6 w-6 ${
                          star <= feedbackRating
                            ? 'text-amber-400 fill-amber-400'
                            : 'text-slate-300 dark:text-slate-600'
                        }`}
                      />
                    </button>
                  ))}
                  <span className="ml-2 text-xs font-bold text-slate-900 dark:text-white">
                    {feedbackRating} / 5 Stars
                  </span>
                </div>

                <textarea
                  value={feedbackMsg}
                  onChange={(e) => setFeedbackMsg(e.target.value)}
                  rows={2}
                  placeholder="How was the driver, bus cleanliness, or highway ride punctuality?"
                  className="w-full rounded-2xl border border-slate-200 bg-[#F1F5F9] p-3 text-xs text-slate-900 outline-none focus:border-slate-900 dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
                  maxLength={280}
                />

                <button
                  type="submit"
                  disabled={isSubmittingFeedback}
                  className="electric-cta rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                >
                  {isSubmittingFeedback ? 'Submitting...' : 'Submit Ride Feedback'}
                </button>
              </form>
            ) : (
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                Your rating helps the transport department maintain top safety and punctuality standards.
              </p>
            )}
          </div>

          <TechnicalFeedbackCard
            defaultScreen="Student & Faculty Portal"
            routeId={activeBus.routeId}
          />
        </div>
      )}

      {/* Sleek Docked 4-Tab Pill Bottom Bar */}
      <nav
        aria-label="Student Portal Navigation"
        className="fixed bottom-3 left-1/2 z-40 w-[min(92vw,420px)] -translate-x-1/2 rounded-full border border-slate-200/80 bg-white/92 p-1.5 shadow-[0_8px_24px_-10px_rgba(15,23,42,0.18)] backdrop-blur-xl dark:border-white/10 dark:bg-[#0B0E14]/92"
      >
        <div className="grid grid-cols-4 gap-1">
          {(
            [
              { id: 'HOME', label: 'Home', Icon: Home },
              { id: 'MAP', label: 'Map', Icon: MapIcon },
              { id: 'HELP', label: 'Help', Icon: PhoneCall },
              { id: 'MORE', label: 'More', Icon: MoreHorizontal },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = portalTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setPortalTab(id)}
                className={`tactile-btn flex items-center justify-center gap-1.5 rounded-full py-2 text-[11px] font-extrabold transition cursor-pointer ${
                  active
                    ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                    : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/5 dark:hover:text-white'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Transit Services Modal */}
      {showApplyModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          aria-labelledby="transit-requests-title"
        >
          <div className="prismatic-card animate-panel-in w-full max-w-sm rounded-3xl p-6">
            <h3 id="transit-requests-title" className="text-base font-extrabold text-slate-900 dark:text-white">
              Route &amp; Shuttle Requests
            </h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Send a request directly to the Transport Office.
            </p>
            <form onSubmit={handleApplySubmit} className="mt-4 space-y-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Service Request Type
                </label>
                <select
                  value={applyServiceType}
                  onChange={(e) => setApplyServiceType(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-[#F1F5F9] px-3 py-2 text-xs font-bold text-slate-900 focus:border-slate-900 focus:outline-none dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
                >
                  <option value="ROUTE_CHANGE">Evening Alternate Drop Stop / Route Change</option>
                  <option value="EXAM_SHUTTLE">Special / Exam Shuttle Request</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Reason / Notes
                </label>
                <textarea
                  value={applyReason}
                  onChange={(e) => setApplyReason(e.target.value)}
                  rows={3}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-[#F1F5F9] px-3 py-2 text-xs font-medium text-slate-900 focus:border-slate-900 focus:outline-none dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
                  required
                />
              </div>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowApplyModal(false)}
                  className="tactile-btn flex-1 rounded-xl border border-slate-200 py-2 text-xs font-bold text-slate-600 dark:border-white/10 dark:text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingApply}
                  className="electric-cta flex-1 rounded-xl py-2 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
                >
                  {isSubmittingApply ? 'Sending...' : 'Submit'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Phone Number Onboarding & Verification Modal */}
      <PhoneOnboardingModal
        isOpen={isPhoneModalOpen}
        onClose={() => setIsPhoneModalOpen(false)}
        userType={isFaculty ? 'FACULTY' : 'STUDENT'}
        rollNumber={studentRoll}
        initialPhone={studentPhone}
        onSuccess={(verifiedPhone, verified) => {
          setStudentPhone(verifiedPhone);
          const isVerified = Boolean(verified);
          setIsPhoneVerified(isVerified);
          pushToast(
            isVerified ? 'success' : 'info',
            isVerified ? 'Mobile Alerts Activated' : 'Mobile Number Saved (Unverified)',
            isVerified
              ? `Verified notifications configured for +91 ${verifiedPhone}`
              : `Saved +91 ${verifiedPhone} locally (SMS OTP verification unavailable on ₹0 server).`
          );
        }}
      />

      {/* Live SMS & App Messages Drawer */}
      <SmsMessageDrawer
        isOpen={isSmsDrawerOpen}
        onClose={() => setIsSmsDrawerOpen(false)}
        rollNumber={studentRoll}
        userType={isFaculty ? 'FACULTY' : 'STUDENT'}
        phoneNumber={studentPhone}
      />

      {/* Mandatory Forced Password Change Modal */}
      {isPasswordModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          aria-labelledby="force-pw-modal-title"
        >
          <div className="prismatic-card animate-panel-in w-full max-w-sm rounded-3xl border-amber-300/80 p-6">
            <div className="flex items-center gap-2.5 text-amber-600 dark:text-amber-400">
              <ShieldAlert className="h-6 w-6" />
              <h3 id="force-pw-modal-title" className="text-base font-extrabold text-slate-900 dark:text-white">
                Update Temporary Password
              </h3>
            </div>
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              Your account was provisioned with a temporary password. Security policy requires you to set a permanent password before continuing.
            </p>
            {pwError && (
              <div className="mt-3 rounded-xl bg-rose-50 border border-rose-200 p-2.5 text-xs font-semibold text-rose-600 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-400">
                {pwError}
              </div>
            )}
            <form onSubmit={handleChangePassword} className="mt-4 space-y-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Current Temporary Password
                </label>
                <input
                  type="password"
                  value={currentPw}
                  onChange={(e) => setCurrentPw(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-[#F1F5F9] px-3 py-2 text-xs font-bold text-slate-900 focus:border-slate-900 focus:outline-none dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
                  placeholder="Current password"
                  required
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  New Permanent Password (min 8 characters)
                </label>
                <input
                  type="password"
                  value={newPw}
                  onChange={(e) => setNewPw(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-[#F1F5F9] px-3 py-2 text-xs font-bold text-slate-900 focus:border-slate-900 focus:outline-none dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
                  placeholder="New password (8+ characters)"
                  minLength={8}
                  required
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Confirm New Password
                </label>
                <input
                  type="password"
                  value={confirmPw}
                  onChange={(e) => setConfirmPw(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-[#F1F5F9] px-3 py-2 text-xs font-bold text-slate-900 focus:border-slate-900 focus:outline-none dark:border-white/10 dark:bg-[#1A2130] dark:text-white dark:focus:border-white/40"
                  placeholder="Confirm new password"
                  minLength={8}
                  required
                />
              </div>
              <button
                type="submit"
                disabled={isSubmittingPw}
                className="electric-cta w-full mt-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
              >
                {isSubmittingPw ? 'Updating Password...' : 'Save & Enter Portal'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
