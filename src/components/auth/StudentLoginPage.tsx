import React, { useState } from 'react';
import {
  Users,
  GraduationCap,
  LayoutGrid,
  ArrowRight,
  AlertCircle,
  Eye,
  EyeOff,
  Mail,
  Zap,
  Check,
} from 'lucide-react';
import { useCommuteSimulation } from '../../context/useCommuteSimulation';
import { INITIAL_BUS_FLEET } from '../../data/sreenidhiData';
import { excelService } from '../../services/excelService';

type AuthRole = 'PARENT' | 'STUDENT' | 'DRIVER' | 'ADMIN';
const ENABLE_PARENT_PORTAL = import.meta.env.VITE_ENABLE_PARENT_PORTAL === 'true';

function parseIndianPhone10(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  return null;
}

interface StudentLoginPageProps {
  initialRole?: AuthRole;
}

const StudentLoginPageComponent: React.FC<StudentLoginPageProps> = ({ initialRole }) => {
  const {
    students,
    setActiveStudentId,
    syncAuthenticatedStudent,
    setActiveView,
    buses,
    activeRouteId,
    setActiveRouteId,
    setCurrentUser,
    setIsInstallModalOpen,
    canInstallPwa,
    triggerPwaInstall,
  } = useCommuteSimulation();

  const IS_DEMO_MODE = import.meta.env.VITE_DEMO_MODE === 'true';

  // Selected role from the 2x2 grid
  const normalizedInitialRole =
    !ENABLE_PARENT_PORTAL && initialRole === 'PARENT' ? 'STUDENT' : (initialRole || null);
  const [selectedRole, setSelectedRole] = useState<AuthRole | null>(normalizedInitialRole);

  // Student form state
  const [studentRoll, setStudentRoll] = useState('');
  const [studentPassword, setStudentPassword] = useState('');
  const [showStudentPassword, setShowStudentPassword] = useState(false);
  const [studentAuthMode, setStudentAuthMode] = useState<'LOGIN' | 'REGISTER' | 'FORGOT'>('LOGIN');
  const [regRiderType, setRegRiderType] = useState<'STUDENT' | 'FACULTY'>('STUDENT');
  const [regRouteId, setRegRouteId] = useState('route-51');
  const [regRoll, setRegRoll] = useState('');
  const [regName, setRegName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regParentPhone, setRegParentPhone] = useState('');
  const [regDepartment, setRegDepartment] = useState('');
  const [regPickupStop, setRegPickupStop] = useState('');
  const [regSuccessMsg, setRegSuccessMsg] = useState<string | null>(null);

  // Forgot password state (24/7 Self-Service + Optional Resend Email OTP + Admin Desk / Telegram)
  const [resetMethod, setResetMethod] = useState<'SELF_SERVICE' | 'CODE'>(
    import.meta.env.PROD ? 'CODE' : 'SELF_SERVICE',
  );
  const [resetRoll, setResetRoll] = useState('');
  const [resetContact, setResetContact] = useState('');
  const [resetPickupStop, setResetPickupStop] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [resetRequestedMsg, setResetRequestedMsg] = useState<string | null>(null);
  const [loginSuccessMsg, setLoginSuccessMsg] = useState<string | null>(null);

  // Parent form state
  const [parentCode, setParentCode] = useState('');

  // Driver form state
  const [driverRoute, setDriverRoute] = useState(activeRouteId || 'route-51');
  const [driverPin, setDriverPin] = useState('');
  const [driverForgotMode, setDriverForgotMode] = useState(false);
  const [driverResetCode, setDriverResetCode] = useState('');
  const [driverNewPin, setDriverNewPin] = useState('');
  const [driverResetFeedback, setDriverResetFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [driverResetSending, setDriverResetSending] = useState(false);

  // Admin form state
  const [adminId, setAdminId] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [showAdminPassword, setShowAdminPassword] = useState(false);

  // Status & error states
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Handle Parent Sign In: server-verified, scoped to one ward. (Was: any roll number opened the parent portal with no check.)
  const handleParentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setIsSubmitting(true);
    try {
      const res = await excelService.loginParent(parentCode);
      if (!res.success || !res.parent) { setAuthError(res.message); return; }
      const ward = students.find((s) => s.rollNumber.toUpperCase() === String(res.parent.wardRoll).toUpperCase());
      const effectiveRoute = res.parent.wardRouteId || ward?.routeId || 'route-51';
      if (ward) { setActiveStudentId(ward.id); }
      setActiveRouteId(effectiveRoute);
      setCurrentUser({
        role: 'PARENT', id: res.parent.id, name: res.parent.name, rollNumber: res.parent.wardRoll,
        wardName: res.parent.wardName, wardRoll: res.parent.wardRoll,
        wardRouteId: effectiveRoute,
        wardPickupStop: res.parent.wardPickupStop || ward?.pickupStopId,
        loginTime: new Date().toISOString(),
      });
      const profile = await excelService.getStudentProfile();
      if (profile) syncAuthenticatedStudent(profile);
      setActiveView('PARENT');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handle Student Sign In: the server decides. No demo bypass, no "local fallback" session on failure.
  const handleStudentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setLoginSuccessMsg(null);
    setIsSubmitting(true);
    try {
      const cleanRoll = studentRoll.trim().toUpperCase();
      if (!cleanRoll || !studentPassword) {
        setAuthError('Enter your Roll Number / Faculty ID and password.');
        return;
      }
      const res = await excelService.loginStudent(cleanRoll, studentPassword);
      if (!res.success) { setAuthError(res.message); return; }
      const matched = students.find((s) => s.rollNumber.toUpperCase() === cleanRoll);
      const studentData = res.student || {};
      const rawRoute = studentData['Assigned Route'] || studentData.routeId || matched?.routeId || 'route-51';
      const routeNumMatch = String(rawRoute).match(/\d+/);
      const assignedRoute = routeNumMatch ? `route-${Number(routeNumMatch[0])}` : String(rawRoute).trim().toLowerCase();
      const resolvedRiderType =
        String(studentData.riderType || matched?.riderType || '').toUpperCase() === 'FACULTY'
          ? 'FACULTY'
          : 'STUDENT';
      setActiveStudentId(matched?.id ?? `stu-${cleanRoll}`);
      setActiveRouteId(assignedRoute);
      setCurrentUser({
        role: 'STUDENT', 
        id: matched?.id ?? `stu-${cleanRoll}`, 
        name: studentData['Student Name'] || studentData.name || matched?.name || 'Student',
        rollNumber: cleanRoll,
        wardRouteId: assignedRoute,
        wardPickupStop: studentData['Pickup Stop'] || studentData.pickupStopId || matched?.pickupStopId,
        riderType: resolvedRiderType,
        mustChangePassword: Boolean(studentData.mustChangePassword || studentData.must_change_password),
        loginTime: new Date().toISOString(),
      });
      syncAuthenticatedStudent(studentData);
      setActiveView('STUDENT');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleStudentRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setRegSuccessMsg(null);
    const cleanRoll = regRoll.trim().toUpperCase();
    const cleanPhone = parseIndianPhone10(regPhone);
    const cleanParentRaw = regParentPhone.replace(/\D/g, '');
    const cleanParentPhone = cleanParentRaw ? parseIndianPhone10(regParentPhone) : '';
    const cleanEmail = regEmail.trim().toLowerCase();
    if (!cleanRoll || !regName.trim() || !regPickupStop.trim()) {
      setAuthError(
        `Please enter your ${regRiderType === 'FACULTY' ? 'Faculty ID' : 'Roll Number'}, full name, and pickup stop.`,
      );
      return;
    }
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setAuthError('Enter a valid email address or leave it blank.');
      return;
    }
    if (!cleanPhone) {
      setAuthError('Enter a valid 10-digit Indian mobile number (with optional +91 or 0 prefix).');
      return;
    }
    if (cleanParentRaw && !cleanParentPhone) {
      setAuthError('Parent / Emergency mobile number must be a valid 10-digit number or left blank.');
      return;
    }
    if (regPassword.length < 8) {
      setAuthError('Password must be at least 8 characters long.');
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await excelService.registerStudent({
        rollNumber: cleanRoll,
        name: regName.trim(),
        email: cleanEmail,
        password: regPassword,
        studentPhone: cleanPhone,
        parentPhone: cleanParentPhone || undefined,
        department: regDepartment.trim() || undefined,
        pickupStop: regPickupStop.trim(),
        routeId: regRouteId || 'route-51',
        riderType: regRiderType,
      });
      if (!res.success) {
        setAuthError(res.message || 'Could not create account. Please try again.');
        return;
      }
      setRegSuccessMsg(
        res.message ||
          'Account created! A Transport Admin will approve your account before you can log in.',
      );
      setRegPassword('');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSelfServiceInstantReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setResetRequestedMsg(null);
    const cleanRoll = resetRoll.trim().toUpperCase();
    const cleanPhone = parseIndianPhone10(resetContact);
    if (!cleanRoll || !cleanPhone || !resetPickupStop.trim()) {
      setAuthError('Enter Roll / Employee ID, a valid 10-digit registered mobile number, and Pickup Stop.');
      return;
    }
    if (resetNewPassword.length < 8) {
      setAuthError('New password must be at least 8 characters long.');
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setAuthError('New password and confirmation do not match.');
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await excelService.requestSelfServicePasswordReset({
        rollNumber: cleanRoll,
        phone: cleanPhone,
        pickupStop: resetPickupStop.trim(),
        newPassword: resetNewPassword,
      });
      if (!res.success) {
        if (res.status === 403 || /disabled in production/i.test(res.message || '')) {
          setResetMethod('CODE');
          setAuthError(
            res.message ||
              '24/7 instant password reset is disabled in production. Switched to 6-Digit Reset Code mode — enter your Roll/Employee ID and mobile/email to request a code.',
          );
          return;
        }
        setAuthError(res.message);
        return;
      }
      setStudentRoll(cleanRoll);
      setStudentPassword('');
      setResetNewPassword('');
      setResetConfirmPassword('');
      setResetRequestedMsg(null);
      setLoginSuccessMsg(res.message || 'Password updated! You can now sign in immediately.');
      setStudentAuthMode('LOGIN');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRequestPasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setResetRequestedMsg(null);
    const cleanRoll = resetRoll.trim().toUpperCase();
    const cleanContact = resetContact.trim();
    if (!cleanRoll || !cleanContact) {
      setAuthError('Enter your Roll / Employee ID and registered mobile number or college email.');
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await excelService.requestPasswordReset(cleanRoll, cleanContact);
      if (!res.success) {
        setAuthError(res.message);
        return;
      }
      setResetRoll(cleanRoll);
      setResetRequestedMsg(res.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmPasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const cleanRoll = resetRoll.trim().toUpperCase();
    const cleanCode = resetCode.trim();
    if (!cleanRoll || !/^\d{6}$/.test(cleanCode)) {
      setAuthError('Enter your Roll / Employee ID and valid 6-digit reset code.');
      return;
    }
    if (resetNewPassword.length < 8) {
      setAuthError('New password must be at least 8 characters long.');
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setAuthError('New password and confirmation do not match.');
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await excelService.confirmPasswordReset(cleanRoll, cleanCode, resetNewPassword);
      if (!res.success) {
        setAuthError(res.message);
        return;
      }
      setStudentRoll(cleanRoll);
      setStudentPassword('');
      setResetCode('');
      setResetNewPassword('');
      setResetConfirmPassword('');
      setResetRequestedMsg(null);
      setLoginSuccessMsg(res.message || 'Password updated. You can now sign in with your new password.');
      setStudentAuthMode('LOGIN');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handle Driver Sign In: per-bus PIN verified server-side (was a client-side compare against '1414').
  const handleDriverSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    if (!driverPin || driverPin.trim().length < 6 || driverPin.trim().length > 12) {
      setAuthError('Enter your Driver PIN (6–12 characters).');
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await excelService.loginDriver(driverRoute, driverPin.trim());
      if (!res.success) { setAuthError(res.message); return; }
      setActiveRouteId(driverRoute);
      const selectedBus = buses.find((b) => b.routeId === driverRoute) || buses[0];
      setCurrentUser({
        role: 'DRIVER',
        id: res.driver?.id ?? `driver-${driverRoute}`,
        name: res.driver?.name || selectedBus?.driverName || 'Driver',
        routeId: driverRoute,
        wardRouteId: driverRoute,
        loginTime: new Date().toISOString(),
      });
      setActiveView('DRIVER');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handle Admin Sign In: server only. The credentials and the `catch` that accepted the ID alone are gone from the bundle.
  const handleAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setIsSubmitting(true);
    try {
      const res = await excelService.loginAdmin(adminId.trim(), adminPassword);
      if (!res.success) { setAuthError(res.message || 'Invalid admin credentials.'); return; }
      setCurrentUser({ role: 'ADMIN', id: res.admin?.id ?? 'admin', name: res.admin?.name || 'Transport Office Admin', loginTime: new Date().toISOString() });
      setActiveView('ADMIN');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Real-time live inline validation state
  const validBorder = 'border-emerald-400 focus:border-emerald-500 dark:border-emerald-500/70 dark:focus:border-emerald-400';
  const defaultBorder = 'border-slate-200 focus:border-[#4F46E5] dark:border-[#2E3646]';
  const warnBorder = 'border-amber-400 focus:border-amber-500 dark:border-amber-500/70';

  const isParentCodeValid = parentCode.trim().length >= 6;
  const isStudentRollValid = studentRoll.trim().length >= 4;
  const isStudentPwdValid = studentPassword.length >= 1;
  const isStudentLoginValid = isStudentRollValid && isStudentPwdValid;

  const isRegRollValid = regRoll.trim().length >= 4;
  const isRegNameValid = regName.trim().length >= 2;
  const regEmailTrim = regEmail.trim();
  const isRegEmailValid = regEmailTrim.length > 0 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(regEmailTrim);
  const isRegEmailInvalid = regEmailTrim.length > 0 && !isRegEmailValid;
  const isRegPhoneValid = Boolean(parseIndianPhone10(regPhone));
  const isRegPhoneInvalid = regPhone.trim().length > 0 && !isRegPhoneValid;
  const regParentTrim = regParentPhone.trim();
  const isRegParentValid = regParentTrim.length > 0 && Boolean(parseIndianPhone10(regParentTrim));
  const isRegParentInvalid = regParentTrim.length > 0 && !isRegParentValid;
  const isRegPwdValid = regPassword.length >= 8;
  const isRegStopValid = Boolean(regPickupStop.trim());
  const isRegisterFormValid =
    isRegRollValid &&
    isRegNameValid &&
    !isRegEmailInvalid &&
    isRegPhoneValid &&
    !isRegParentInvalid &&
    isRegPwdValid &&
    isRegStopValid;

  const isResetRollValid = resetRoll.trim().length >= 4;
  const isResetPhoneValid = Boolean(parseIndianPhone10(resetContact));
  const isResetContactAnyValid =
    isResetPhoneValid || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(resetContact.trim());
  const isResetPwdValid = resetNewPassword.length >= 8;
  const isResetMatch = resetConfirmPassword.length >= 8 && resetConfirmPassword === resetNewPassword;
  const isResetMismatch = resetConfirmPassword.length > 0 && resetConfirmPassword !== resetNewPassword;
  const isInstantResetValid =
    isResetRollValid && isResetPhoneValid && Boolean(resetPickupStop.trim()) && isResetPwdValid && isResetMatch;
  const isResetRequestValid = isResetRollValid && isResetContactAnyValid;
  const isResetConfirmValid = resetCode.length === 6 && isResetPwdValid && isResetMatch;

  const isDriverPinValid = driverPin.trim().length >= 6 && driverPin.trim().length <= 12;
  const isAdminIdValid = adminId.trim().length >= 3;
  const isAdminLoginValid = isAdminIdValid && adminPassword.length >= 1;

  return (
    <div className="mx-auto flex min-h-[85vh] w-full max-w-5xl flex-col justify-center px-1 sm:px-4 py-2 sm:py-6 antialiased">
      {/* Top Banner */}
      <div className="mb-3 flex items-center justify-between px-1 text-xs text-slate-500 dark:text-slate-400">
        <span className="inline-flex items-center gap-2 truncate pr-2 font-semibold">
          <span className="h-2 w-2 rounded-full bg-[#06B6D4] shadow-[0_0_8px_rgba(6,182,212,0.85)] animate-pulse" />
          Live Bus Tracking
        </span>
        <button
          type="button"
          onClick={async () => {
            if (canInstallPwa) {
              const outcome = await triggerPwaInstall();
              if (outcome === 'accepted') return;
            }
            setIsInstallModalOpen(true);
          }}
          className="prismatic-card tactile-btn shrink-0 rounded-full px-3.5 py-1.5 text-xs font-extrabold text-[#4F46E5] dark:text-indigo-300 cursor-pointer"
        >
          {canInstallPwa ? '1-Tap Install App ⚡' : 'Install App ⚡'}
        </button>
      </div>

      {/* Main Role Selection Card (Prismatic Daylight Glass) */}
      <div className="prismatic-card relative w-full overflow-hidden rounded-[2rem] p-5 sm:p-8">
        <div className="pointer-events-none absolute -top-24 -right-20 h-56 w-56 rounded-full bg-cyan-400/15 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-24 -left-20 h-56 w-56 rounded-full bg-indigo-500/12 blur-3xl" />

        {/* App Title Header */}
        <div className="relative flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3.5">
            <div className="relative rounded-2xl bg-gradient-to-br from-[#4F46E5] to-[#06B6D4] p-0.5 shadow-md shadow-indigo-500/20">
              <img
                src="/sreenidhi_express_logo.jpg"
                alt="Sreenidhi Express"
                className="h-12 w-12 rounded-[14px] object-cover"
              />
            </div>
            <div>
              <h2 className="bg-gradient-to-r from-[#4F46E5] to-[#0891B2] bg-clip-text text-xl font-black tracking-tight text-transparent dark:from-indigo-300 dark:to-cyan-300">
                Sreenidhi Express
              </h2>
              <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                Campus Bus Tracking • Helpline:{' '}
                <span className="whitespace-nowrap">+91 77999 56801</span>
              </p>
            </div>
          </div>
          <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-cyan-200/80 bg-cyan-50/80 px-3 py-1 text-[11px] font-extrabold text-cyan-800 dark:border-cyan-800/60 dark:bg-cyan-950/40 dark:text-cyan-300">
            <span className="h-1.5 w-1.5 rounded-full bg-cyan-500 animate-ping" />
            Live Updates
          </span>
        </div>

        {/* Big Heading */}
        <div className="relative mt-6 sm:mt-7">
          <h1 className="text-2xl font-black tracking-tight text-slate-900 sm:text-3xl dark:text-white">
            Choose your{' '}
            <span className="bg-gradient-to-r from-[#4F46E5] to-[#06B6D4] bg-clip-text text-transparent">
              role
            </span>
          </h1>
          <p className="mt-1 text-sm font-medium text-slate-500 dark:text-slate-400">
            Pick your role to see live bus timings and route updates.
          </p>
        </div>

        {/* Role Selection Grid */}
        <div className={`relative mt-5 sm:mt-6 grid gap-3 ${ENABLE_PARENT_PORTAL ? 'grid-cols-2' : 'grid-cols-1 sm:grid-cols-3'}`}>
          {/* Card 1: Parent (Phase 2 feature flag) */}
          {ENABLE_PARENT_PORTAL && (
            <button
              type="button"
              onClick={() => {
                setSelectedRole('PARENT');
                setStudentAuthMode('LOGIN');
                setDriverForgotMode(false);
                setAuthError(null);
                setLoginSuccessMsg(null);
                setRegSuccessMsg(null);
                setResetRequestedMsg(null);
                setDriverResetFeedback(null);
              }}
              className={`stagger-item futuristic-tile group flex h-full flex-col justify-between rounded-3xl border p-4 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4F46E5] ${
                selectedRole === 'PARENT'
                  ? 'border-[#4F46E5] bg-gradient-to-br from-indigo-50/95 via-white to-cyan-50/80 ring-2 ring-[#4F46E5]/20 dark:border-indigo-400 dark:from-indigo-950/85 dark:via-[#1E2430] dark:to-cyan-950/75 futuristic-tile-active'
                  : 'border-slate-200/80 bg-white/75 hover:border-indigo-300 dark:border-[#2E3646] dark:bg-[#141821]/85'
              }`}
              style={{ ['--stagger-i' as string]: 0 }}
            >
              <div className="mb-3.5 inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/12 to-cyan-500/15 text-[#4F46E5] ring-1 ring-indigo-500/15 transition group-hover:scale-105 dark:text-cyan-300">
                <Users className="h-5 w-5 stroke-[2.2]" />
              </div>
              <div>
                <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                  Parent
                </h3>
                <p className="mt-0.5 text-xs font-medium text-slate-500 dark:text-slate-400 leading-tight">
                  Follow your child&apos;s bus
                </p>
              </div>
            </button>
          )}

          {/* Card 2: Student */}
          <button
            type="button"
            onClick={() => {
              setSelectedRole('STUDENT');
              setStudentAuthMode('LOGIN');
              setDriverForgotMode(false);
              setAuthError(null);
              setLoginSuccessMsg(null);
              setRegSuccessMsg(null);
              setResetRequestedMsg(null);
              setDriverResetFeedback(null);
            }}
            className={`stagger-item futuristic-tile group flex h-full flex-col justify-between rounded-3xl border p-4 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4F46E5] ${
              selectedRole === 'STUDENT'
                ? 'border-[#4F46E5] bg-gradient-to-br from-indigo-50/95 via-white to-cyan-50/80 ring-2 ring-[#4F46E5]/20 dark:border-indigo-400 dark:from-indigo-950/85 dark:via-[#1E2430] dark:to-cyan-950/75 futuristic-tile-active'
                : 'border-slate-200/80 bg-white/75 hover:border-indigo-300 dark:border-[#2E3646] dark:bg-[#141821]/85'
            }`}
            style={{ ['--stagger-i' as string]: 1 }}
          >
            <div className="mb-3.5 inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/12 to-cyan-500/15 text-[#4F46E5] ring-1 ring-indigo-500/15 transition group-hover:scale-105 dark:text-cyan-300">
              <GraduationCap className="h-5 w-5 stroke-[2.2]" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                Student / Faculty
              </h3>
              <p className="mt-0.5 text-xs font-medium text-slate-500 dark:text-slate-400 leading-tight">
                Live ETA, map &amp; alerts
              </p>
            </div>
          </button>

          {/* Card 3: Driver */}
          <button
            type="button"
            onClick={() => {
              setSelectedRole('DRIVER');
              setStudentAuthMode('LOGIN');
              setDriverForgotMode(false);
              setAuthError(null);
              setLoginSuccessMsg(null);
              setRegSuccessMsg(null);
              setResetRequestedMsg(null);
              setDriverResetFeedback(null);
            }}
            className={`stagger-item futuristic-tile group flex h-full flex-col justify-between rounded-3xl border p-4 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4F46E5] ${
              selectedRole === 'DRIVER'
                ? 'border-[#4F46E5] bg-gradient-to-br from-indigo-50/95 via-white to-cyan-50/80 ring-2 ring-[#4F46E5]/20 dark:border-indigo-400 dark:from-indigo-950/85 dark:via-[#1E2430] dark:to-cyan-950/75 futuristic-tile-active'
                : 'border-slate-200/80 bg-white/75 hover:border-indigo-300 dark:border-[#2E3646] dark:bg-[#141821]/85'
            }`}
            style={{ ['--stagger-i' as string]: 2 }}
          >
            <div className="mb-3.5 inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/12 to-cyan-500/15 text-[#4F46E5] ring-1 ring-indigo-500/15 transition group-hover:scale-105 dark:text-cyan-300">
              <svg
                className="h-5 w-5 stroke-[2.2]"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="10" />
                <circle cx="12" cy="12" r="3" />
                <line x1="12" y1="2" x2="12" y2="9" />
                <line x1="12" y1="15" x2="12" y2="22" />
                <line x1="4.93" y1="4.93" x2="9.88" y2="9.88" />
                <line x1="14.12" y1="14.12" x2="19.07" y2="19.07" />
              </svg>
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                Driver
              </h3>
              <p className="mt-0.5 text-xs font-medium text-slate-500 dark:text-slate-400 leading-tight">
                Trips, stops and SOS
              </p>
            </div>
          </button>

          {/* Card 4: Admin */}
          <button
            type="button"
            onClick={() => {
              setSelectedRole('ADMIN');
              setStudentAuthMode('LOGIN');
              setDriverForgotMode(false);
              setAuthError(null);
              setLoginSuccessMsg(null);
              setRegSuccessMsg(null);
              setResetRequestedMsg(null);
              setDriverResetFeedback(null);
            }}
            className={`stagger-item futuristic-tile group flex h-full flex-col justify-between rounded-3xl border p-4 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4F46E5] ${
              selectedRole === 'ADMIN'
                ? 'border-[#4F46E5] bg-gradient-to-br from-indigo-50/95 via-white to-cyan-50/80 ring-2 ring-[#4F46E5]/20 dark:border-indigo-400 dark:from-indigo-950/85 dark:via-[#1E2430] dark:to-cyan-950/75 futuristic-tile-active'
                : 'border-slate-200/80 bg-white/75 hover:border-indigo-300 dark:border-[#2E3646] dark:bg-[#141821]/85'
            }`}
            style={{ ['--stagger-i' as string]: 3 }}
          >
            <div className="mb-3.5 inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/12 to-cyan-500/15 text-[#4F46E5] ring-1 ring-indigo-500/15 transition group-hover:scale-105 dark:text-cyan-300">
              <LayoutGrid className="h-5 w-5 stroke-[2.2]" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                Admin
              </h3>
              <p className="mt-0.5 text-xs font-medium text-slate-500 dark:text-slate-400 leading-tight">
                Fleet and records
              </p>
            </div>
          </button>
        </div>

        {/* Global Error Notice */}
        {authError && (
          <div className="animate-panel-in mt-4 flex items-center gap-2 rounded-2xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-500" />
            <span>{authError}</span>
          </div>
        )}

        {/* Role Credentials Trays */}
        {ENABLE_PARENT_PORTAL && selectedRole === 'PARENT' && (
          <form onSubmit={handleParentSubmit} className="prismatic-subcard animate-panel-in mt-5 space-y-3 rounded-3xl p-4 sm:p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-extrabold text-slate-900 dark:text-white">
                Parent Sign-In
              </span>
              {IS_DEMO_MODE && (
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Primary Demo: Suraj (Route 51)
                </span>
              )}
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                Parent Access Code
              </label>
              <div className="relative mt-1">
                <input
                  type="text"
                  value={parentCode}
                  onChange={(e) => setParentCode(e.target.value)}
                  className={`w-full rounded-xl border bg-white pl-3 pr-9 py-2.5 text-xs font-bold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isParentCodeValid ? validBorder : defaultBorder}`}
                  placeholder="Enter 10-character parent access code"
                  required
                />
                {isParentCodeValid && (
                  <Check aria-hidden="true" className="absolute right-3 top-2.5 h-4 w-4 text-emerald-500 animate-confirm-pop" />
                )}
              </div>
            </div>
            {IS_DEMO_MODE && (
              <div className="flex items-center justify-between rounded-xl border border-indigo-100 bg-white/90 p-2.5 text-[11px] text-slate-700 dark:border-white/5 dark:bg-black/20 dark:text-slate-300">
                <span>👨‍👩‍👧 <b>Demo Parent:</b></span>
                <button
                  type="button"
                  onClick={() => setParentCode('PARENT51')}
                  className="text-[#4F46E5] dark:text-indigo-400 font-mono font-bold hover:underline cursor-pointer"
                >
                  PARENT51 (Suraj — Route 51)
                </button>
              </div>
            )}
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              💡 <em>Generate a 30-day code inside the Student Portal under More to link a parent device.</em>
            </p>
            <button
              type="submit"
              disabled={isSubmitting || !isParentCodeValid}
              className="electric-cta animate-electric-sheen flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              <span>{isSubmitting ? 'Locating Bus...' : 'Track Child’s Bus'}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </form>
        )}

        {selectedRole === 'STUDENT' && (
          <div className="prismatic-subcard animate-panel-in mt-5 space-y-3 rounded-3xl p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-extrabold text-slate-900 dark:text-white">
                {studentAuthMode === 'LOGIN'
                  ? 'Student / Faculty Login'
                  : studentAuthMode === 'REGISTER'
                    ? 'Create New Account'
                    : 'Reset Your Password'}
              </span>
              <button
                type="button"
                onClick={() => {
                  if (studentAuthMode === 'FORGOT') {
                    setStudentAuthMode('LOGIN');
                  } else {
                    setStudentAuthMode((m) => (m === 'LOGIN' ? 'REGISTER' : 'LOGIN'));
                  }
                  setAuthError(null);
                  setRegSuccessMsg(null);
                  setResetRequestedMsg(null);
                  setLoginSuccessMsg(null);
                }}
                className="text-[11px] font-extrabold text-[#4F46E5] underline hover:opacity-80 dark:text-cyan-300 cursor-pointer"
              >
                {studentAuthMode === 'LOGIN'
                  ? 'New here? Register'
                  : studentAuthMode === 'FORGOT'
                    ? 'Back to Sign In'
                    : 'Already approved? Sign In'}
              </button>
            </div>

            {studentAuthMode === 'LOGIN' ? (
              <form onSubmit={handleStudentSubmit} className="space-y-3">
                {loginSuccessMsg && (
                  <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-semibold text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-200">
                    {loginSuccessMsg}
                  </div>
                )}
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                    Roll Number / Faculty ID
                  </label>
                  <div className="relative mt-1">
                    <input
                      type="text"
                      value={studentRoll}
                      onChange={(e) => setStudentRoll(e.target.value)}
                      className={`w-full rounded-xl border bg-white pl-3 pr-9 py-2.5 text-xs font-bold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isStudentRollValid ? validBorder : defaultBorder}`}
                      placeholder="Enter your Roll Number or Faculty ID"
                      required
                    />
                    {isStudentRollValid && (
                      <Check aria-hidden="true" className="absolute right-3 top-2.5 h-4 w-4 text-emerald-500 animate-confirm-pop" />
                    )}
                  </div>
                </div>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Password
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setResetRoll(studentRoll.trim().toUpperCase());
                        setAuthError(null);
                        setLoginSuccessMsg(null);
                        setResetRequestedMsg(null);
                        setStudentAuthMode('FORGOT');
                      }}
                      className="text-[11px] font-bold text-[#4F46E5] hover:underline dark:text-cyan-300 cursor-pointer"
                    >
                      Forgot Password?
                    </button>
                  </div>
                  <div className="relative mt-1">
                    <input
                      type={showStudentPassword ? 'text' : 'password'}
                      value={studentPassword}
                      onChange={(e) => setStudentPassword(e.target.value)}
                      className={`w-full rounded-xl border bg-white pl-3 pr-9 py-2.5 text-xs font-semibold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isStudentPwdValid ? validBorder : defaultBorder}`}
                      placeholder="Enter your password"
                      required
                    />
                    <button
                      type="button"
                      aria-label={showStudentPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowStudentPassword(!showStudentPassword)}
                      className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showStudentPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                {IS_DEMO_MODE && (
                  <div className="rounded-xl border border-indigo-100 bg-white/90 p-2.5 text-[11px] text-slate-700 dark:border-white/5 dark:bg-black/20 dark:text-slate-300 space-y-1">
                    <div className="flex items-center justify-between">
                      <span>🎓 <b>Student (Route 51):</b></span>
                      <button
                        type="button"
                        onClick={() => { setStudentRoll('26011CSEAI0109'); setStudentPassword('student123'); }}
                        className="text-[#4F46E5] dark:text-indigo-400 font-mono font-bold hover:underline cursor-pointer"
                      >
                        26011CSEAI0109 / student123
                      </button>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>👩‍🏫 <b>Faculty (Route 51):</b></span>
                      <button
                        type="button"
                        onClick={() => { setStudentRoll('40000116'); setStudentPassword('faculty123'); }}
                        className="text-[#4F46E5] dark:text-indigo-400 font-mono font-bold hover:underline cursor-pointer"
                      >
                        40000116 / faculty123
                      </button>
                    </div>
                  </div>
                )}
                <button
                  type="submit"
                  disabled={isSubmitting || !isStudentLoginValid}
                  className="electric-cta animate-electric-sheen flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span>{isSubmitting ? 'Signing In...' : 'Sign In as Student / Faculty'}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </form>
            ) : studentAuthMode === 'FORGOT' ? (
              <div className="space-y-3.5">
                <div className="grid grid-cols-2 gap-2 rounded-2xl bg-slate-100 p-1 dark:bg-[#141821]">
                  <button
                    type="button"
                    onClick={() => {
                      setResetMethod('SELF_SERVICE');
                      setAuthError(null);
                    }}
                    className={`flex items-center justify-center gap-1.5 rounded-xl px-2.5 py-2 text-[11px] font-extrabold transition cursor-pointer ${
                      resetMethod === 'SELF_SERVICE'
                        ? 'bg-white text-[#4F46E5] shadow-xs dark:bg-[#1E2430] dark:text-cyan-300'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Zap className="h-3.5 w-3.5 shrink-0" />
                    <span>Instant Reset</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setResetMethod('CODE');
                      setAuthError(null);
                    }}
                    className={`flex items-center justify-center gap-1.5 rounded-xl px-2.5 py-2 text-[11px] font-extrabold transition cursor-pointer ${
                      resetMethod === 'CODE'
                        ? 'bg-white text-[#4F46E5] shadow-xs dark:bg-[#1E2430] dark:text-cyan-300'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    <Mail className="h-3.5 w-3.5 shrink-0" />
                    <span>6-Digit Reset Code</span>
                  </button>
                </div>

                {resetRequestedMsg && (
                  <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-semibold text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-200">
                    {resetRequestedMsg}
                  </div>
                )}

                {resetMethod === 'SELF_SERVICE' ? (
                  <form onSubmit={handleSelfServiceInstantReset} className="space-y-2.5 rounded-2xl border border-slate-200/80 bg-white/80 p-3.5 dark:border-[#2E3646] dark:bg-[#141821]/80">
                    <p className="text-[11px] font-extrabold uppercase tracking-wider text-[#4F46E5] dark:text-cyan-300">
                      24/7 Self-Service Instant Reset (No Admin Needed)
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                          Roll / Employee ID
                        </label>
                        <input
                          type="text"
                          value={resetRoll}
                          onChange={(e) => setResetRoll(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                          placeholder="Enter your Roll / Faculty ID"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                          Registered 10-Digit Mobile
                        </label>
                        <input
                          type="tel"
                          value={resetContact}
                          onChange={(e) => setResetContact(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-mono font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                          placeholder="9876543210"
                          required
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                        Registered Pickup Stop
                      </label>
                      <select
                        aria-label="Registered Pickup Stop"
                        value={resetPickupStop}
                        onChange={(e) => setResetPickupStop(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                        required
                      >
                        <option value="">Select your registered pickup stop…</option>
                        {INITIAL_BUS_FLEET.map((bus) => {
                          const pickupStops = bus.stops.filter(
                            (s) =>
                              s.areaClusterId !== 'cluster-campus' &&
                              !/suh\s*campus/i.test(s.shortName || s.name)
                          );
                          if (pickupStops.length === 0) return null;
                          const originLabel = pickupStops[0]?.shortName || pickupStops[0]?.name || 'Corridor';
                          return (
                            <optgroup key={bus.routeId} label={`${bus.routeNumber} (${originLabel})`}>
                              {pickupStops.map((stop) => (
                                <option key={stop.id} value={stop.name}>
                                  {stop.name}
                                </option>
                              ))}
                            </optgroup>
                          );
                        })}
                      </select>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                          New Password (min 8 chars)
                        </label>
                        <input
                          type="password"
                          value={resetNewPassword}
                          onChange={(e) => setResetNewPassword(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                          placeholder="At least 8 characters"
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
                          value={resetConfirmPassword}
                          onChange={(e) => setResetConfirmPassword(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                          placeholder="Re-enter password"
                          minLength={8}
                          required
                        />
                      </div>
                    </div>
                    <button
                      type="submit"
                      disabled={isSubmitting || !isInstantResetValid}
                      className="electric-cta animate-electric-sheen flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                    >
                      <span>{isSubmitting ? 'Verifying & Resetting...' : 'Reset Password Immediately'}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                    {resetNewPassword.length > 0 && !isResetPwdValid && (
                      <p className="text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                        Password needs {8 - resetNewPassword.length} more character{8 - resetNewPassword.length === 1 ? '' : 's'}.
                      </p>
                    )}
                    {isResetMismatch && (
                      <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                        Passwords do not match yet.
                      </p>
                    )}
                    {isResetMatch && (
                      <p className="flex items-center gap-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                        <Check className="h-3.5 w-3.5" /> Passwords match
                      </p>
                    )}
                  </form>
                ) : (
                  <>
                    <form onSubmit={handleRequestPasswordReset} className="space-y-2.5 rounded-2xl border border-slate-200/80 bg-white/80 p-3.5 dark:border-[#2E3646] dark:bg-[#141821]/80">
                      <p className="text-[11px] font-extrabold uppercase tracking-wider text-[#4F46E5] dark:text-cyan-300">
                        Step 1: Verify Contact (30-Min Code via Email / Telegram / Desk)
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                            Roll / Employee ID
                          </label>
                          <input
                            type="text"
                            value={resetRoll}
                            onChange={(e) => setResetRoll(e.target.value)}
                            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                            placeholder="Enter your Roll / Faculty ID"
                            required
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                            Registered Mobile or Email
                          </label>
                          <input
                            type="text"
                            value={resetContact}
                            onChange={(e) => setResetContact(e.target.value)}
                            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                            placeholder="9876543210 or email"
                            required
                          />
                        </div>
                      </div>
                      <button
                        type="submit"
                        disabled={isSubmitting || !isResetRequestValid}
                        className="tactile-btn flex w-full items-center justify-center gap-2 rounded-xl border border-[#4F46E5]/30 bg-indigo-50 py-2 text-xs font-extrabold text-[#4F46E5] hover:bg-indigo-100 disabled:opacity-50 disabled:cursor-not-allowed dark:border-cyan-500/30 dark:bg-indigo-950/60 dark:text-cyan-300 cursor-pointer"
                      >
                        <span>{isSubmitting ? 'Sending Code...' : 'Send 6-Digit Reset Code'}</span>
                      </button>
                    </form>

                    <form onSubmit={handleConfirmPasswordReset} className="space-y-2.5 rounded-2xl border border-slate-200/80 bg-white/80 p-3.5 dark:border-[#2E3646] dark:bg-[#141821]/80">
                      <p className="text-[11px] font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                        Step 2: Enter 6-Digit Code &amp; New Password
                      </p>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                          6-Digit Reset Code (Email, Telegram, or Transport Desk)
                        </label>
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={6}
                          value={resetCode}
                          onChange={(e) => setResetCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                          className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-center text-sm font-mono font-bold tracking-widest text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                          placeholder="123456"
                          required
                        />
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                            New Password (min 8 chars)
                          </label>
                          <input
                            type="password"
                            value={resetNewPassword}
                            onChange={(e) => setResetNewPassword(e.target.value)}
                            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                            placeholder="At least 8 characters"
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
                            value={resetConfirmPassword}
                            onChange={(e) => setResetConfirmPassword(e.target.value)}
                            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                            placeholder="Re-enter password"
                            minLength={8}
                            required
                          />
                        </div>
                      </div>
                      <button
                        type="submit"
                        disabled={isSubmitting || !isResetConfirmValid}
                        className="electric-cta animate-electric-sheen flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                      >
                        <span>{isSubmitting ? 'Updating Password...' : 'Update Password'}</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                      {isResetMismatch && (
                        <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                          Passwords do not match yet.
                        </p>
                      )}
                      {isResetMatch && (
                        <p className="flex items-center gap-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                          <Check className="h-3.5 w-3.5" /> Passwords match
                        </p>
                      )}
                    </form>
                  </>
                )}
              </div>
            ) : (
              <form onSubmit={handleStudentRegister} className="space-y-2.5">
                {regSuccessMsg && (
                  <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-semibold text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-200">
                    {regSuccessMsg}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2 rounded-2xl bg-slate-100 p-1 dark:bg-[#141821]">
                  <button
                    type="button"
                    onClick={() => setRegRiderType('STUDENT')}
                    className={`rounded-xl px-2.5 py-2 text-[11px] font-extrabold transition cursor-pointer ${
                      regRiderType === 'STUDENT'
                        ? 'bg-white text-[#4F46E5] shadow-xs dark:bg-[#1E2430] dark:text-cyan-300'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Student
                  </button>
                  <button
                    type="button"
                    onClick={() => setRegRiderType('FACULTY')}
                    className={`rounded-xl px-2.5 py-2 text-[11px] font-extrabold transition cursor-pointer ${
                      regRiderType === 'FACULTY'
                        ? 'bg-white text-[#4F46E5] shadow-xs dark:bg-[#1E2430] dark:text-cyan-300'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    Faculty
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      {regRiderType === 'FACULTY' ? 'Faculty ID' : 'Student Roll Number'}
                    </label>
                    <div className="relative mt-1">
                      <input
                        type="text"
                        value={regRoll}
                        onChange={(e) => setRegRoll(e.target.value)}
                        className={`w-full rounded-xl border bg-white pl-3 pr-8 py-2 text-xs font-bold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isRegRollValid ? validBorder : defaultBorder}`}
                        placeholder={regRiderType === 'FACULTY' ? 'Enter your Faculty ID' : 'Enter your Roll Number'}
                        required
                      />
                      {isRegRollValid && <Check aria-hidden="true" className="absolute right-2.5 top-2 h-3.5 w-3.5 text-emerald-500 animate-confirm-pop" />}
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Full Name
                    </label>
                    <div className="relative mt-1">
                      <input
                        type="text"
                        value={regName}
                        onChange={(e) => setRegName(e.target.value)}
                        className={`w-full rounded-xl border bg-white pl-3 pr-8 py-2 text-xs font-semibold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isRegNameValid ? validBorder : defaultBorder}`}
                        placeholder="Your full name"
                        required
                      />
                      {isRegNameValid && <Check aria-hidden="true" className="absolute right-2.5 top-2 h-3.5 w-3.5 text-emerald-500 animate-confirm-pop" />}
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Email (Optional — for password reset)
                    </label>
                    <div className="relative mt-1">
                      <input
                        type="email"
                        value={regEmail}
                        onChange={(e) => setRegEmail(e.target.value)}
                        className={`w-full rounded-xl border bg-white pl-3 pr-8 py-2 text-xs font-semibold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isRegEmailValid ? validBorder : isRegEmailInvalid ? warnBorder : defaultBorder}`}
                        placeholder="name@sreenidhi.edu.in (optional)"
                      />
                      {isRegEmailValid && <Check aria-hidden="true" className="absolute right-2.5 top-2 h-3.5 w-3.5 text-emerald-500 animate-confirm-pop" />}
                    </div>
                    {isRegEmailInvalid && (
                      <p className="mt-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">Enter a valid email address</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Mobile Number (10 digits)
                    </label>
                    <div className="relative mt-1">
                      <input
                        type="tel"
                        value={regPhone}
                        onChange={(e) => setRegPhone(e.target.value)}
                        className={`w-full rounded-xl border bg-white pl-3 pr-8 py-2 text-xs font-mono font-semibold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isRegPhoneValid ? validBorder : isRegPhoneInvalid ? warnBorder : defaultBorder}`}
                        placeholder="9876543210"
                        required
                      />
                      {isRegPhoneValid && <Check aria-hidden="true" className="absolute right-2.5 top-2 h-3.5 w-3.5 text-emerald-500 animate-confirm-pop" />}
                    </div>
                    {isRegPhoneInvalid && (
                      <p className="mt-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">Enter a valid 10-digit Indian mobile</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      {regRiderType === 'FACULTY' ? 'Emergency Contact (Optional)' : 'Parent Mobile (Optional — 10 digits)'}
                    </label>
                    <div className="relative mt-1">
                      <input
                        type="tel"
                        value={regParentPhone}
                        onChange={(e) => setRegParentPhone(e.target.value)}
                        className={`w-full rounded-xl border bg-white pl-3 pr-8 py-2 text-xs font-mono font-semibold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isRegParentValid ? validBorder : isRegParentInvalid ? warnBorder : defaultBorder}`}
                        placeholder="9876543210 (optional)"
                      />
                      {isRegParentValid && <Check aria-hidden="true" className="absolute right-2.5 top-2 h-3.5 w-3.5 text-emerald-500 animate-confirm-pop" />}
                    </div>
                    {isRegParentInvalid && (
                      <p className="mt-0.5 text-[10px] font-semibold text-amber-600 dark:text-amber-400">10-digit number or leave blank</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      {regRiderType === 'FACULTY' ? 'Department / Designation (Optional)' : 'Branch / Year (Optional)'}
                    </label>
                    <input
                      type="text"
                      value={regDepartment}
                      onChange={(e) => setRegDepartment(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                      placeholder={regRiderType === 'FACULTY' ? 'e.g. CSE / Asst. Prof' : 'e.g. II Year - CSE AI'}
                      maxLength={60}
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                    Password (at least 8 characters)
                  </label>
                  <div className="relative mt-1">
                    <input
                      type="password"
                      value={regPassword}
                      onChange={(e) => setRegPassword(e.target.value)}
                      className={`w-full rounded-xl border bg-white pl-3 pr-8 py-2 text-xs font-semibold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isRegPwdValid ? validBorder : regPassword.length > 0 ? warnBorder : defaultBorder}`}
                      placeholder="Create a password"
                      minLength={8}
                      required
                    />
                    {isRegPwdValid && <Check aria-hidden="true" className="absolute right-2.5 top-2 h-3.5 w-3.5 text-emerald-500 animate-confirm-pop" />}
                  </div>
                  {regPassword.length > 0 && (
                    <div className="mt-1.5 flex items-center gap-2">
                      <div className="h-1 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-[#2E3646]">
                        <div
                          className={`h-full transition-all duration-200 ${isRegPwdValid ? 'bg-emerald-500' : 'bg-amber-400'}`}
                          style={{ width: `${Math.min(100, (regPassword.length / 8) * 100)}%` }}
                        />
                      </div>
                      <span className={`text-[10px] font-bold ${isRegPwdValid ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                        {isRegPwdValid ? 'Ready' : `${regPassword.length}/8`}
                      </span>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Bus Route
                    </label>
                    <select
                      aria-label="Bus Route"
                      value={regRouteId}
                      onChange={(e) => {
                        setRegRouteId(e.target.value);
                        setRegPickupStop('');
                      }}
                      className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                      required
                    >
                      {INITIAL_BUS_FLEET.map((bus) => (
                        <option key={bus.routeId} value={bus.routeId}>
                          {bus.routeNumber} ({bus.stops[0]?.shortName || bus.stops[0]?.name} to University Campus)
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Your Stop
                    </label>
                    <select
                      aria-label="Your Stop"
                      value={regPickupStop}
                      onChange={(e) => setRegPickupStop(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                      required
                    >
                      <option value="">Select your stop…</option>
                      {(INITIAL_BUS_FLEET.find((b) => b.routeId === regRouteId) || INITIAL_BUS_FLEET[0]).stops
                        .filter(
                          (s) =>
                            s.areaClusterId !== 'cluster-campus' &&
                            !/suh\s*campus/i.test(s.shortName || s.name)
                        )
                        .map((stop) => {
                        const canonicalVal = stop.name;
                        const label =
                          stop.shortName &&
                          stop.shortName !== stop.name &&
                          !stop.name.toLowerCase().includes(stop.shortName.toLowerCase())
                            ? `${stop.shortName} (${stop.name})`
                            : stop.name;
                        return (
                          <option key={stop.id} value={canonicalVal}>
                            {stop.sequence}. {label}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  A Transport Admin will approve your account before your first sign-in.
                </p>
                <button
                  type="submit"
                  disabled={isSubmitting || !isRegisterFormValid}
                  className="electric-cta animate-electric-sheen flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span>{isSubmitting ? 'Creating Account...' : 'Create Account'}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </form>
            )}
          </div>
        )}

        {selectedRole === 'DRIVER' && !driverForgotMode && (
          <form onSubmit={handleDriverSubmit} className="prismatic-subcard animate-panel-in mt-5 space-y-3 rounded-3xl p-4 sm:p-5">
            {loginSuccessMsg && (
              <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-semibold text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-200">
                {loginSuccessMsg}
              </div>
            )}
            <div className="flex items-center justify-between">
              <span className="text-xs font-extrabold text-slate-900 dark:text-white">
                Driver Sign-In
              </span>
              <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                Bus PIN
              </span>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                Assigned Route
              </label>
              <select
                value={driverRoute}
                onChange={(e) => setDriverRoute(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
              >
                {buses.map((b) => (
                  <option key={b.routeId} value={b.routeId}>
                    {b.routeNumber} ({b.registrationNo}) — {b.driverName}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <div className="flex items-center justify-between">
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Driver PIN (6–12 chars)
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setDriverForgotMode(true);
                    setDriverResetFeedback(null);
                  }}
                  className="text-[11px] font-bold text-[#4F46E5] hover:underline dark:text-[#818CF8] cursor-pointer"
                >
                  Forgot PIN?
                </button>
              </div>
              <div className="relative mt-1">
                <input
                  type="password"
                  maxLength={12}
                  value={driverPin}
                  onChange={(e) => setDriverPin(e.target.value)}
                  className={`w-full rounded-xl border bg-white px-3 py-2.5 text-center text-sm font-mono font-bold tracking-widest text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isDriverPinValid ? validBorder : defaultBorder}`}
                  placeholder="Enter Driver PIN (6–12 chars)"
                  required
                />
                {isDriverPinValid && <Check aria-hidden="true" className="absolute right-3 top-2.5 h-4 w-4 text-emerald-500 animate-confirm-pop" />}
              </div>
            </div>
            {IS_DEMO_MODE && (
              <div className="rounded-xl border border-indigo-100 bg-white/90 p-2.5 text-[11px] text-slate-700 dark:border-white/5 dark:bg-black/20 dark:text-slate-300 space-y-1">
                <div className="flex items-center justify-between">
                  <span>🚍 <b>Route 51 PIN:</b></span>
                  <button
                    type="button"
                    onClick={() => { setDriverRoute('route-51'); setDriverPin('515151'); }}
                    className="text-[#4F46E5] dark:text-indigo-400 font-mono font-bold hover:underline cursor-pointer"
                  >
                    515151 (TS-09-SU-5151)
                  </button>
                </div>
              </div>
            )}
            <button
              type="submit"
              disabled={isSubmitting || !isDriverPinValid}
              className="electric-cta animate-electric-sheen flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              <span>{isSubmitting ? 'Signing In...' : 'Sign In as Driver'}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </form>
        )}

        {selectedRole === 'DRIVER' && driverForgotMode && (
          <div className="prismatic-subcard animate-panel-in mt-5 space-y-3 rounded-3xl p-4 sm:p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-extrabold text-slate-900 dark:text-white">
                Reset Driver PIN via Admin
              </span>
              <button
                type="button"
                onClick={() => {
                  setDriverForgotMode(false);
                  setDriverResetFeedback(null);
                }}
                className="text-[11px] font-bold text-slate-500 hover:text-slate-800 dark:text-slate-400 cursor-pointer"
              >
                Back to Sign-In
              </button>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
              Send a 6-digit reset code to the Transport Admin Portal, then enter the code below to set a new 6-digit Driver PIN.
            </p>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                Assigned Route
              </label>
              <select
                value={driverRoute}
                onChange={(e) => setDriverRoute(e.target.value)}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
              >
                {buses.map((b) => (
                  <option key={b.routeId} value={b.routeId}>
                    {b.routeNumber} ({b.registrationNo}) — {b.driverName}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              disabled={driverResetSending}
              onClick={async () => {
                setDriverResetSending(true);
                setDriverResetFeedback(null);
                const res = await excelService.requestDriverPasswordReset(driverRoute);
                setDriverResetSending(false);
                setDriverResetFeedback({
                  type: res.success ? 'ok' : 'err',
                  text: res.message,
                });
              }}
              className="w-full rounded-xl border border-[#4F46E5]/30 bg-indigo-50 px-3 py-2 text-xs font-bold text-[#4F46E5] transition-colors hover:bg-indigo-100 disabled:opacity-60 dark:border-indigo-500/30 dark:bg-indigo-950/30 dark:text-indigo-300 cursor-pointer"
            >
              {driverResetSending ? 'Sending Reset Code...' : 'Send 6-Digit Code to Admin Portal'}
            </button>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] font-semibold text-slate-600 dark:text-slate-400">
                  6-Digit Code from Admin
                </label>
                <input
                  type="text"
                  maxLength={6}
                  value={driverResetCode}
                  onChange={(e) => setDriverResetCode(e.target.value.trim())}
                  placeholder="6-digit code"
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-center text-xs font-mono font-bold tracking-widest text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold text-slate-600 dark:text-slate-400">
                  New PIN (6–12 chars)
                </label>
                <input
                  type="password"
                  maxLength={12}
                  value={driverNewPin}
                  onChange={(e) => setDriverNewPin(e.target.value.slice(0, 12))}
                  placeholder="New Driver PIN"
                  className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-center text-xs font-mono font-bold tracking-widest text-slate-900 focus:border-[#4F46E5] focus:outline-none dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-white"
                />
              </div>
            </div>
            {driverResetFeedback && (
              <div
                className={`rounded-xl px-3 py-2 text-[11px] font-semibold ${
                  driverResetFeedback.type === 'ok'
                    ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300'
                    : 'bg-rose-50 text-rose-700 dark:bg-rose-950/30 dark:text-rose-300'
                }`}
              >
                {driverResetFeedback.text}
              </div>
            )}
            <button
              type="button"
              disabled={driverResetSending || driverResetCode.length < 6 || driverNewPin.length < 6}
              onClick={async () => {
                setDriverResetSending(true);
                setDriverResetFeedback(null);
                const res = await excelService.confirmDriverPasswordReset(
                  driverRoute,
                  driverResetCode,
                  driverNewPin
                );
                setDriverResetSending(false);
                if (res.success) {
                  setDriverPin(driverNewPin);
                  setDriverForgotMode(false);
                  setDriverResetCode('');
                  setDriverNewPin('');
                  setLoginSuccessMsg('New Driver PIN saved. You can sign in now.');
                } else {
                  setDriverResetFeedback({ type: 'err', text: res.message });
                }
              }}
              className="electric-cta flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
            >
              <span>Save New Driver PIN & Return to Sign-In</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {selectedRole === 'ADMIN' && (
          <form onSubmit={handleAdminSubmit} className="prismatic-subcard animate-panel-in mt-5 space-y-3 rounded-3xl p-4 sm:p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-extrabold text-slate-900 dark:text-white">
                Transport Office Admin
              </span>
              <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                Authorized admin credentials
              </span>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                Admin ID / Email
              </label>
              <div className="relative mt-1">
                <input
                  type="text"
                  value={adminId}
                  onChange={(e) => setAdminId(e.target.value)}
                  className={`w-full rounded-xl border bg-white pl-3 pr-9 py-2.5 text-xs font-bold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${isAdminIdValid ? validBorder : defaultBorder}`}
                  placeholder="Admin ID or official email"
                  required
                />
                {isAdminIdValid && <Check aria-hidden="true" className="absolute right-3 top-2.5 h-4 w-4 text-emerald-500 animate-confirm-pop" />}
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                Admin Password
              </label>
              <div className="relative mt-1">
                <input
                  type={showAdminPassword ? 'text' : 'password'}
                  value={adminPassword}
                  onChange={(e) => setAdminPassword(e.target.value)}
                  className={`w-full rounded-xl border bg-white pl-3 pr-9 py-2.5 text-xs font-semibold text-slate-900 transition-colors focus:outline-none dark:bg-[#1E2430] dark:text-white ${adminPassword.length >= 1 ? validBorder : defaultBorder}`}
                  placeholder="Password"
                  required
                />
                <button
                  type="button"
                  aria-label={showAdminPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowAdminPassword(!showAdminPassword)}
                  className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  {showAdminPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>
            {IS_DEMO_MODE && (
              <div className="rounded-xl border border-indigo-100 bg-white/90 p-2.5 text-[11px] text-slate-700 dark:border-white/5 dark:bg-black/20 dark:text-slate-300 space-y-1">
                <div className="flex items-center justify-between">
                  <span>🏢 <b>Transport Office:</b></span>
                  <button
                    type="button"
                    onClick={() => { setAdminId('admin@sreenidhi.edu.in'); setAdminPassword('admin123'); }}
                    className="text-[#4F46E5] dark:text-indigo-400 font-mono font-bold hover:underline cursor-pointer"
                  >
                    admin@sreenidhi.edu.in / admin123
                  </button>
                </div>
              </div>
            )}
            <button
              type="submit"
              disabled={isSubmitting || !isAdminLoginValid}
              className="electric-cta animate-electric-sheen flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold text-white disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              <span>{isSubmitting ? 'Signing In...' : 'Sign In as Admin'}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </form>
        )}

        {/* Bottom Disclaimer */}
        {isSubmitting && (
          <p className="mt-4 text-center text-[11px] font-semibold text-[#4F46E5] dark:text-cyan-300 animate-pulse">
            Connecting to Sreenidhi Express server (first wake-up on free hosting can take ~30–50s)...
          </p>
        )}
        <p className="mt-6 text-center text-xs font-normal leading-relaxed text-slate-500 dark:text-slate-400">
          By signing in you agree that live bus location is shared only with
          authorized riders, linked parents, and the transport office during an active trip.
        </p>
      </div>
    </div>
  );
};

export const StudentLoginPage = React.memo(StudentLoginPageComponent);
