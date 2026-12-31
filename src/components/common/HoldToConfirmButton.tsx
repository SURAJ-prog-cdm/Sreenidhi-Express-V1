import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface HoldToConfirmButtonProps {
  onConfirm: () => void | Promise<void>;
  label: string;
  holdingLabel?: string;
  submittingLabel?: string;
  /** @deprecated Kept for caller compatibility; pending state uses submittingLabel until onConfirm resolves. */
  confirmedLabel?: string;
  durationMs?: number;
  disabled?: boolean;
  variant?: 'danger' | 'warning' | 'primary';
  className?: string;
  ariaLabel?: string;
  icon?: React.ReactNode;
}

const VARIANT_CLASSES: Record<'danger' | 'warning' | 'primary', { base: string; fill: string; pending: string }> = {
  danger: {
    base: 'border border-rose-300/80 bg-rose-50 text-rose-700 hover:bg-rose-100/90 dark:border-rose-700/60 dark:bg-rose-950/55 dark:text-rose-200 dark:hover:bg-rose-950/80',
    fill: 'bg-rose-600/95',
    pending: 'border border-slate-300 bg-slate-200 text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200',
  },
  warning: {
    base: 'border border-amber-300/80 bg-amber-50 text-amber-800 hover:bg-amber-100/90 dark:border-amber-700/60 dark:bg-amber-950/55 dark:text-amber-200',
    fill: 'bg-amber-600/95',
    pending: 'border border-slate-300 bg-slate-200 text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200',
  },
  primary: {
    base: 'border border-slate-300/80 bg-slate-100 text-slate-800 hover:bg-slate-200/80 dark:border-white/15 dark:bg-[#1A2130] dark:text-slate-100 dark:hover:bg-white/10',
    fill: 'bg-[#2563EB]',
    pending: 'border border-slate-300 bg-slate-200 text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200',
  },
};

export const HoldToConfirmButton: React.FC<HoldToConfirmButtonProps> = ({
  onConfirm,
  label,
  holdingLabel = 'Keep holding…',
  submittingLabel = 'Working…',
  durationMs = 950,
  disabled = false,
  variant = 'danger',
  className = '',
  ariaLabel,
  icon,
}) => {
  const [phase, setPhase] = useState<'idle' | 'holding' | 'submitting'>('idle');
  const [progress, setProgress] = useState(0);
  const rafRef = useRef<number | null>(null);
  const startRef = useRef<number>(0);
  const firedRef = useRef(false);
  const mountedRef = useRef(true);

  const stopHold = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (!firedRef.current && mountedRef.current) {
      setPhase('idle');
      setProgress(0);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const triggerConfirm = useCallback(() => {
    if (firedRef.current) return;
    firedRef.current = true;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    try {
      navigator.vibrate?.([18, 35, 24]);
    } catch {
      // Haptics unavailable
    }
    setProgress(1);
    setPhase('submitting');
    Promise.resolve()
      .then(() => onConfirm())
      .finally(() => {
        if (!mountedRef.current) return;
        firedRef.current = false;
        setPhase('idle');
        setProgress(0);
      });
  }, [onConfirm]);

  const startHold = useCallback(() => {
    if (disabled || firedRef.current || phase !== 'idle') return;
    try {
      navigator.vibrate?.(10);
    } catch {
      // Haptics unavailable
    }
    setPhase('holding');
    startRef.current = performance.now();

    const tick = (now: number) => {
      const pct = Math.min(1, (now - startRef.current) / durationMs);
      setProgress(pct);
      if (pct >= 1) {
        triggerConfirm();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [disabled, durationMs, phase, triggerConfirm]);

  const colors = VARIANT_CLASSES[variant];
  const isSubmitting = phase === 'submitting';
  const isHolding = phase === 'holding';

  return (
    <button
      type="button"
      disabled={disabled || isSubmitting}
      aria-busy={isSubmitting || undefined}
      aria-label={ariaLabel || `${label} (press and hold)`}
      title="Press and hold to confirm"
      onPointerDown={(e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        startHold();
      }}
      onPointerUp={stopHold}
      onPointerLeave={stopHold}
      onPointerCancel={stopHold}
      onBlur={stopHold}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
          e.preventDefault();
          startHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          stopHold();
        }
      }}
      className={`relative select-none touch-none overflow-hidden rounded-xl font-extrabold transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-rose-500 disabled:opacity-60 cursor-pointer ${
        isSubmitting ? colors.pending : colors.base
      } ${isHolding ? 'scale-[0.985]' : ''} ${className}`}
    >
      {/* Filling progress track */}
      {!isSubmitting && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 origin-left ${colors.fill}`}
          style={{
            transform: `scaleX(${progress})`,
            transition: isHolding ? 'none' : 'transform 160ms ease-out',
          }}
        />
      )}
      <span
        className={`relative z-10 flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors ${
          isHolding && progress > 0.42 ? 'text-white' : ''
        }`}
      >
        {isSubmitting ? (
          <span>{submittingLabel}</span>
        ) : (
          <>
            {icon}
            <span>{isHolding ? holdingLabel : label}</span>
          </>
        )}
      </span>
    </button>
  );
};
