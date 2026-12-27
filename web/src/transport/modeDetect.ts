import type { AppMode } from './types';

export interface ModeDetectEnv {
  isCapacitorNative: boolean;
  protocol: string;
  isSecureContext: boolean;
  hasWebBluetooth: boolean;
  fetchFn?: typeof fetch;
  healthTimeoutMs?: number;
}

function detectCapacitorNativeRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  try {
    return Boolean(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
  } catch {
    return false;
  }
}

export async function probeBridgeHealth(
  fetchFn: typeof fetch = fetch,
  timeoutMs = 800
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn('./api/health', {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!resp.ok) return false;
    const ct = resp.headers.get('content-type') || '';
    if (!ct.toLowerCase().includes('application/json')) return false;
    const data = (await resp.json()) as { ok?: boolean; mode?: string };
    return data?.ok === true && data?.mode === 'bridge';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function detectAppMode(env?: Partial<ModeDetectEnv>): Promise<AppMode> {
  // MUST check native Capacitor runtime FIRST: Android Capacitor WebView runs on https://localhost
  // where navigator.bluetooth does not exist and PWA SW must never be registered.
  const isCapacitorNative = env?.isCapacitorNative ?? detectCapacitorNativeRuntime();
  if (isCapacitorNative) {
    return 'capacitor-ble';
  }

  const protocol = env?.protocol ?? (typeof location !== 'undefined' ? location.protocol : 'http:');
  const isSecureContext =
    env?.isSecureContext ?? (typeof window !== 'undefined' ? window.isSecureContext : false);
  const hasWebBluetooth =
    env?.hasWebBluetooth ?? (typeof navigator !== 'undefined' && 'bluetooth' in navigator);
  const fetchFn = env?.fetchFn ?? (typeof fetch !== 'undefined' ? fetch : undefined);
  const healthTimeoutMs = env?.healthTimeoutMs ?? 800;

  // HTTPS entry: NEVER probe local HTTP bridge (avoids Mixed Content) -> direct Web Bluetooth
  if (protocol === 'https:') {
    return hasWebBluetooth ? 'web-bluetooth' : 'unsupported';
  }

  // HTTP entry: probe same-origin /api/health first (catches localhost & LAN bridge cleanly)
  if (protocol === 'http:' && fetchFn) {
    const bridgeOk = await probeBridgeHealth(fetchFn, healthTimeoutMs);
    if (bridgeOk) {
      return 'bridge';
    }
  }

  // Fallback for http://localhost dev without bridge
  if (isSecureContext && hasWebBluetooth) {
    return 'web-bluetooth';
  }

  return 'unsupported';
}
