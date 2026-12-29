import type { RouteStop } from '../types/transit.ts';

export interface GpsProjectionResult {
  segmentIndex: number;
  segmentProgress: number;
  offRouteMeters: number;
  isGpsProjected: boolean;
  nearestStopIndex: number;
}

/**
 * Compute great-circle Haversine distance in meters between two lat/lng coordinates.
 */
export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  const clamped = Math.max(0, Math.min(1, a));
  return 2 * R * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));
}

function isValidGpsCoord(lat: number, lng: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) return false;
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

/**
 * Orthogonally project live GPS coordinates onto consecutive route stop segments
 * using local flat-earth equirectangular scaling and clamped t in [0, 1].
 */
export function projectGpsOntoStops(
  lat: number,
  lng: number,
  stops: RouteStop[],
  fallbackIndex = 0,
  fallbackProgress = 0
): GpsProjectionResult {
  if (!Array.isArray(stops) || stops.length === 0) {
    return {
      segmentIndex: 0,
      segmentProgress: 0,
      offRouteMeters: 0,
      isGpsProjected: false,
      nearestStopIndex: 0,
    };
  }

  const maxIdx = stops.length - 1;
  const safeFallbackIdx = Math.min(Math.max(Math.round(fallbackIndex || 0), 0), maxIdx);
  const safeFallbackProg = Number.isFinite(fallbackProgress)
    ? Math.max(0, Math.min(1, fallbackProgress))
    : 0;

  if (!isValidGpsCoord(lat, lng)) {
    return {
      segmentIndex: safeFallbackIdx,
      segmentProgress: safeFallbackProg,
      offRouteMeters: 0,
      isGpsProjected: false,
      nearestStopIndex: safeFallbackIdx,
    };
  }

  let nearestStopIndex = 0;
  let nearestStopDist = Infinity;
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    if (!s || !isValidGpsCoord(s.lat, s.lng)) continue;
    const dist = haversineMeters(lat, lng, s.lat, s.lng);
    if (dist < nearestStopDist) {
      nearestStopDist = dist;
      nearestStopIndex = i;
    }
  }

  if (stops.length === 1) {
    return {
      segmentIndex: 0,
      segmentProgress: 0,
      offRouteMeters: Number.isFinite(nearestStopDist) ? Math.round(nearestStopDist) : 0,
      isGpsProjected: true,
      nearestStopIndex: 0,
    };
  }

  let bestIndex = safeFallbackIdx;
  let bestT = safeFallbackProg;
  let minDistMeters = Infinity;

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (!a || !b || !isValidGpsCoord(a.lat, a.lng) || !isValidGpsCoord(b.lat, b.lng)) {
      continue;
    }

    const latMidRad = (((a.lat + b.lat) / 2) * Math.PI) / 180;
    const cosLat = Math.cos(latMidRad);

    const ax = a.lng * cosLat;
    const ay = a.lat;
    const bx = b.lng * cosLat;
    const by = b.lat;
    const px = lng * cosLat;
    const py = lat;

    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;

    const rawT = lenSq > 1e-14 ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
    const t = Math.max(0, Math.min(1, rawT));

    const projLat = a.lat + (b.lat - a.lat) * t;
    const projLng = a.lng + (b.lng - a.lng) * t;
    const distMeters = haversineMeters(lat, lng, projLat, projLng);

    if (distMeters < minDistMeters) {
      minDistMeters = distMeters;
      bestIndex = i;
      bestT = t;
    }
  }

  if (!Number.isFinite(minDistMeters)) {
    return {
      segmentIndex: safeFallbackIdx,
      segmentProgress: safeFallbackProg,
      offRouteMeters: 0,
      isGpsProjected: false,
      nearestStopIndex: safeFallbackIdx,
    };
  }

  return {
    segmentIndex: bestIndex,
    segmentProgress: Number(bestT.toFixed(4)),
    offRouteMeters: Math.round(minDistMeters),
    isGpsProjected: true,
    nearestStopIndex,
  };
}

/**
 * Advance stop index monotonically forward along directed stops without backward jitter regression.
 */
