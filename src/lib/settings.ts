import { PROVIDERS, type Provider } from "./anivexa";

const PREFERRED_PROVIDER_KEY = "megu.playback.preferredProvider";

function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && (PROVIDERS as readonly string[]).includes(value);
}

export function getPreferredProvider(): Provider | null {
  try {
    const value = localStorage.getItem(PREFERRED_PROVIDER_KEY);
    return isProvider(value) ? value : null;
  } catch {
    return null;
  }
}

export function setPreferredProvider(provider: Provider | null): boolean {
  if (provider !== null && !isProvider(provider)) return false;
  try {
    if (provider === null) {
      localStorage.removeItem(PREFERRED_PROVIDER_KEY);
      return localStorage.getItem(PREFERRED_PROVIDER_KEY) === null;
    }
    localStorage.setItem(PREFERRED_PROVIDER_KEY, provider);
    return localStorage.getItem(PREFERRED_PROVIDER_KEY) === provider;
  } catch {
    return false;
  }
}

export function settingEnabled(key: string, fallback = true) {
  try { const value = localStorage.getItem(key); return value === null ? fallback : value === "true"; } catch { return fallback; }
}
