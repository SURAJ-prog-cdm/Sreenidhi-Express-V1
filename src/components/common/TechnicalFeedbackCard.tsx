import React, { useEffect, useState } from 'react';
import { Bug, CheckCircle2, Clock, Send } from 'lucide-react';
import { excelService } from '../../services/excelService';
import { useCommuteSimulation } from '../../context/useCommuteSimulation';

interface TechnicalFeedbackCardProps {
  defaultScreen?: string;
  routeId?: string;
}

export const TechnicalFeedbackCard: React.FC<TechnicalFeedbackCardProps> = ({
  defaultScreen = 'Map & 3D Route View',
  routeId = 'route-51',
}) => {
  const { pushToast } = useCommuteSimulation();
  const [category, setCategory] = useState<'BUG_GLITCH' | 'GPS_ETA' | 'LOGIN_OTP' | 'UI_SUGGESTION'>('BUG_GLITCH');
  const [screen, setScreen] = useState<string>(defaultScreen);
  const [description, setDescription] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [recentReports, setRecentReports] = useState<any[]>([]);

  useEffect(() => {
    let mounted = true;
    void excelService.listTechnicalFeedback().then((rows) => {
      if (mounted && Array.isArray(rows)) setRecentReports(rows.slice(0, 3));
    });
    return () => {
      mounted = false;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (description.trim().length < 5 || isSubmitting) return;
    setIsSubmitting(true);
    const deviceInfo =
      typeof navigator !== 'undefined'
        ? `${navigator.platform || 'Web'} • ${window.innerWidth}x${window.innerHeight}`
        : 'Web';
    const res = await excelService.submitTechnicalFeedback({
      category,
      screen,
      description: description.trim(),
      routeId,
      deviceInfo,
    });
    setIsSubmitting(false);
    if (res.success && res.item) {
      setDescription('');
      setRecentReports((prev) => [res.item, ...prev].slice(0, 3));
      pushToast('success', 'Bug Report Sent', 'Thank you! The app team and Transport Admin have received your technical feedback.');
    } else {
      pushToast('warning', 'Could Not Send Report', res.message || 'Please check your connection and try again.');
    }
  };

  return (
    <div className="prismatic-card rounded-3xl p-5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="rounded-xl bg-rose-50 p-2 text-rose-600 dark:bg-rose-950/50 dark:text-rose-300">
            <Bug className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 dark:text-white">
              Report a Bug / Technical Feedback
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Spotted a glitch, stuck ETA, or check-in issue? Send it directly to the Admin &amp; Tech Team.
            </p>
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="mt-3 space-y-2.5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <select
            aria-label="Issue Type"
            value={category}
            onChange={(e) => setCategory(e.target.value as any)}
            className="rounded-xl border border-slate-200/80 bg-[#F1F5F9] px-3 py-2 text-xs font-semibold text-slate-900 focus:border-slate-900 dark:focus:border-white/40 focus:outline-none dark:border-white/10 dark:bg-[#0B0E14] dark:text-white"
          >
            <option value="BUG_GLITCH">App Glitch / Crash / UI Bug</option>
            <option value="GPS_ETA">Live GPS / ETA / 3D Map Issue</option>
            <option value="LOGIN_OTP">Login / Password Reset Issue</option>
            <option value="UI_SUGGESTION">Check-In / Feature Suggestion</option>
          </select>

          <select
            aria-label="App Screen"
            value={screen}
            onChange={(e) => setScreen(e.target.value)}
            className="rounded-xl border border-slate-200/80 bg-[#F1F5F9] px-3 py-2 text-xs font-semibold text-slate-900 focus:border-slate-900 dark:focus:border-white/40 focus:outline-none dark:border-white/10 dark:bg-[#0B0E14] dark:text-white"
          >
            <option value="Student & Faculty Portal — Help">Student &amp; Faculty Portal — Help</option>
            <option value="Student & Faculty Portal">Student &amp; Faculty Portal</option>
            <option value="Map & 3D Route View">Map &amp; 3D Route View</option>
            <option value="Home & Self Check-In">Home &amp; Self Check-In</option>
            <option value="Live Stop ETA List">Live Stop ETA List</option>
            <option value="Login / Reset Password">Login / Reset Password</option>
            <option value="Driver Console & GPS">Driver Console &amp; GPS</option>
            <option value="Parent Portal">Parent Portal</option>
            <option value="Other">Other</option>
          </select>
        </div>

        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          maxLength={900}
          placeholder="Briefly explain what happened (e.g. ETA didn't update after stop 4, or proximity button didn't auto-check-in)"
          className="w-full rounded-2xl border border-slate-200/80 bg-[#F1F5F9] p-3 text-xs text-slate-900 outline-none focus:border-slate-900 dark:focus:border-white/40 dark:border-white/10 dark:bg-[#0B0E14] dark:text-white"
          required
        />

        <button
          type="submit"
          disabled={isSubmitting || description.trim().length < 5}
          className="electric-cta inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-50 cursor-pointer"
        >
          <Send className="h-3.5 w-3.5" />
          <span>{isSubmitting ? 'Sending...' : 'Submit Bug Report'}</span>
        </button>
      </form>

      {recentReports.length > 0 && (
        <div className="mt-3.5 border-t border-slate-100 pt-3 dark:border-white/10 space-y-1.5">
          <p className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
            Your Recent Reports
          </p>
          {recentReports.map((r) => (
            <div
              key={r.id}
              className="prismatic-subcard flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-[11px]"
            >
              <span className="truncate text-slate-700 dark:text-slate-200">{r.description}</span>
              <span
                className={`inline-flex items-center gap-1 shrink-0 rounded-full px-2 py-0.5 text-[9px] font-extrabold ${
                  r.status === 'RESOLVED'
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                    : r.status === 'IN_PROGRESS'
                      ? 'bg-slate-200/80 text-slate-700 dark:bg-[#1A2130] dark:text-slate-200'
                      : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                }`}
              >
                {r.status === 'RESOLVED' ? <CheckCircle2 className="h-2.5 w-2.5" /> : <Clock className="h-2.5 w-2.5" />}
                {r.status}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
