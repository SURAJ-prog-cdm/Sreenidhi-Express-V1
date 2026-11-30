import { Capacitor } from '@capacitor/core';
import { filterAndSmoothGpsSample, type GpsFixSample } from './corridorProjection';
import { Geolocation } from '@capacitor/geolocation';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { LocalNotifications } from '@capacitor/local-notifications';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';

class NativeDeviceService {
  private wakeLockSentinel: any = null;

  public isWakeLockActive(): boolean {
    return Boolean(this.wakeLockSentinel && !this.wakeLockSentinel.released);
  }

  public async acquireWakeLock(): Promise<boolean> {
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
    try {
      if (this.wakeLockSentinel) {
        this.wakeLockSentinel.release();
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
        await LocalNotifications.schedule({
          notifications: [
            {
              id: Math.floor(Date.now() % 2147483647),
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
    let lastFixActivityMs = Date.now();
    let stopped = false;
    let activeClearWatch: (() => void) | null = null;

    const handle = (
      c: { latitude: number; longitude: number; speed?: number | null; accuracy?: number | null; heading?: number | null },
      t: number,
    ) => {
      if (stopped) return;
      const fixTs = Number.isFinite(t) && t > 0 ? t : Date.now();
      let kmh = 0;
      if (typeof c.speed === 'number' && Number.isFinite(c.speed) && c.speed >= 0) {
        kmh = c.speed * 3.6;
      } else if (lastRaw && fixTs > lastRaw.t) {
        const R = 6371;
        const rad = (d: number) => (d * Math.PI) / 180;
        const dLat = rad(c.latitude - lastRaw.lat);
        const dLng = rad(c.longitude - lastRaw.lng);
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lastRaw.lat)) * Math.cos(rad(c.latitude)) * Math.sin(dLng / 2) ** 2;
        kmh = (2 * R * Math.asin(Math.sqrt(h))) / ((fixTs - lastRaw.t) / 3.6e6);
      }

      const smoothedRes = filterAndSmoothGpsSample(
        buffer,
        {
          lat: c.latitude,
          lng: c.longitude,
          accuracyM: c.accuracy ?? null,
          speedKmh: kmh,
          heading: c.heading ?? null,
          timestampMs: fixTs,
        },
        MAX_ACCURACY_M,
        120,
      );

      if (!smoothedRes.accepted || !smoothedRes.smoothed) {
        if (smoothedRes.reason === 'LOW_ACCURACY') {
          onStatusChange?.('RECONNECTING', c.accuracy ?? undefined);
        }
        return;
      }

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

      if (this.isNative()) {
        try {
          const perm = await Geolocation.requestPermissions();
          if (perm.location !== 'granted' && perm.coarseLocation !== 'granted') {
            onError?.('Location permission denied. Enable it in Settings to share the bus position.');
            return false;
          }
          const watchId = await Geolocation.watchPosition(
            { enableHighAccuracy: true, timeout: 15000, maximumAge: 3000 },
            (pos, err) => {
              if (err) {
                onStatusChange?.('RECONNECTING');
                onError?.(err.message);
                return;
              }
              if (pos) handle(pos.coords, pos.timestamp);
            },
          );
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
   * Hardware BLE gate scanning helper (zero-hardware prototype mode).
   */
  public async scanGateBeaconToken(_opts: { timeoutMs?: number; minRssi?: number } = {}): Promise<{ detected: boolean; token?: string; rssi?: number; reason: string }> {
    return { detected: false, reason: 'BLE gate beacon scanner is disabled in ₹0 zero-hardware deployment mode.' };
  }

  /**
   * Optional non-blocking Capacitor BLE proximity check-in helper.
   * Only activates on native Capacitor shells where BluetoothLe plugin is installed;
   * web browsers and hardware-free deployments rely on 1-tap "I'm On Board" check-in.
   */
  public async tryProximityBleCheckIn(
    routeId: string,
    onDetected: (method: 'BLE_PROXIMITY' | 'STUDENT_SELF_TAP') => void,
  ): Promise<() => void> {
    if (!this.isNative() || typeof window === 'undefined') {
      return () => undefined;
    }

    const ble = (window as unknown as {
      Capacitor?: {
        Plugins?: {
          BluetoothLe?: {
            initialize?: (opts?: { androidNeverForLocation?: boolean }) => Promise<void>;
            requestLEScan?: (
              opts: { allowDuplicates?: boolean },
              cb: (result: { device?: { name?: string }; localName?: string; rssi?: number }) => void,
            ) => Promise<void>;
            stopLEScan?: () => Promise<void>;
          };
        };
      };
    })?.Capacitor?.Plugins?.BluetoothLe;

    if (!ble || typeof ble.requestLEScan !== 'function') {
      return () => undefined;
    }

    let stopped = false;
    let triggered = false;
    const digits = String(routeId || '').replace(/\D+/g, '');
    const matchPrefixes = ['SREENIDHI-BUS', digits ? `BUS-${digits}` : '', digits ? `ROUTE-${digits}` : ''].filter(Boolean);

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      try {
        void ble.stopLEScan?.();
      } catch {
        // Ignore scan cleanup errors
      }
    };

    try {
      await ble.initialize?.({ androidNeverForLocation: true });
      await ble.requestLEScan({ allowDuplicates: true }, (result) => {
        if (stopped || triggered) return;
        const name = String(result?.localName || result?.device?.name || '').toUpperCase();
        const rssi = typeof result?.rssi === 'number' ? result.rssi : -999;
        if (rssi >= -72 && matchPrefixes.some((p) => name.includes(p))) {
          triggered = true;
          cleanup();
          onDetected('BLE_PROXIMITY');
        }
      });
      const timer = setTimeout(cleanup, 15000);
      return () => {
        clearTimeout(timer);
        cleanup();
      };
    } catch {
      cleanup();
      return () => undefined;
    }
  }

  /** @deprecated Kept so existing call sites compile. */
  public async scanGateBleBeacon(_expectedBeaconName: string): Promise<{ detected: boolean; rssi?: number; reason: string; token?: string }> {
    return this.scanGateBeaconToken();
  }
}

export const nativeDeviceService = new NativeDeviceService();
