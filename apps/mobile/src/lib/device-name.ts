import { cleanDeviceName, computePhoneProof, sanitizeDeviceName } from "@helm/protocol";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

const CLIENT_ID_KEY = "helm.phone.client_id";
const CLIENT_SECRET_KEY = "helm.phone.client_secret";

export interface DeviceNameInfo {
  deviceName?: string | null;
  manufacturer?: string | null;
  brand?: string | null;
  modelName?: string | null;
  modelId?: string | null;
  fallbackName?: string | null;
  platformOs?: string;
}

const KNOWN_MAKERS: Record<string, string> = {
  apple: "Apple",
  asus: "ASUS",
  google: "Google",
  honor: "HONOR",
  huawei: "Huawei",
  lenovo: "Lenovo",
  lg: "LG",
  motorola: "Motorola",
  nokia: "Nokia",
  nothing: "Nothing",
  oneplus: "OnePlus",
  oppo: "OPPO",
  realme: "realme",
  redmi: "Redmi",
  samsung: "Samsung",
  sony: "Sony",
  vivo: "vivo",
  xiaomi: "Xiaomi",
};

const GENERIC_DEVICE_NAMES = /^(phone|device|iphone|ipad|android|mobile|smartphone|unknown|localhost)$/i;

/**
 * True when a string looks like an opaque hardware/model code (e.g. "CPH2745", "SM-S928B",
 * "23127PN0CG", "iPhone17,1", "RMX3851") rather than a name a person recognises.
 */
export function looksLikeModelCode(raw: string): boolean {
  const value = raw.trim();
  if (!value || /\s/.test(value)) return false;
  if (/^(?:iphone|ipad|ipod)\d+,\d+$/i.test(value)) return true;
  if (/^[a-z]{1,4}(?:-[a-z]?)?\d{3,}[a-z0-9-]*$/i.test(value)) return true;
  if (/^\d{4,}[a-z][a-z0-9-]*$/i.test(value)) return true;
  return false;
}

function cleanMaker(brand?: string | null, manufacturer?: string | null): string | undefined {
  const raw = (brand?.trim() || manufacturer?.trim() || "").trim();
  if (!raw) return undefined;
  const known = KNOWN_MAKERS[raw.toLowerCase()];
  if (known) return known;
  if (raw === raw.toLowerCase()) return raw.charAt(0).toUpperCase() + raw.slice(1);
  return raw;
}

function buildMakerAndModel(info: DeviceNameInfo): string | undefined {
  const maker = cleanMaker(info.brand, info.manufacturer);
  const model = info.modelName?.trim() || undefined;
  if (model) {
    if (maker) {
      if (model.toLowerCase().startsWith(maker.toLowerCase())) return model;
      if (maker === "Apple" && /^(?:iphone|ipad|ipod)\b/i.test(model)) return model;
      return `${maker} ${model}`;
    }
    if (!GENERIC_DEVICE_NAMES.test(model) && !looksLikeModelCode(model)) return model;
  }
  if (maker) {
    if (maker === "Apple" && info.platformOs === "ios") return "iPhone";
    return `${maker} phone`;
  }
  return undefined;
}

/**
 * Pick a phone name a person recognises:
 * 1. The name the person gave the device on Android/iOS (unless it is generic like "iPhone" or a bare model code like "CPH2745").
 * 2. Else maker and model in words from `expo-device` (e.g. "OnePlus 13", "Google Pixel 9", "iPhone 16 Pro", or "OnePlus CPH2745").
 * 3. Else fallback to whatever name is available, or "Phone".
 */
export function friendlyPhoneName(info: DeviceNameInfo): string {
  const given = cleanDeviceName(info.deviceName);
  const modelId = cleanDeviceName(info.modelId);
  const givenUsable =
    given.length > 0 &&
    !GENERIC_DEVICE_NAMES.test(given) &&
    !looksLikeModelCode(given) &&
    (!modelId || given.toLowerCase() !== modelId.toLowerCase());

  if (givenUsable) return given;

  const makerModel = buildMakerAndModel(info);
  if (makerModel) return sanitizeDeviceName(makerModel, "Phone");

  return sanitizeDeviceName(given || info.fallbackName, "Phone");
}

let deviceInfoOverride: (() => DeviceNameInfo) | undefined;

/** Recognisable name for this phone right now. */
export function getPhoneDeviceName(): string {
  if (deviceInfoOverride) return friendlyPhoneName(deviceInfoOverride());
  return friendlyPhoneName({
    deviceName: Device.deviceName,
    manufacturer: Device.manufacturer,
    brand: Device.brand,
    modelName: Device.modelName,
    modelId: Device.modelId,
    fallbackName: Constants.deviceName,
    platformOs: Platform.OS,
  });
}

/** Test helper to override device metadata cleanly without depending on module mock getter timing. */
export function setDeviceInfoForTests(provider?: () => DeviceNameInfo): void {
  deviceInfoOverride = provider;
}

let cachedClientId: string | undefined;
let cachedClientSecret: string | undefined;

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < bytes; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stable non-secret id for this phone installation. */
export async function getPhoneClientId(): Promise<string> {
  if (cachedClientId) return cachedClientId;
  try {
    const existing = await AsyncStorage.getItem(CLIENT_ID_KEY);
    if (existing && existing.trim()) {
      cachedClientId = existing.trim().slice(0, 120);
      return cachedClientId;
    }
  } catch {
    // Storage unavailable; generate an ephemeral id below.
  }
  const id = `mob_${Date.now().toString(36)}_${randomHex(12)}`;
  cachedClientId = id;
  try {
    await AsyncStorage.setItem(CLIENT_ID_KEY, id);
  } catch {
    // Best-effort persistence
  }
  return id;
}

async function getPhoneClientSecret(): Promise<string> {
  if (cachedClientSecret) return cachedClientSecret;
  try {
    const existing = Platform.OS === "web"
      ? await AsyncStorage.getItem(CLIENT_SECRET_KEY)
      : await SecureStore.getItemAsync(CLIENT_SECRET_KEY);
    if (existing && existing.trim()) {
      cachedClientSecret = existing.trim();
      return cachedClientSecret;
    }
  } catch {
    // Fall through and generate a new secret.
  }
  const secret = randomHex(32);
  cachedClientSecret = secret;
  try {
    if (Platform.OS === "web") await AsyncStorage.setItem(CLIENT_SECRET_KEY, secret);
    else await SecureStore.setItemAsync(CLIENT_SECRET_KEY, secret);
  } catch {
    // Best-effort persistence
  }
  return secret;
}

/**
 * Stable `(clientId, clientProof)` for this phone installation. The secret stays on the phone;
 * Hub and computers store only `hashPhoneProof(clientProof)` so rows merge only when proven to
 * be the same phone install.
 */
export async function getPhoneIdentity(): Promise<{ clientId: string; clientProof: string }> {
  const clientId = await getPhoneClientId();
  const clientSecret = await getPhoneClientSecret();
  return { clientId, clientProof: computePhoneProof(clientId, clientSecret) };
}

/** Test helper to clear the in-memory cached clientId & clientSecret between tests. */
export function resetPhoneClientIdForTests(): void {
  cachedClientId = undefined;
  cachedClientSecret = undefined;
}