export function advanceMonotonicStopIndex(
  currentStopIndex: number,
  projectedSegmentIndex: number,
  isGpsProjected: boolean,
  totalStops: number,
): number {
  const safeTotal = Number.isFinite(totalStops) ? Math.max(0, Math.floor(totalStops)) : 0;
  if (safeTotal === 0) return 0;
  const maxIdx = safeTotal - 1;
  const safeCurr = Math.max(0, Math.min(Math.floor(currentStopIndex || 0), maxIdx));
  if (!isGpsProjected || !Number.isFinite(projectedSegmentIndex)) {
    return safeCurr;
  }
  const clampedProj = Math.max(0, Math.min(Math.floor(projectedSegmentIndex), maxIdx));
  return clampedProj > safeCurr ? clampedProj : safeCurr;
}

/**
 * Build a zero-cost multi-stop Google Maps Directions URL (/maps/dir/?api=1)
 * showing the driving polyline and waypoint stop sidebar across Hyderabad.
 */
export interface GpsFixSample {
  lat: number;
  lng: number;
  accuracyM?: number | null;
  speedKmh?: number | null;
  heading?: number | null;
  timestampMs?: number;
}

/**
 * Pure 3-sample inverse-accuracy weighted GPS smoother with <= 60m accuracy gate
 * and <= 120 km/h teleport jump rejection.
 */
export function filterAndSmoothGpsSample(
  buffer: GpsFixSample[],
  candidate: GpsFixSample,
  maxAccuracyM = 60,
  maxJumpKmh = 120
): { accepted: boolean; reason?: string; smoothed: GpsFixSample | null; nextBuffer: GpsFixSample[] } {
  const lat = Number(candidate.lat);
  const lng = Number(candidate.lng);
  if (!isValidGpsCoord(lat, lng)) {
    return { accepted: false, reason: 'INVALID_COORDS', smoothed: null, nextBuffer: buffer };
  }
  const acc = candidate.accuracyM != null && Number.isFinite(Number(candidate.accuracyM)) ? Number(candidate.accuracyM) : null;
  if (acc !== null && acc > maxAccuracyM) {
    return { accepted: false, reason: 'LOW_ACCURACY', smoothed: null, nextBuffer: buffer };
  }
  const nowMs = candidate.timestampMs ?? Date.now();
  const prev = buffer.length > 0 ? buffer[buffer.length - 1] : null;
  if (prev) {
    const dtSec = (nowMs - (prev.timestampMs ?? nowMs)) / 1000;
    if (dtSec < 0) {
      return { accepted: false, reason: 'STALE_ORDER', smoothed: null, nextBuffer: buffer };
    }
    const distM = haversineMeters(prev.lat, prev.lng, lat, lng);
    if (dtSec === 0) {
      if (distM > 150) {
        return { accepted: false, reason: 'JUMP_REJECTED', smoothed: null, nextBuffer: buffer };
      }
    } else {
      const speedKmh = (distM / dtSec) * 3.6;
      // Ignore realistic GPS jitter <= 150m; reject impossible > maxJumpKmh long teleports
      if (distM > 150 && speedKmh > maxJumpKmh) {
        return { accepted: false, reason: 'JUMP_REJECTED', smoothed: null, nextBuffer: buffer };
      }
    }
  }
  const nextBuffer = [...buffer, { ...candidate, lat, lng, accuracyM: acc, timestampMs: nowMs }].slice(-3);
  let sumWeight = 0;
  let sumLat = 0;
  let sumLng = 0;
  for (const s of nextBuffer) {
    const effAcc = Math.max(3, s.accuracyM ?? 15);
    const w = 1 / (effAcc * effAcc);
    sumWeight += w;
    sumLat += s.lat * w;
    sumLng += s.lng * w;
  }
  const smoothedLat = sumWeight > 0 ? Number((sumLat / sumWeight).toFixed(6)) : lat;
  const smoothedLng = sumWeight > 0 ? Number((sumLng / sumWeight).toFixed(6)) : lng;
  return {
    accepted: true,
    smoothed: {
      lat: smoothedLat,
      lng: smoothedLng,
      accuracyM: acc,
      speedKmh: candidate.speedKmh ?? null,
      heading: candidate.heading ?? null,
      timestampMs: nowMs,
    },
    nextBuffer,
  };
}

export interface BuildGoogleMapsRouteOptions {
  livePosition?: { lat: number; lng: number } | null;
  startFromStopIndex?: number;
  lat?: number;
  lng?: number;
}

