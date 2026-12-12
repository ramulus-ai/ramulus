// Biometric App Lock bridge for @ramulus/mobile (Face ID / Touch ID / Android BiometricPrompt).
// Probes NativeBiometric / BiometricAuth gracefully, stores the user's opt-in preference under
// `ramulus.mobile.biometricLock`, and gates foreground resume without ever locking out devices
// that lack biometric hardware or a native plugin.

import { type Locale, resolveLocalePreference } from "@ramulus/i18n/runtime";

export const BIOMETRIC_LOCK_STORAGE_KEY = "ramulus.mobile.biometricLock";
export const MOBILE_BIOMETRIC_LOCK_EVENT = "ramulus:biometric-lock";

interface CapacitorNativeBiometricPlugin {
  isAvailable?(): Promise<{ isAvailable?: boolean; biometryType?: number | string } | null | undefined>;
  verifyIdentity?(options?: {
    reason?: string;
    title?: string;
    subtitle?: string;
    description?: string;
    useFallback?: boolean;
  }): Promise<void>;
}

interface CapacitorBiometricAuthPlugin {
  checkBiometry?(): Promise<
    | {
        isAvailable?: boolean;
        strongBiometryIsAvailable?: boolean;
        deviceIsSecure?: boolean;
        biometryType?: number | string;
      }
    | null
    | undefined
  >;
  authenticate?(options?: {
    reason?: string;
    cancelTitle?: string;
    allowDeviceCredential?: boolean;
    iosFallbackTitle?: string;
    androidTitle?: string;
  }): Promise<void>;
}

interface BiometricCapacitorBridgeGlobal {
  Capacitor?: {
    Plugins?: {
      NativeBiometric?: CapacitorNativeBiometricPlugin;
      BiometricAuth?: CapacitorBiometricAuthPlugin;
    };
  };
}

export interface BiometricCapability {
  available: boolean;
  plugin: "NativeBiometric" | "BiometricAuth" | null;
  biometryType?: string | number;
}

export interface BiometricUnlockResult {
  unlocked: boolean;
  skipped?: "disabled" | "unavailable";
  error?: string;
}

export interface BiometricLockEventDetail {
  locked: boolean;
  error?: string;
}

function getStorage(
  custom?: Pick<Storage, "getItem" | "setItem" | "removeItem">,
): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (custom) return custom;
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/** Reads whether the user has opted into biometric unlock on foreground resume (`ramulus.mobile.biometricLock`). */
export function isBiometricLockEnabled(storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">): boolean {
  const store = getStorage(storage);
  if (!store) return false;
  try {
    const raw = store.getItem(BIOMETRIC_LOCK_STORAGE_KEY)?.trim().toLowerCase();
    return raw === "true" || raw === "1";
  } catch {
    return false;
  }
}

