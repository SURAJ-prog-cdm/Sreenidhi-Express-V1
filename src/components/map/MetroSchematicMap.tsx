import React, { useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, Navigation } from 'lucide-react';
import type { BusVehicle } from '../../types/transit';
import { SREENIDHI_CAMPUS } from '../../data/sreenidhiData';
import {
  buildGoogleMapsRouteUrl,
  haversineMeters,
  projectGpsOntoStops,
} from '../../services/corridorProjection.ts';

export {
  buildGoogleMapsRouteUrl,
  projectGpsOntoStops,
  haversineMeters,
  type GpsProjectionResult,
} from '../../services/corridorProjection.ts';

interface MetroSchematicMapProps {
  activeBus: BusVehicle;
  highlightStopId?: string;
  compact?: boolean;
  className?: string;
}

interface Pt {
  x: number;
  y: number;
}

interface CubicSeg {
  p0: Pt;
  cp1: Pt;
  cp2: Pt;
  p3: Pt;
}

function isMorningShiftIst(): boolean {
  const istHour = new Date(Date.now() + 5.5 * 3600 * 1000).getUTCHours();
  return istHour < 12;
}

function truncateLabel(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function lerpPt(a: Pt, b: Pt, t: number): Pt {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  };
}

function buildSegmentBezier(a: Pt, b: Pt): CubicSeg {
  const midX = (a.x + b.x) / 2;
  return {
    p0: a,
    cp1: { x: midX, y: a.y },
    cp2: { x: midX, y: b.y },
    p3: b,
  };
}

function evalCubicBezier(seg: CubicSeg, t: number): Pt {
  const u = Math.max(0, Math.min(1, t));
  const mt = 1 - u;
  const mt2 = mt * mt;
  const u2 = u * u;
  return {
    x: mt2 * mt * seg.p0.x + 3 * mt2 * u * seg.cp1.x + 3 * mt * u2 * seg.cp2.x + u2 * u * seg.p3.x,
    y: mt2 * mt * seg.p0.y + 3 * mt2 * u * seg.cp1.y + 3 * mt * u2 * seg.cp2.y + u2 * u * seg.p3.y,
  };
}

function splitCubicPrefix(seg: CubicSeg, t: number): CubicSeg {
  const u = Math.max(0, Math.min(1, t));
  const q0 = lerpPt(seg.p0, seg.cp1, u);
  const q1 = lerpPt(seg.cp1, seg.cp2, u);
  const q2 = lerpPt(seg.cp2, seg.p3, u);
  const r0 = lerpPt(q0, q1, u);
  const r1 = lerpPt(q1, q2, u);
  const s = lerpPt(r0, r1, u);
  return { p0: seg.p0, cp1: q0, cp2: r0, p3: s };
}

