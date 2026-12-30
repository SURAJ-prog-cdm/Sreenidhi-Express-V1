import React from 'react';

export const SkeletonBlock: React.FC<{ className?: string }> = ({ className = '' }) => (
  <div aria-hidden="true" className={`skeleton-shimmer rounded-xl ${className}`} />
);

export const PortalShellSkeleton: React.FC = () => (
  <div
    role="status"
    aria-live="polite"
    aria-label="Loading live bus portal"
    className="mx-auto w-full max-w-4xl space-y-4 px-3 py-4 sm:px-6 sm:py-6"
  >
    {/* Top Header Bar */}
    <div className="prismatic-card stagger-item flex items-center justify-between gap-3 rounded-3xl p-4" style={{ ['--stagger-i' as string]: 0 }}>
      <div className="flex items-center gap-3">
        <SkeletonBlock className="h-10 w-10 rounded-2xl" />
        <div className="space-y-2">
          <SkeletonBlock className="h-3.5 w-32" />
          <SkeletonBlock className="h-2.5 w-44" />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <SkeletonBlock className="h-8 w-8 rounded-full" />
        <SkeletonBlock className="h-8 w-20 rounded-xl" />
      </div>
    </div>

    {/* Hero Telemetry Card */}
    <div className="prismatic-card stagger-item space-y-4 rounded-3xl p-5" style={{ ['--stagger-i' as string]: 1 }}>
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-2">
          <SkeletonBlock className="h-3 w-24" />
          <SkeletonBlock className="h-7 w-40" />
        </div>
        <SkeletonBlock className="h-8 w-24 rounded-full" />
      </div>
      <div className="grid grid-cols-3 gap-2.5">
        <SkeletonBlock className="h-16 rounded-2xl" />
        <SkeletonBlock className="h-16 rounded-2xl" />
        <SkeletonBlock className="h-16 rounded-2xl" />
      </div>
      <SkeletonBlock className="h-10 w-full rounded-xl" />
    </div>

    {/* Route Corridor Map Placeholder */}
    <div className="prismatic-card stagger-item space-y-3 rounded-3xl p-5" style={{ ['--stagger-i' as string]: 2 }}>
      <div className="flex items-center justify-between">
        <SkeletonBlock className="h-3.5 w-36" />
        <SkeletonBlock className="h-6 w-24 rounded-full" />
      </div>
      <SkeletonBlock className="h-40 w-full rounded-2xl" />
    </div>

    <span className="sr-only">Loading live bus info...</span>
  </div>
);

export const ReportListSkeleton: React.FC<{ rows?: number }> = ({ rows = 4 }) => (
  <div role="status" aria-label="Loading report rows" className="space-y-2.5 py-2">
    {Array.from({ length: rows }).map((_, i) => (
      <div
        key={i}
        className="prismatic-subcard stagger-item flex items-center justify-between gap-3 rounded-2xl p-3"
        style={{ ['--stagger-i' as string]: i }}
      >
        <div className="flex-1 space-y-2">
          <SkeletonBlock className="h-3 w-1/3" />
          <SkeletonBlock className="h-2.5 w-2/3" />
        </div>
        <SkeletonBlock className="h-6 w-16 rounded-full" />
      </div>
    ))}
    <span className="sr-only">Loading report data...</span>
  </div>
);