/** Persists the user's biometric unlock preference under `ramulus.mobile.biometricLock`. */
export function setBiometricLockEnabled(
  enabled: boolean,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">,
): void {
  const store = getStorage(storage);
  if (!store) return;
  try {
    if (enabled) {
      store.setItem(BIOMETRIC_LOCK_STORAGE_KEY, "true");
    } else {
      store.setItem(BIOMETRIC_LOCK_STORAGE_KEY, "false");
    }
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

function getNativeBiometricPlugin(): CapacitorNativeBiometricPlugin | null {
  const plugin = (globalThis as BiometricCapacitorBridgeGlobal).Capacitor?.Plugins?.NativeBiometric;
  return plugin && typeof plugin === "object" ? plugin : null;
}

function getBiometricAuthPlugin(): CapacitorBiometricAuthPlugin | null {
  const plugin = (globalThis as BiometricCapacitorBridgeGlobal).Capacitor?.Plugins?.BiometricAuth;
  return plugin && typeof plugin === "object" ? plugin : null;
}

/**
 * Probes installed Capacitor biometric plugins (`NativeBiometric` / `BiometricAuth`) and device capability.
 * Never throws; returns `{ available: false, plugin: null }` when absent or unsupported.
 */
export async function probeBiometricCapability(): Promise<BiometricCapability> {
  const nativeBio = getNativeBiometricPlugin();
  if (nativeBio && typeof nativeBio.verifyIdentity === "function") {
    try {
      if (typeof nativeBio.isAvailable === "function") {
        const res = await nativeBio.isAvailable();
        if (!res?.isAvailable) {
          return { available: false, plugin: "NativeBiometric" };
        }
        return {
          available: true,
          plugin: "NativeBiometric",
          ...(res.biometryType !== undefined ? { biometryType: res.biometryType } : {}),
        };
      }
      return { available: true, plugin: "NativeBiometric" };
    } catch {
      return { available: false, plugin: null };
    }
  }

  const bioAuth = getBiometricAuthPlugin();
  if (bioAuth && typeof bioAuth.authenticate === "function") {
    try {
      if (typeof bioAuth.checkBiometry === "function") {
        const res = await bioAuth.checkBiometry();
        const canAuth = Boolean(res?.isAvailable || res?.strongBiometryIsAvailable || res?.deviceIsSecure);
        if (!canAuth) {
          return { available: false, plugin: "BiometricAuth" };
        }
        return {
          available: true,
          plugin: "BiometricAuth",
          ...(res?.biometryType !== undefined ? { biometryType: res.biometryType } : {}),
        };
      }
      return { available: true, plugin: "BiometricAuth" };
    } catch {
      return { available: false, plugin: null };
    }
  }

  return { available: false, plugin: null };
}

const BIOMETRIC_COPY: Record<Locale, { title: string; reason: string; failed: string }> = {
  en: {
    title: "Unlock Ramulus",
    reason: "Unlock Ramulus to access your paired Hosts",
    failed: "Biometric verification failed",
  },
  "zh-CN": {
    title: "解锁 Ramulus",
    reason: "解锁 Ramulus 以访问已配对的 Host",
    failed: "生物识别验证失败",
  },
  "zh-TW": {
    title: "解鎖 Ramulus",
    reason: "解鎖 Ramulus 以存取已配對的 Host",
    failed: "生物辨識驗證失敗",
  },
  ja: {
    title: "Ramulus のロックを解除",
    reason: "ペアリング済みの Host にアクセスするため Ramulus のロックを解除します",
    failed: "生体認証に失敗しました",
  },
  ko: {
    title: "Ramulus 잠금 해제",
    reason: "페어링된 Host에 접근하려면 Ramulus 잠금을 해제하세요",
    failed: "생체 인증에 실패했습니다",
  },
  es: {
    title: "Desbloquear Ramulus",
    reason: "Desbloquea Ramulus para acceder a tus Hosts vinculados",
    failed: "Error en la verificación biométrica",
  },
  fr: {
    title: "Déverrouiller Ramulus",
    reason: "Déverrouillez Ramulus pour accéder à vos Hosts associés",
    failed: "Échec de la vérification biométrique",
  },
  de: {
    title: "Ramulus entsperren",
    reason: "Entsperre Ramulus, um auf deine gekoppelten Hosts zuzugreifen",
    failed: "Biometrische Prüfung fehlgeschlagen",
  },
  "pt-BR": {
    title: "Desbloquear Ramulus",
    reason: "Desbloqueie o Ramulus para acessar seus Hosts pareados",
    failed: "Falha na verificação biométrica",
  },
  ru: {
    title: "Разблокировать Ramulus",
    reason: "Разблокируйте Ramulus для доступа к связанным Host",
    failed: "Ошибка биометрической проверки",
  },
};

function currentBiometricCopy() {
  const raw =
    (typeof document !== "undefined" ? document.documentElement.lang : "") ||
    (typeof navigator !== "undefined" ? navigator.language : "") ||
    "en";
  return BIOMETRIC_COPY[resolveLocalePreference(raw)] ?? BIOMETRIC_COPY.en;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return currentBiometricCopy().failed;
}

/**
 * Verifies user identity through the active native biometric plugin (`NativeBiometric` or `BiometricAuth`).
 * If no biometric plugin or compatible hardware exists, gracefully resolves `{ unlocked: true, skipped: "unavailable" }`
 * so users are never locked out of the app.
 */
export async function verifyBiometricUnlock(reason?: string): Promise<BiometricUnlockResult> {
  const copy = currentBiometricCopy();
  const promptTitle = copy.title;
  const resolvedReason = reason ?? copy.reason;
  const capability = await probeBiometricCapability();
  if (!capability.available || !capability.plugin) {
    return { unlocked: true, skipped: "unavailable" };
  }

  try {
    if (capability.plugin === "NativeBiometric") {
      const plugin = getNativeBiometricPlugin();
      if (!plugin?.verifyIdentity) return { unlocked: true, skipped: "unavailable" };
      await plugin.verifyIdentity({
        reason: resolvedReason,
        title: promptTitle,
        useFallback: true,
      });
      return { unlocked: true };
    }

    const plugin = getBiometricAuthPlugin();
    if (!plugin?.authenticate) return { unlocked: true, skipped: "unavailable" };
    await plugin.authenticate({
      reason: resolvedReason,
      allowDeviceCredential: true,
      androidTitle: promptTitle,
    });
    return { unlocked: true };
  } catch (error) {
    return {
      unlocked: false,
      error: toErrorMessage(error),
    };
  }
}

export interface BiometricResumeGate {
  /** Evaluates the biometric lock if enabled; returns `true` when unlocked/allowed to resume. */
  ensureUnlocked(reason?: string): Promise<BiometricUnlockResult>;
  /** Returns whether the app is currently blocked by a failed/cancelled biometric check. */
  isLocked(): boolean;
  /** Marks the gate locked on background transition when biometric lock is enabled. */
  markBackgrounded(): void;
}

/** Creates a deduplicated foreground-resume gate backed by `ramulus.mobile.biometricLock`. */
export function createBiometricResumeGate(
  options: {
    reason?: string;
    storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
    onLockStateChange?: (detail: BiometricLockEventDetail) => void;
  } = {},
): BiometricResumeGate {
  let locked = false;
  let pendingUnlock: Promise<BiometricUnlockResult> | null = null;

  const notify = (detail: BiometricLockEventDetail) => {
    options.onLockStateChange?.(detail);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent<BiometricLockEventDetail>(MOBILE_BIOMETRIC_LOCK_EVENT, { detail }));
    }
  };

  return {
    markBackgrounded() {
      if (isBiometricLockEnabled(options.storage)) {
        locked = true;
      }
    },
    isLocked: () => locked,
    ensureUnlocked(reason?: string) {
      if (!isBiometricLockEnabled(options.storage)) {
        if (locked) {
          locked = false;
          notify({ locked: false });
        }
        return Promise.resolve({ unlocked: true, skipped: "disabled" });
      }
      if (pendingUnlock) return pendingUnlock;

      pendingUnlock = verifyBiometricUnlock(reason ?? options.reason)
        .then((result) => {
          locked = !result.unlocked;
          notify(
            result.unlocked ? { locked: false } : { locked: true, ...(result.error ? { error: result.error } : {}) },
          );
          return result;
        })
        .finally(() => {
          pendingUnlock = null;
        });

      return pendingUnlock;
    },
  };
}