export function buildGoogleMapsRouteUrl(
  stops: Array<{ lat: number; lng: number }>,
  fallbackOrOptions?: BuildGoogleMapsRouteOptions | null,
  extraOptions?: BuildGoogleMapsRouteOptions | null
): string {
  const validStops = Array.isArray(stops)
    ? stops.filter((s) => s && isValidGpsCoord(s.lat, s.lng))
    : [];

  const livePosRaw = extraOptions?.livePosition ?? fallbackOrOptions?.livePosition ?? null;
  const livePosition = livePosRaw && isValidGpsCoord(livePosRaw.lat, livePosRaw.lng) ? livePosRaw : null;
  const startIdxRaw = extraOptions?.startFromStopIndex ?? fallbackOrOptions?.startFromStopIndex;
  const hasStartIdx = typeof startIdxRaw === 'number' && Number.isFinite(startIdxRaw) && startIdxRaw >= 0;
  const fallbackCoords =
    fallbackOrOptions &&
    typeof fallbackOrOptions.lat === 'number' &&
    typeof fallbackOrOptions.lng === 'number' &&
    isValidGpsCoord(fallbackOrOptions.lat, fallbackOrOptions.lng)
      ? { lat: fallbackOrOptions.lat, lng: fallbackOrOptions.lng }
      : null;

  const MAX_WAYPOINTS = 9;

  if (validStops.length >= 2) {
    const destination = validStops[validStops.length - 1];
    if (livePosition || hasStartIdx) {
      const startIdx = hasStartIdx
        ? Math.max(0, Math.min(validStops.length - 1, Math.floor(startIdxRaw!)))
        : 0;
      const origin = livePosition ?? validStops[startIdx];
      // When starting from live phone GPS, include upcoming stops from startIdx (excluding terminal destination).
      // When starting from a stop coordinate without live GPS, advance waypoints past origin stop.
      const waypointStart = livePosition ? startIdx : Math.min(validStops.length - 1, startIdx + 1);
      const upcomingIntermediates = waypointStart < validStops.length - 1
        ? validStops.slice(waypointStart, -1)
        : [];
      let selectedIntermediates = upcomingIntermediates;
      if (upcomingIntermediates.length > MAX_WAYPOINTS) {
        const sampled: Array<{ lat: number; lng: number }> = [];
        const step = (upcomingIntermediates.length - 1) / (MAX_WAYPOINTS - 1);
        for (let i = 0; i < MAX_WAYPOINTS; i++) {
          sampled.push(upcomingIntermediates[Math.round(i * step)]);
        }
        selectedIntermediates = sampled;
      }
      const intermediateWaypoints = selectedIntermediates
        .map((s) => `${s.lat},${s.lng}`)
        .join('|');
      return `https://www.google.com/maps/dir/?api=1&origin=${origin.lat},${origin.lng}&destination=${destination.lat},${destination.lng}${
        intermediateWaypoints ? `&waypoints=${encodeURIComponent(intermediateWaypoints)}` : ''
      }&travelmode=driving`;
    }

    const origin = validStops[0];
    const intermediates = validStops.slice(1, -1);
    let selectedIntermediates = intermediates;
    if (intermediates.length > MAX_WAYPOINTS) {
      const sampled: Array<{ lat: number; lng: number }> = [];
      const step = (intermediates.length - 1) / (MAX_WAYPOINTS - 1);
      for (let i = 0; i < MAX_WAYPOINTS; i++) {
        sampled.push(intermediates[Math.round(i * step)]);
      }
      selectedIntermediates = sampled;
    }
    const intermediateWaypoints = selectedIntermediates
      .map((s) => `${s.lat},${s.lng}`)
      .join('|');
    return `https://www.google.com/maps/dir/?api=1&origin=${origin.lat},${origin.lng}&destination=${destination.lat},${destination.lng}${
      intermediateWaypoints ? `&waypoints=${encodeURIComponent(intermediateWaypoints)}` : ''
    }&travelmode=driving`;
  }

  if (validStops.length === 1) {
    const only = validStops[0];
    if (livePosition) {
      return `https://www.google.com/maps/dir/?api=1&origin=${livePosition.lat},${livePosition.lng}&destination=${only.lat},${only.lng}&travelmode=driving`;
    }
    return `https://www.google.com/maps/dir/?api=1&destination=${only.lat},${only.lng}&travelmode=driving`;
  }

  const dest = livePosition ?? fallbackCoords;
  if (dest) {
    return `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lng}&travelmode=driving`;
  }

  return 'https://www.google.com/maps/dir/?api=1&travelmode=driving';
}
