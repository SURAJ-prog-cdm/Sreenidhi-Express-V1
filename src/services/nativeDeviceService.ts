import { Capacitor } from '@capacitor/core';
import { filterAndSmoothGpsSample, type GpsFixSample } from './corridorProjection';
import { Geolocation } from '@capacitor/geolocation';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { LocalNotifications } from '@capacitor/local-notifications';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';

class NativeDeviceService {
  private wakeLockSentinel: any = null;
  private shouldKeepWakeLock = false;
  private wakeLockVisibilityBound = false;
  private notifSeq = 1;

  public isWakeLockActive(): boolean {
    return Boolean(this.wakeLockSentinel && !this.wakeLockSentinel.released);
  }

  public async acquireWakeLock(): Promise<boolean> {
    this.shouldKeepWakeLock = true;
    if (!this.wakeLockVisibilityBound && typeof document !== 'undefined') {
      this.wakeLockVisibilityBound = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.shouldKeepWakeLock) {
          void this.acquireWakeLock();
        }
      });
    }
    try {
      if (typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
        if (this.wakeLockSentinel && !this.wakeLockSentinel.released) {
          return true;
        }
        this.wakeLockSentinel = await (navigator as any).wakeLock.request('screen');
        this.wakeLockSentinel.addEventListener('release', () => {
          console.log('[NativeDeviceService] Screen wake lock released by OS/browser');
        });
        console.log('[NativeDeviceService] Screen wake lock acquired');
        return true;
      }
    } catch (err) {
      console.warn('[NativeDeviceService] Could not acquire screen wake lock:', err);
    }
    return false;
  }

  public releaseWakeLock(): void {
    this.shouldKeepWakeLock = false;
    try {
      if (this.wakeLockSentinel) {
        void Promise.resolve(this.wakeLockSentinel.release()).catch(() => {});
        this.wakeLockSentinel = null;
        console.log('[NativeDeviceService] Screen wake lock released');
      }
    } catch {
      // Ignore
    }
  }

  public isNative(): boolean {
    return Capacitor.isNativePlatform();
  }

  public getPlatformLabel(): 'android' | 'ios' | 'web' {
    const p = Capacitor.getPlatform();
    if (p === 'android' || p === 'ios') return p;
    return 'web';
  }

  public async initMobileShell(): Promise<void> {
    if (this.isNative()) {
      try {
        await StatusBar.setStyle({ style: Style.Dark });
        await StatusBar.setBackgroundColor({ color: '#181C24' });
      } catch {
        // Ignore on unsupported platform configs
      }
      try {
        await SplashScreen.hide();
      } catch {
        // Ignore
      }
      try {
        await LocalNotifications.requestPermissions();
      } catch {
        // Ignore
      }
    } else if (import.meta.env.DEV && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      // In development mode only, auto-clear stale service workers to prevent cached white-screen lockouts or dev request interception
      try {
        const regs = await navigator.serviceWorker.getRegistrations();
        for (const reg of regs) {
          await reg.unregister();
        }
        if (typeof caches !== 'undefined') {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
      } catch {
        // Non-fatal
      }
    }
  }

  public async triggerHaptic(level: 'light' | 'medium' | 'heavy' = 'light'): Promise<void> {
    if (this.isNative()) {
      try {
        const style =
          level === 'heavy'
            ? ImpactStyle.Heavy
            : level === 'medium'
              ? ImpactStyle.Medium
              : ImpactStyle.Light;
        await Haptics.impact({ style });
        return;
      } catch {
        // Fallback below
      }
    }
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate(level === 'heavy' ? 45 : level === 'medium' ? 25 : 12);
    }
  }

  public async sendMobileNotification(title: string, body: string): Promise<void> {
    if (this.isNative()) {
      try {
        const notifId = this.notifSeq++;
        await LocalNotifications.schedule({
          notifications: [
            {
              id: notifId,
              title,
              body,
              schedule: { at: new Date(Date.now() + 150) },
            },
          ],
        });
        return;
      } catch {
        // Fallback below
      }
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        new Notification(title, { body, icon: '/app-icon.svg' });
      } catch {
        // Ignore
      }
    }
  }

  /**
   * Live GPS with <= 60m accuracy filter, <= 120 km/h jump rejection, 3-sample accuracy-weighted smoothing,
   * and automatic 15-second stall recovery watchdog.
   */
  public async watchLiveGps(
    onFix: (lat: number, lng: number, speedKmh: number, accuracyM?: number, heading?: number) => void,
    onError?: (msg: string) => void,
    onStatusChange?: (status: 'CONNECTED' | 'RECONNECTING', accuracyM?: number) => void,
  ): Promise<() => void> {
    const MAX_ACCURACY_M = 60;
    const WATCHDOG_TIMEOUT_MS = 15_000;
    let buffer: GpsFixSample[] = [];
    let lastRaw: { lat: number; lng: number; t: number } | null = null;
    let prevFallbackSpeedKmh: number | null = null;
    let consecutiveJumpRejects = 0;
    let lastFixActivityMs = Date.now();
    let stopped = false;
    let activeClearWatch: (() => void) | null = null;

    const handle = (
      c: { latitude: number; longitude: number; speed?: number | null; accuracy?: number | null; heading?: number | null },
      t: number,
    ) => {
      if (stopped) return;
      const fixTs = Number.isFinite(t) && t > 0 ? t : Date.now();
      if (typeof c.accuracy === 'number' && Number.isFinite(c.accuracy) && c.accuracy <= 200) {
        // Any coarse/cold-start fix means OS GPS is alive; don't restart watch every 15s while locking satellites
        lastFixActivityMs = Date.now();
      }
      let kmh = 0;
      let usedFallbackSpeed = false;
      if (typeof c.speed === 'number' && Number.isFinite(c.speed) && c.speed >= 0) {
        kmh = c.speed * 3.6;
      } else if (lastRaw && fixTs > lastRaw.t) {
        const R = 6371;
        const rad = (d: number) => (d * Math.PI) / 180;
        const dLat = rad(c.latitude - lastRaw.lat);
        const dLng = rad(c.longitude - lastRaw.lng);
        const h = Math.max(
          0,
          Math.min(1, Math.sin(dLat / 2) ** 2 + Math.cos(rad(lastRaw.lat)) * Math.cos(rad(c.latitude)) * Math.sin(dLng / 2) ** 2)
        );
        const distKm = 2 * R * Math.asin(Math.sqrt(h));
        const distM = distKm * 1000;
        const rawKmh = distM < 12 ? 0 : distKm / ((fixTs - lastRaw.t) / 3.6e6);
        const smoothedKmh = prevFallbackSpeedKmh === null ? rawKmh : prevFallbackSpeedKmh * 0.6 + rawKmh * 0.4;
        kmh = smoothedKmh < 2 ? 0 : smoothedKmh;
        usedFallbackSpeed = true;
      }

      const sample: GpsFixSample = {
        lat: c.latitude,
        lng: c.longitude,
        accuracyM: c.accuracy ?? null,
        speedKmh: kmh,
        heading: c.heading ?? null,
        timestampMs: fixTs,
      };
      let smoothedRes = filterAndSmoothGpsSample(buffer, sample, MAX_ACCURACY_M, 120);

      if (!smoothedRes.accepted && smoothedRes.reason === 'JUMP_REJECTED') {
        consecutiveJumpRejects += 1;
        if (consecutiveJumpRejects >= 3) {
          buffer = [];
          lastRaw = null;
          prevFallbackSpeedKmh = null;
          consecutiveJumpRejects = 0;
          smoothedRes = filterAndSmoothGpsSample([], sample, MAX_ACCURACY_M, 120);
        }
      }

      if (!smoothedRes.accepted || !smoothedRes.smoothed) {
        if (smoothedRes.reason === 'LOW_ACCURACY') {
          onStatusChange?.('RECONNECTING', c.accuracy ?? undefined);
        }
        return;
      }

      prevFallbackSpeedKmh = usedFallbackSpeed ? kmh : (typeof c.speed === 'number' && Number.isFinite(c.speed) && c.speed >= 0 ? c.speed * 3.6 : prevFallbackSpeedKmh);
      consecutiveJumpRejects = 0;
      buffer = smoothedRes.nextBuffer;
      lastRaw = { lat: c.latitude, lng: c.longitude, t: fixTs };
      lastFixActivityMs = Date.now();
      const s = smoothedRes.smoothed;
      const roundedAcc = s.accuracyM != null ? Math.round(s.accuracyM) : undefined;
      onStatusChange?.('CONNECTED', roundedAcc);
      onFix(
        s.lat,
        s.lng,
        Math.min(140, Math.round(kmh)),
        roundedAcc,
        typeof c.heading === 'number' && Number.isFinite(c.heading) ? Math.round(c.heading) : undefined,
      );
    };

    const startWatch = async (): Promise<boolean> => {
      if (stopped) return false;
      activeClearWatch?.();
      activeClearWatch = null;
      buffer = [];
      lastRaw = null;
      prevFallbackSpeedKmh = null;
      consecutiveJumpRejects = 0;

      if (this.isNative()) {
        try {
          const perm = await Geolocation.requestPermissions();
          if (stopped) return false;
          if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
            onError?.('Location permission denied. Enable it in Settings to share the bus position.');
            return false;
          }
          const watchId = await Geolocation.watchPosition(
            { enableHighAccuracy: true, timeout: 15000, maximumAge: 3000 },
            (pos, err) => {
              if (stopped) return;
              if (err) {
                onStatusChange?.('RECONNECTING');
                onError?.(err.message);
                return;
              }
              if (pos) handle(pos.coords, pos.timestamp);
            },
          );
          if (stopped) {
            void Geolocation.clearWatch({ id: watchId });
            return false;
          }
          activeClearWatch = () => { void Geolocation.clearWatch({ id: watchId }); };
          return true;
        } catch (err) {
          onStatusChange?.('RECONNECTING');
          onError?.(err instanceof Error ? err.message : 'Native GPS permission denied');
          return false;
        }
      }

      if (typeof navigator !== 'undefined' && 'geolocation' in navigator) {
        const id = navigator.geolocation.watchPosition(
          (pos) => handle(pos.coords, pos.timestamp),
          (err) => {
            if (err.code === 1) {
              onError?.('Location permission denied. Enable GPS in your browser or phone settings.');
              return;
            }
            onStatusChange?.('RECONNECTING');
            onError?.(err.message || 'Browser GPS unavailable');
          },
          { enableHighAccuracy: true, timeout: 15000, maximumAge: 3000 },
        );
        activeClearWatch = () => navigator.geolocation.clearWatch(id);
        return true;
      }

      onError?.('Geolocation API unavailable on this device');
      return false;
    };

    const started = await startWatch();
    if (!started) {
      return () => undefined;
    }

    // 15-second stall watchdog: automatically restarts Geolocation watch if silent > 15s
    const watchdogId = setInterval(() => {
      if (stopped) return;
      if (Date.now() - lastFixActivityMs >= WATCHDOG_TIMEOUT_MS) {
        lastFixActivityMs = Date.now();
        onStatusChange?.('RECONNECTING');
        void startWatch();
      }
    }, 5_000);

    return () => {
      stopped = true;
      clearInterval(watchdogId);
      activeClearWatch?.();
      activeClearWatch = null;
    };
  }

  /**
   * Obtain the sharpest available high-accuracy GPS fix (collecting up to ~4.5s of fixes
   * to refine cold-start accuracy indoors/on a moving bus) for 150 m proximity check-in.
   */
  public async getCurrentFix(): Promise<{ lat: number; lng: number; accuracyM: number }> {
    if (this.isNative()) {
      const perm = await Geolocation.requestPermissions();
      if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
        throw new Error('Location permission denied. Enable GPS or ask your driver to mark you on board.');
      }
      return new Promise((resolve, reject) => {
        let best: { lat: number; lng: number; accuracyM: number } | null = null;
        let settled = false;
        let watchId: string | null = null;
        let timerId: ReturnType<typeof setTimeout> | null = null;

        const finish = (res: { lat: number; lng: number; accuracyM: number } | null, errMsg?: string) => {
          if (settled) return;
          settled = true;
          if (watchId !== null) void Geolocation.clearWatch({ id: watchId });
          if (timerId !== null) clearTimeout(timerId);
          if (res) resolve(res);
          else reject(new Error(errMsg || 'Unable to get high-accuracy GPS fix.'));
        };

        timerId = setTimeout(() => {
          if (best) {
            finish(best);
          } else {
            void Geolocation.getCurrentPosition({
              enableHighAccuracy: true,
              timeout: 6000,
              maximumAge: 6000,
            }).then(
              (pos) =>
                finish({
                  lat: pos.coords.latitude,
                  lng: pos.coords.longitude,
                  accuracyM:
                    typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
                      ? Math.round(pos.coords.accuracy)
                      : 25,
                }),
              (err) => finish(null, err instanceof Error ? err.message : 'Unable to get high-accuracy GPS fix.'),
            );
          }
        }, 4200);

        void Geolocation.watchPosition(
          { enableHighAccuracy: true, timeout: 9000, maximumAge: 4000 },
          (pos, err) => {
            if (err || !pos) return;
            const acc =
              typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
                ? Math.round(pos.coords.accuracy)
                : 25;
            const candidate = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracyM: acc };
            if (!best || candidate.accuracyM < best.accuracyM) {
              best = candidate;
            }
            if (candidate.accuracyM <= 70) {
              finish(candidate);
            }
          },
        ).then((id) => {
          if (settled) {
            void Geolocation.clearWatch({ id });
          } else {
            watchId = id;
          }
        }).catch(() => {});
      });
    }

    if (typeof navigator !== 'undefined' && 'geolocation' in navigator) {
      return new Promise((resolve, reject) => {
        let best: { lat: number; lng: number; accuracyM: number } | null = null;
        let settled = false;
        let watchId: number | null = null;
        let timerId: ReturnType<typeof setTimeout> | null = null;

        const finish = (res: { lat: number; lng: number; accuracyM: number } | null, errMsg?: string) => {
          if (settled) return;
          settled = true;
          if (watchId !== null) navigator.geolocation.clearWatch(watchId);
          if (timerId !== null) clearTimeout(timerId);
          if (res) resolve(res);
          else reject(new Error(errMsg || 'Unable to get high-accuracy GPS fix.'));
        };

        timerId = setTimeout(() => {
          if (best) {
            finish(best);
          } else {
            navigator.geolocation.getCurrentPosition(
              (pos) =>
                finish({
                  lat: pos.coords.latitude,
                  lng: pos.coords.longitude,
                  accuracyM:
                    typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
                      ? Math.round(pos.coords.accuracy)
                      : 30,
                }),
              (err) => finish(null, err.message || 'Unable to get high-accuracy GPS fix.'),
              { enableHighAccuracy: true, timeout: 6000, maximumAge: 6000 },
            );
          }
        }, 4200);

        watchId = navigator.geolocation.watchPosition(
          (pos) => {
            const acc =
              typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
                ? Math.round(pos.coords.accuracy)
                : 30;
            const candidate = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracyM: acc };
            if (!best || candidate.accuracyM < best.accuracyM) {
              best = candidate;
            }
            if (candidate.accuracyM <= 70) {
              finish(candidate);
            }
          },
          (err) => {
            if (!best && err.code === 1) {
              finish(null, err.message || 'Location permission denied.');
            }
          },
          { enableHighAccuracy: true, timeout: 9000, maximumAge: 4000 },
        );
      });
    }

    throw new Error('Geolocation is unavailable on this device. Ask your driver to mark you on board.');
  }
}

export const nativeDeviceService = new NativeDeviceService();