const MetroSchematicMapComponent: React.FC<MetroSchematicMapProps> = ({
  activeBus,
  highlightStopId,
  compact = false,
  className = '',
}) => {
  const stops = activeBus.stops && activeBus.stops.length > 0 ? activeBus.stops : [];
  const gradientId = useId().replace(/:/g, '');
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const userScrolledAtRef = useRef<number>(0);
  const isProgrammaticScrollRef = useRef<boolean>(false);
  const didInitialCenterRef = useRef<boolean>(false);
  const lastRouteIdRef = useRef<string>(activeBus.routeId);
  const [hasOverflow, setHasOverflow] = useState<boolean>(stops.length > 5);
  const [mapMode, setMapMode] = useState<'3D' | '2D'>('3D');

  const resolvedHighlightStop =
    stops.find(
      (s) =>
        s.id === highlightStopId ||
        s.name === highlightStopId ||
        s.shortName === highlightStopId
    ) || stops[0];
  const targetHighlightStopId = resolvedHighlightStop?.id || '';

  const fallbackIdx = Math.min(
    Math.max(activeBus.currentStopIndex ?? 0, 0),
    Math.max(stops.length - 1, 0)
  );
  const projection = projectGpsOntoStops(
    activeBus.currentLat,
    activeBus.currentLng,
    stops,
    fallbackIdx,
    activeBus.segmentProgress ?? 0
  );

  const isTripIdle =
    activeBus.status !== 'ON_ROUTE' &&
    activeBus.status !== 'BREAKDOWN_RESCUE_ACTIVE' &&
    activeBus.status !== 'REROUTED_SKIP_AREA';
  const hasLiveGps = projection.isGpsProjected && !isTripIdle;
  const isOffRoute = hasLiveGps && projection.offRouteMeters > 400;

  const nextStop = isTripIdle
    ? stops[0]
    : (stops[Math.min(projection.segmentIndex + 1, Math.max(stops.length - 1, 0))] || stops[0]);

  const speedRounded = isTripIdle ? 0 : Math.round(activeBus.speedKmh || 0);
  const routeCodeMatch = activeBus.routeNumber.match(/\d+/);
  const routeShortCode = routeCodeMatch ? `R${routeCodeMatch[0]}` : activeBus.routeNumber.slice(0, 5);
  const morningShift =
    stops[0]?.areaClusterId === 'cluster-campus' || /suh\s*campus/i.test(stops[0]?.shortName || stops[0]?.name || '')
      ? false
      : stops.length > 1 && (stops[stops.length - 1]?.areaClusterId === 'cluster-campus' || /suh\s*campus/i.test(stops[stops.length - 1]?.shortName || stops[stops.length - 1]?.name || ''))
        ? true
        : isMorningShiftIst();

  // Compute remaining distance to highlighted stop ONLY while trip is active (never stuck after trip ends)
  let distanceToHighlightText = '';
  if (
    !isTripIdle &&
    resolvedHighlightStop &&
    Number.isFinite(activeBus.currentLat) &&
    Number.isFinite(activeBus.currentLng) &&
    (Math.abs(activeBus.currentLat) > 0.0001 || Math.abs(activeBus.currentLng) > 0.0001)
  ) {
    const meters = haversineMeters(
      activeBus.currentLat,
      activeBus.currentLng,
      resolvedHighlightStop.lat,
      resolvedHighlightStop.lng
    );
    distanceToHighlightText =
      meters < 1000
        ? `${Math.round(meters)} m to ${resolvedHighlightStop.shortName || resolvedHighlightStop.name}`
        : `${(meters / 1000).toFixed(1)} km to ${resolvedHighlightStop.shortName || resolvedHighlightStop.name}`;
  } else if (isTripIdle && stops.length > 0) {
    distanceToHighlightText = `Waiting at ${stops[0]?.shortName || stops[0]?.name}`;
  }

  // Free multi-stop Google Maps Directions URL (/maps/dir/?api=1)
  const fallbackLat =
    Number.isFinite(activeBus.currentLat) && Math.abs(activeBus.currentLat) > 0.0001
      ? activeBus.currentLat
      : SREENIDHI_CAMPUS.lat;
  const fallbackLng =
    Number.isFinite(activeBus.currentLng) && Math.abs(activeBus.currentLng) > 0.0001
      ? activeBus.currentLng
      : SREENIDHI_CAMPUS.lng;
  const nextStopIndex = projection.segmentProgress > 0.1
    ? Math.min(Math.max(stops.length - 1, 0), projection.segmentIndex + 1)
    : Math.max(0, projection.segmentIndex);
  const urlStops = stops.some((s) => !s.isBypassed) ? stops.filter((s) => !s.isBypassed) : stops;
  let urlStartIndex = Math.max(0, urlStops.length - 1);
  for (let i = nextStopIndex; i < stops.length; i++) {
    const foundIdx = urlStops.findIndex((s) => s.id === stops[i].id);
    if (foundIdx >= 0) {
      urlStartIndex = foundIdx;
      break;
    }
  }
  const googleMapsRouteUrl = buildGoogleMapsRouteUrl(urlStops, {
    livePosition: hasLiveGps ? { lat: activeBus.currentLat, lng: activeBus.currentLng } : null,
    startFromStopIndex: hasLiveGps ? urlStartIndex : undefined,
    lat: fallbackLat,
    lng: fallbackLng,
  });

  // Render all stops across the full scrollable curved corridor (no 4-stop crop in compact mode)
  const viewWidth = Math.max(760, 112 + Math.max(stops.length - 1, 1) * 88);
  const viewHeight = compact ? 214 : 224;
  const svgMinWidthPx = Math.max(660, stops.length >= 12 ? 920 : stops.length * 68);

  const padX = 56;
  const metroStations = stops.map((stop, i, arr) => {
    const total = Math.max(arr.length - 1, 1);
    const x =
      arr.length === 1
        ? Math.round(viewWidth / 2)
        : Math.round(padX + (i / total) * (viewWidth - padX * 2));

    const isCampus = stop.areaClusterId === 'cluster-campus';
    const isTerminus = isCampus || i === stops.length - 1;
    // Lower nodes stay around 120–132 with +27px below-curve label clearance so the bus pin never covers stop names
    const y = isTerminus
      ? 104
      : i % 2 === 0
        ? i % 4 === 0
          ? 130
          : 118
        : i % 4 === 1
          ? 76
          : 88;

    const isUpper = !isTerminus && i % 2 === 1;
    const isInterchange = Boolean(stop.metroInterchange);
    const isBypassed = Boolean(stop.isBypassed);

    return {
      id: stop.id,
      globalIdx: i,
      name: truncateLabel(stop.shortName || stop.name, 18),
      subtitle:
        isCampus
          ? 'University Campus'
          : typeof stop.metroInterchange === 'object'
            ? truncateLabel(stop.metroInterchange.stationName, 20)
            : morningShift
              ? stop.scheduledMorningTime
              : stop.scheduledEveningTime,
      x,
      y,
      isUpper,
      isInterchange,
      isTerminus,
      isBypassed,
    };
  });

  // Compute smooth cubic Bézier segments connecting consecutive stations
  const bezierSegments: CubicSeg[] = [];
  for (let i = 0; i < metroStations.length - 1; i++) {
    bezierSegments.push(buildSegmentBezier(metroStations[i], metroStations[i + 1]));
  }

  const fullTrackPathD =
    metroStations.length > 0
      ? [
          `M ${metroStations[0].x} ${metroStations[0].y}`,
          ...bezierSegments.map(
            (s) =>
              `C ${s.cp1.x.toFixed(1)} ${s.cp1.y.toFixed(1)}, ${s.cp2.x.toFixed(1)} ${s.cp2.y.toFixed(1)}, ${s.p3.x.toFixed(1)} ${s.p3.y.toFixed(1)}`
          ),
        ].join(' ')
      : '';

  const localSegIdx = isTripIdle
    ? 0
    : Math.min(
        Math.max(projection.segmentIndex, 0),
        Math.max(metroStations.length - 1, 0)
      );
  const segProg = isTripIdle
    ? 0
    : localSegIdx < bezierSegments.length
      ? projection.segmentProgress
      : 1;

  // Evaluate exact bus point on the curved Bézier segment at t = segProg
  const busPt: Pt = (() => {
    if (metroStations.length === 0) return { x: viewWidth / 2, y: viewHeight / 2 };
    if (localSegIdx < bezierSegments.length) {
      return evalCubicBezier(bezierSegments[localSegIdx], segProg);
    }
    const last = metroStations[metroStations.length - 1];
    return { x: last.x, y: last.y };
  })();

  const atFinalTerminus =
    !isTripIdle &&
    metroStations.length >= 2 &&
    (projection.segmentIndex >= metroStations.length - 1 ||
      (localSegIdx >= metroStations.length - 2 && segProg >= 0.92));
  const activeStationIdx = isTripIdle
    ? 0
    : atFinalTerminus
      ? metroStations.length - 1
      : localSegIdx;

  // Build exact curved passed track path from start of route up to (busPt.x, busPt.y)
  const passedTrackPathD = (() => {
    if (metroStations.length === 0) return '';
    const parts: string[] = [`M ${metroStations[0].x} ${metroStations[0].y}`];
    for (let i = 0; i < localSegIdx && i < bezierSegments.length; i++) {
      const s = bezierSegments[i];
      parts.push(
        `C ${s.cp1.x.toFixed(1)} ${s.cp1.y.toFixed(1)}, ${s.cp2.x.toFixed(1)} ${s.cp2.y.toFixed(1)}, ${s.p3.x.toFixed(1)} ${s.p3.y.toFixed(1)}`
      );
    }
    if (localSegIdx < bezierSegments.length && segProg > 0.005) {
      const partial = splitCubicPrefix(bezierSegments[localSegIdx], segProg);
      parts.push(
        `C ${partial.cp1.x.toFixed(1)} ${partial.cp1.y.toFixed(1)}, ${partial.cp2.x.toFixed(1)} ${partial.cp2.y.toFixed(1)}, ${partial.p3.x.toFixed(1)} ${partial.p3.y.toFixed(1)}`
      );
    }
    return parts.join(' ');
  })();

  // Clamp bus pin icon and speed callout inside SVG safe bounds
  const busX = Math.max(18, Math.min(viewWidth - 18, busPt.x));
  const busY = Math.max(36, Math.min(viewHeight - 28, busPt.y));
  const pillCenterX = Math.max(44, Math.min(viewWidth - 44, busPt.x));
  const pillY = Math.max(22, busY - 26);

  // Measure horizontal overflow dynamically for responsive scroll hint visibility
  useEffect(() => {
    const checkOverflow = () => {
      const el = scrollContainerRef.current;
      if (!el) return;
      setHasOverflow(el.scrollWidth > el.clientWidth + 4);
    };
    checkOverflow();
    if (typeof ResizeObserver !== 'undefined' && scrollContainerRef.current) {
      const ro = new ResizeObserver(checkOverflow);
      ro.observe(scrollContainerRef.current);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', checkOverflow);
    return () => window.removeEventListener('resize', checkOverflow);
  }, [stops.length, viewWidth]);

  // Keep latest busX/viewWidth in refs so auto-centering fires cleanly on mount, route change, and stop changes
  // without snapping back if the user has manually scrolled within the last 4 seconds
  const scrollTargetRef = useRef({ busX, viewWidth });
  scrollTargetRef.current = { busX, viewWidth };

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const routeChanged = lastRouteIdRef.current !== activeBus.routeId;
    if (routeChanged) {
      lastRouteIdRef.current = activeBus.routeId;
      userScrolledAtRef.current = 0;
    }

    const recentlyScrolledByUser =
      didInitialCenterRef.current && Date.now() - userScrolledAtRef.current < 4000;
    if (recentlyScrolledByUser) return;

    let clearTimer: number | undefined;
    const rafId = window.requestAnimationFrame(() => {
      const el = scrollContainerRef.current;
      if (!el) return;
      const { busX: currentBusX, viewWidth: currentSvgWidth } = scrollTargetRef.current;
      if (el.scrollWidth <= el.clientWidth + 4 || currentSvgWidth <= 0) {
        didInitialCenterRef.current = true;
        return;
      }
      const targetPx = (currentBusX / currentSvgWidth) * el.scrollWidth - el.clientWidth / 2;
      const clampedLeft = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, targetPx));
      isProgrammaticScrollRef.current = true;
      el.scrollTo({
        left: clampedLeft,
        behavior: didInitialCenterRef.current ? 'smooth' : 'auto',
      });
      didInitialCenterRef.current = true;
      clearTimer = window.setTimeout(() => {
        isProgrammaticScrollRef.current = false;
      }, 750);
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      if (clearTimer !== undefined) window.clearTimeout(clearTimer);
    };
  }, [activeBus.routeId, activeBus.currentStopIndex, projection.segmentIndex, stops.length]);

  const markUserInteraction = () => {
    if (!isProgrammaticScrollRef.current) {
      userScrolledAtRef.current = Date.now();
    }
  };

  return (
    <div
      className={`flex flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-white/95 dark:border-[#2E3646] dark:bg-[#1E2430]/95 ${className}`}
    >
      {/* Top External HUD Bar (Never overlaps schematic track) */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 bg-[#F7F9FF] px-3.5 py-2.5 text-[11px] dark:border-[#2E3646] dark:bg-[#141821]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${
              !hasLiveGps
                ? 'bg-slate-400'
                : isOffRoute
                  ? 'bg-amber-500 animate-pulse'
                  : 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.75)] animate-pulse'
            }`}
          />
          <span className="font-extrabold text-slate-900 dark:text-white whitespace-nowrap">
            {activeBus.routeNumber}
          </span>
          <span className="text-slate-300 dark:text-slate-600">•</span>
          <span className="font-mono font-bold text-[#4F46E5] dark:text-cyan-300 whitespace-nowrap">
            {speedRounded} km/h
          </span>
          {nextStop && (
            <>
              <span className="text-slate-300 dark:text-slate-600">•</span>
              <span className="truncate font-semibold text-slate-700 dark:text-slate-200">
                Next: <b className="text-slate-900 dark:text-white">{nextStop.shortName || nextStop.name}</b>
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div className="inline-flex rounded-full border border-slate-200/90 bg-white/90 p-0.5 text-[10px] font-extrabold dark:border-[#2E3646] dark:bg-[#1E2430]">
            <button
              type="button"
              onClick={() => setMapMode('3D')}
              className={`rounded-full px-2 py-0.5 transition cursor-pointer ${
                mapMode === '3D'
                  ? 'bg-gradient-to-r from-[#4F46E5] to-[#06B6D4] text-white shadow-2xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              3D Map
            </button>
            <button
              type="button"
              onClick={() => setMapMode('2D')}
              className={`rounded-full px-2 py-0.5 transition cursor-pointer ${
                mapMode === '2D'
                  ? 'bg-gradient-to-r from-[#4F46E5] to-[#06B6D4] text-white shadow-2xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              2D
            </button>
          </div>

          <span
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-extrabold shrink-0 ${
              !hasLiveGps
                ? 'bg-slate-200/90 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                : activeBus.isBackupGps
                  ? 'bg-cyan-100 text-cyan-800 dark:bg-cyan-950/70 dark:text-cyan-300'
                  : isOffRoute
                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
                    : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
            }`}
          >
            {!hasLiveGps
              ? isTripIdle ? 'Not Started' : 'Scheduled'
              : activeBus.isBackupGps
                ? 'Backup Rider GPS'
                : isOffRoute
                  ? `Detour / Off-Route (+${projection.offRouteMeters}m)`
                  : 'Live GPS'}
          </span>
        </div>
      </div>

      {/* Unified Curved Scrollable Metro & Isometric 3D Corridor Stage */}
      <div
        className={`${
          mapMode === '3D'
            ? 'bg-gradient-to-b from-[#EEF2FF] via-[#F1F5F9] to-[#E2E8F0] dark:from-[#0F172A] dark:via-[#141A29] dark:to-[#1E293B]'
            : 'bg-[#F7F9FF]/75 dark:bg-[#161B26]'
        } ${compact ? 'px-2 py-2' : 'px-2.5 py-2.5 sm:p-3.5'}`}
      >
        {(hasOverflow || stops.length > 5) && (
          <div className={`mb-1 flex items-center justify-center ${hasOverflow ? '' : 'sm:hidden'}`}>
            <span className="rounded-full bg-white/85 px-2.5 py-0.5 text-[10px] font-bold text-[#4F46E5] shadow-2xs dark:bg-indigo-950/60 dark:text-cyan-300">
              ← Swipe / Scroll {mapMode === '3D' ? '3D corridor' : 'route'} →
            </span>
          </div>
        )}

        <div
          ref={scrollContainerRef}
          onScroll={markUserInteraction}
          onPointerDown={markUserInteraction}
          onTouchStart={markUserInteraction}
          className="w-full overflow-x-auto overscroll-x-contain touch-pan-x pb-1"
        >
          {stops.length === 0 ? (
            <p className="py-6 text-center text-xs italic text-slate-500 dark:text-slate-400">
              No corridor stops configured for this route.
            </p>
          ) : (
            <svg
              viewBox={`0 0 ${viewWidth} ${viewHeight}`}
              className={`w-full select-none ${compact ? 'max-h-[192px]' : 'max-h-[250px]'}`}
              style={{ minWidth: `${svgMinWidthPx}px` }}
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <defs>
                <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#4F46E5" />
                  <stop offset="100%" stopColor="#06B6D4" />
                </linearGradient>
                <linearGradient id={`${gradientId}-asphalt`} x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stopColor="#475569" />
                  <stop offset="100%" stopColor="#1E293B" />
                </linearGradient>
                <filter id={`${gradientId}-glow`} x="-15%" y="-15%" width="130%" height="130%">
                  <feGaussianBlur stdDeviation="3" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>

              {/* 3D Map Mode Environment Layer: Isometric City Blocks, Green Parks & Elevated Highway Deck */}
              {mapMode === '3D' && (
                <g opacity="0.9">
                  {/* Subtle perspective isometric ground grid lines */}
                  {Array.from({ length: Math.ceil(viewWidth / 80) + 1 }).map((_, gi) => {
                    const gx = gi * 80;
                    return (
                      <g key={`grid-${gi}`} opacity="0.22">
                        <line x1={gx} y1="0" x2={gx - 36} y2={viewHeight} stroke="#94A3B8" strokeWidth="0.7" />
                      </g>
                    );
                  })}
                  <line x1="0" y1={viewHeight * 0.28} x2={viewWidth} y2={viewHeight * 0.28} stroke="#94A3B8" strokeOpacity="0.2" strokeWidth="0.7" />
                  <line x1="0" y1={viewHeight * 0.72} x2={viewWidth} y2={viewHeight * 0.72} stroke="#94A3B8" strokeOpacity="0.2" strokeWidth="0.7" />

                  {/* Stylized 3D isometric city blocks & green campus/park trees beside road */}
                  {metroStations.map((st, bi) => {
                    const bx = st.x + (bi % 2 === 0 ? -34 : 26);
                    const by = st.isUpper ? st.y + 42 : st.y - 52;
                    const bh = 16 + ((bi * 7) % 14);
                    const bw = 20 + ((bi * 5) % 8);
                    const treeX = st.x + (bi % 2 === 0 ? 32 : -34);
                    const treeY = st.isUpper ? st.y + 34 : st.y - 42;
                    return (
                      <g key={`env-${st.id}`}>
                        {/* 3D isometric building block (top + left + front extruded faces) */}
                        <g transform={`translate(${bx}, ${by})`} opacity="0.65">
                          <polygon
                            points={`0,${-bh} ${bw / 2},${-bh - 6} ${bw},${-bh} ${bw / 2},${-bh + 6}`}
                            fill="#FFFFFF"
                            stroke="#CBD5E1"
                            strokeWidth="0.7"
                            className="dark:fill-[#334155] dark:stroke-[#475569]"
                          />
                          <polygon
                            points={`0,${-bh} ${bw / 2},${-bh + 6} ${bw / 2},4 0,-2`}
                            fill="#E2E8F0"
                            className="dark:fill-[#1E293B]"
                          />
                          <polygon
                            points={`${bw / 2},${-bh + 6} ${bw},${-bh} ${bw},-2 ${bw / 2},4`}
                            fill="#CBD5E1"
                            className="dark:fill-[#0F172A]"
                          />
                        </g>
                        {/* 3D park circle & tree */}
                        <g transform={`translate(${treeX}, ${treeY})`} opacity="0.78">
                          <ellipse cx="1" cy="5" rx="7" ry="3.5" fill="#10B981" fillOpacity="0.22" />
                          <circle cx="0" cy="-1" r="5.5" fill="#22C55E" />
                          <circle cx="-1.5" cy="-2.5" r="2.8" fill="#86EFAC" fillOpacity="0.6" />
                        </g>
                      </g>
                    );
                  })}
                </g>
              )}

              {/* Outer Road Shadow / Curb Backing */}
              {fullTrackPathD && (
                <path
                  d={fullTrackPathD}
                  stroke={mapMode === '3D' ? '#0F172A' : '#E2E8F0'}
                  strokeOpacity={mapMode === '3D' ? 0.16 : 1}
                  strokeWidth={mapMode === '3D' ? 26 : 12}
                  transform={mapMode === '3D' ? 'translate(0, 5)' : undefined}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className={mapMode === '3D' ? '' : 'dark:stroke-[#374151]'}
                />
              )}

              {/* Road Deck (3D Multi-Lane Asphalt Road vs 2D Corridor Track) */}
              {fullTrackPathD && (
                <path
                  d={fullTrackPathD}
                  stroke={mapMode === '3D' ? `url(#${gradientId}-asphalt)` : '#94A3B8'}
                  strokeOpacity={mapMode === '3D' ? 0.96 : 0.45}
                  strokeWidth={mapMode === '3D' ? 20 : 6.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className={mapMode === '3D' ? '' : 'dark:stroke-[#64748B]'}
                />
              )}

              {/* 3D Road Shoulder & Center Dashed Lane Striping */}
              {mapMode === '3D' && fullTrackPathD && (
                <>
                  <path
                    d={fullTrackPathD}
                    stroke="#E2E8F0"
                    strokeOpacity="0.35"
                    strokeWidth="21"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    fill="none"
                    style={{ maskImage: 'none', opacity: 0.14 }}
                  />
                  <path
                    d={fullTrackPathD}
                    stroke="#F8FAFC"
                    strokeOpacity="0.45"
                    strokeWidth="1.6"
                    strokeDasharray="7 7"
                    strokeLinecap="round"
                    fill="none"
                  />
                </>
              )}

              {/* Passed Curved Track Up To Live GPS Position (Glowing Cyan -> Indigo Ribbon) */}
              {passedTrackPathD && (
                <>
                  {mapMode === '3D' && (
                    <path
                      d={passedTrackPathD}
                      stroke="#06B6D4"
                      strokeOpacity="0.35"
                      strokeWidth="14"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      filter={`url(#${gradientId}-glow)`}
                    />
                  )}
                  <path
                    d={passedTrackPathD}
                    stroke={`url(#${gradientId})`}
                    strokeWidth={mapMode === '3D' ? 6.5 : 7}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="transition-all duration-700 ease-out"
                  />
                </>
              )}

              {/* Flyover Bypass Arc Indicator */}
              {activeBus.flyoverBypassActive && metroStations.length >= 3 && (
                <path
                  d={`M ${metroStations[0].x} ${metroStations[0].y - 14} Q ${(metroStations[0].x + metroStations[Math.min(2, metroStations.length - 1)].x) / 2} 18 ${metroStations[Math.min(2, metroStations.length - 1)].x} ${metroStations[Math.min(2, metroStations.length - 1)].y - 14}`}
                  stroke="#4F46E5"
                  strokeWidth="3"
                  strokeDasharray="4 4"
                  fill="none"
                />
              )}

              {/* Station Nodes & Alternating Labels (+8px lower label clearance against bus pin) */}
              {metroStations.map((st) => {
                const isPassed =
                  !isTripIdle &&
                  (st.globalIdx < activeStationIdx ||
                    (st.globalIdx === activeStationIdx && !atFinalTerminus && segProg > 0.15));
                const isCurrent = isTripIdle
                  ? st.globalIdx === 0
                  : st.globalIdx === activeStationIdx && (atFinalTerminus || segProg <= 0.15);
                const isHighlighted = st.id === targetHighlightStopId;
                const isBypassed = st.isBypassed;

                const nameY = st.isUpper ? st.y - 16 : st.y + 27;
                const subY = st.isUpper ? st.y - 27 : st.y + 38;
                const tagY = st.isUpper ? st.y - 44 : st.y + 48;

                return (
                  <g key={st.id} opacity={isBypassed ? 0.45 : 1}>
                    {st.isTerminus ? (
                      <g transform={`translate(${st.x}, ${st.y})`}>
                        <line
                          x1="0"
                          y1="-12"
                          x2="0"
                          y2="12"
                          stroke="#4F46E5"
                          strokeWidth="4"
                          className="dark:stroke-[#818CF8]"
                        />
                        <rect
                          x="-6"
                          y="-6"
                          width="12"
                          height="12"
                          rx="3"
                          fill="#4F46E5"
                          stroke="#FFFFFF"
                          strokeWidth="2.5"
                          className="dark:fill-[#818CF8]"
                        />
                      </g>
                    ) : st.isInterchange ? (
                      <g transform={`translate(${st.x}, ${st.y})`}>
                        <circle
                          cx="0"
                          cy="0"
                          r="9"
                          fill="#FFFFFF"
                          stroke={isBypassed ? '#9CA3AF' : isCurrent ? '#06B6D4' : isPassed ? '#4F46E5' : '#94A3B8'}
                          strokeWidth="3.5"
                          strokeDasharray={isBypassed ? '3 2' : undefined}
                          className="dark:fill-[#1E2430]"
                        />
                        <circle
                          cx="0"
                          cy="0"
                          r="3.8"
                          fill={isBypassed ? '#9CA3AF' : isCurrent ? '#06B6D4' : isPassed ? '#4F46E5' : '#94A3B8'}
                          className="dark:fill-[#38BDF8]"
                        />
                      </g>
                    ) : (
                      <circle
                        cx={st.x}
                        cy={st.y}
                        r="6"
                        fill="#FFFFFF"
                        stroke={isBypassed ? '#9CA3AF' : isCurrent ? '#06B6D4' : isPassed ? '#4F46E5' : '#64748B'}
                        strokeWidth="2.5"
                        strokeDasharray={isBypassed ? '2 2' : undefined}
                        className="dark:fill-[#1E2430]"
                      />
                    )}

                    {/* YOUR STOP Highlight Halo & Pill */}
                    {isHighlighted && !isBypassed && (
                      <g>
                        <circle
                          cx={st.x}
                          cy={st.y}
                          r="14"
                          fill="none"
                          stroke="#E65100"
                          strokeWidth="2"
                          strokeDasharray="3 3"
                        />
                        <g transform={`translate(${Math.max(28, Math.min(viewWidth - 28, st.x))}, ${st.isUpper ? Math.max(12, tagY) : Math.min(viewHeight - 14, tagY + 4)})`}>
                          <rect x="-25" y="-5" width="50" height="13" rx="4" fill="#E65100" />
                          <text
                            x="0"
                            y="4"
                            fill="#FFFFFF"
                            fontSize="7.5"
                            fontWeight="800"
                            textAnchor="middle"
                            fontFamily="system-ui"
                          >
                            YOUR STOP
                          </text>
                        </g>
                      </g>
                    )}

                    {/* BYPASSED Badge */}
                    {isBypassed && (
                      <g transform={`translate(${Math.max(24, Math.min(viewWidth - 24, st.x))}, ${st.isUpper ? Math.max(12, tagY) : Math.min(viewHeight - 14, tagY + 4)})`}>
                        <rect x="-21" y="-5" width="42" height="11" rx="3" fill="#6B7280" opacity="0.92" />
                        <text
                          x="0"
                          y="3"
                          fill="#FFFFFF"
                          fontSize="6.5"
                          fontWeight="800"
                          textAnchor="middle"
                          fontFamily="system-ui"
                        >
                          BYPASSED
                        </text>
                      </g>
                    )}

                    {/* Stop Name */}
                    <text
                      x={Math.max(34, Math.min(viewWidth - 34, st.x))}
                      y={nameY}
                      textAnchor="middle"
                      fill="#111827"
                      fontSize="10"
                      fontWeight="800"
                      fontFamily="system-ui"
                      className={isBypassed ? 'line-through fill-slate-400 dark:fill-slate-500' : 'dark:fill-white'}
                    >
                      {st.name}
                    </text>

                    {/* Scheduled Time / Metro Subtitle */}
                    <text
                      x={Math.max(34, Math.min(viewWidth - 34, st.x))}
                      y={subY}
                      textAnchor="middle"
                      fill="#64748B"
                      fontSize="7.8"
                      fontWeight="600"
                      fontFamily="system-ui"
                      className="dark:fill-[#9CA3AF]"
                    >
                      {st.subtitle}
                    </text>

                    {/* Metro Tag when not covered by YOUR STOP or BYPASSED badge */}
                    {st.isInterchange && !isBypassed && !isHighlighted && (
                      <g transform={`translate(${Math.max(20, Math.min(viewWidth - 20, st.x))}, ${st.isUpper ? Math.max(11, tagY) : Math.min(viewHeight - 12, tagY + 3)})`}>
                        <rect x="-15" y="-4" width="30" height="9.5" rx="2.5" fill="#E0F2FE" className="dark:fill-sky-950" />
                        <text
                          x="0"
                          y="3"
                          textAnchor="middle"
                          fill="#0369A1"
                          fontSize="6.5"
                          fontWeight="800"
                          fontFamily="system-ui"
                          className="dark:fill-sky-300"
                        >
                          METRO
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {/* Clamped 3D Telemetry Callout Pill Above Live Bus */}
              <g
                className="transition-all duration-700 ease-out"
                style={{ transform: `translate(${pillCenterX.toFixed(1)}px, ${(pillY - (mapMode === '3D' ? 6 : 0)).toFixed(1)}px)` }}
              >
                <rect
                  x="-40"
                  y="-13"
                  width="80"
                  height="17"
                  rx="8.5"
                  fill={mapMode === '3D' ? '#0F172A' : `url(#${gradientId})`}
                  stroke="#FFFFFF"
                  strokeWidth="1.2"
                />
                <text
                  x="0"
                  y="-1.5"
                  fill="#FFFFFF"
                  fontSize="7.4"
                  fontWeight="800"
                  textAnchor="middle"
                  fontFamily="system-ui"
                >
                  {routeShortCode} • {isTripIdle ? 'Parked' : `${speedRounded} km/h`}
                </text>
              </g>

              {/* Smoothly Gliding 3D Model Bus (or 2D Pin) Strictly On the Curved Corridor */}
              <g
                className="transition-all duration-700 ease-out"
                style={{ transform: `translate(${busX.toFixed(1)}px, ${busY.toFixed(1)}px)` }}
              >
                {/* Live cyan GPS pulse halo */}
                {hasLiveGps ? (
                  <>
                    <circle cx="0" cy="0" r={mapMode === '3D' ? 22 : 15} fill="#06B6D4" opacity="0.24" className="animate-ping" />
                    <ellipse cx="0" cy="2" rx="18" ry="10" fill="none" stroke="#38BDF8" strokeOpacity="0.65" strokeWidth="1.5" />
                  </>
                ) : (
                  <ellipse cx="0" cy="2" rx="14" ry="8" fill="#4F46E5" fillOpacity="0.18" />
                )}

                {mapMode === '3D' ? (
                  /* Isometric 3D Model College Shuttle Bus (White / Indigo / Amber Livery + Windscreen + Headlights) */
                  <g transform="translate(0, -3)">
                    {/* Ground Drop Shadow */}
                    <ellipse cx="0" cy="8.5" rx="16" ry="5.5" fill="#0F172A" fillOpacity="0.38" />
                    {/* Wheels */}
                    <ellipse cx="-9" cy="6.5" rx="2.7" ry="2.2" fill="#0F172A" />
                    <ellipse cx="7" cy="6.5" rx="2.7" ry="2.2" fill="#0F172A" />
                    {/* Side Body (Light Grey/White Isometric Extrusion) */}
                    <path d="M-15,-4 L9,-9 L15,-5 L15,4 L-9,7 L-15,4 Z" fill="#F8FAFC" stroke="#312E81" strokeWidth="1.1" />
                    {/* Indigo Express Stripe along side */}
                    <path d="M-15,1 L7,-3 L7,-0.5 L-15,3.2 Z" fill="#4F46E5" />
                    {/* Amber Safety Stripe */}
                    <path d="M-15,3.2 L7,-0.5 L7,1 L-15,4.3 Z" fill="#F59E0B" />
                    {/* Side Passenger Windows */}
                    <polygon points="-13,-3.2 -8,-4.3 -8,-1.5 -13,-0.5" fill="#38BDF8" fillOpacity="0.85" />
                    <polygon points="-6.5,-4.6 -1,-5.8 -1,-2.8 -6.5,-1.8" fill="#38BDF8" fillOpacity="0.85" />
                    <polygon points="0.5,-6 5.5,-7 5.5,-4 0.5,-3" fill="#38BDF8" fillOpacity="0.85" />
                    {/* Roof Deck + AC Unit */}
                    <polygon points="-15,-4 9,-9 15,-5 -9,0" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="0.7" />
                    <polygon points="-6,-5 2,-6.7 5,-4.8 -3,-3.1" fill="#E2E8F0" stroke="#94A3B8" strokeWidth="0.6" />
                    {/* Front Face + Panoramic Windshield + Headlights */}
                    <polygon points="7,-3 15,-5 15,4 7,6" fill="#4F46E5" stroke="#1E1B4B" strokeWidth="0.9" />
                    <polygon points="8.2,-2 13.8,-3.5 13.8,0.5 8.2,1.8" fill="#7DD3FC" stroke="#E0F2FE" strokeWidth="0.6" />
                    <circle cx="9.2" cy="4" r="1.1" fill="#FDE047" />
                    <circle cx="13.4" cy="3" r="1.1" fill="#FDE047" />
                  </g>
                ) : (
                  <>
                    <circle cx="0" cy="0" r="11" fill={`url(#${gradientId})`} stroke="#FFFFFF" strokeWidth="2.2" />
                    <rect x="-5" y="-3.5" width="10" height="7" rx="1.5" fill="white" />
                    <circle cx="-2" cy="1.5" r="0.8" fill="#4F46E5" />
                    <circle cx="2" cy="1.5" r="0.8" fill="#4F46E5" />
                    <rect x="-3.5" y="-2.5" width="7" height="2" rx="0.5" fill="#4F46E5" />
                  </>
                )}
              </g>
            </svg>
          )}
        </div>
      </div>

      {/* Bottom External HUD Bar (Corridor Progress & Free Multi-Stop Google Maps Route) */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 bg-[#F7F9FF] px-3.5 py-2.5 text-[11px] dark:border-[#2E3646] dark:bg-[#141821]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-50 border border-indigo-200/80 px-2.5 py-0.5 text-[10px] font-extrabold text-[#4F46E5] dark:border-indigo-800/60 dark:bg-indigo-950/60 dark:text-cyan-300">
            {isTripIdle ? 'Stop 1 (Start)' : `Stop ${stops.length > 0 ? activeStationIdx + 1 : 0} of ${stops.length}`}
          </span>
          {distanceToHighlightText && (
            <span className="font-semibold text-slate-600 dark:text-slate-300 truncate">
              {distanceToHighlightText}
            </span>
          )}
        </div>

        <a
          href={googleMapsRouteUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[10px] font-bold text-slate-700 shadow-2xs transition hover:border-[#4F46E5] hover:text-[#4F46E5] dark:border-[#2E3646] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:text-cyan-300"
        >
          <Navigation className="h-3 w-3 text-[#4F46E5] dark:text-cyan-300" />
          <span>Open Full Route in Google Maps</span>
          <ExternalLink className="h-2.5 w-2.5 opacity-70" />
        </a>
      </div>
    </div>
  );
};

export const MetroSchematicMap = React.memo(MetroSchematicMapComponent);
