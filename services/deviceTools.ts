import { AppState, Appearance, Dimensions, PixelRatio, Platform } from "react-native";
import Constants from "expo-constants";
import NetInfo from "@react-native-community/netinfo";
import * as Notifications from "expo-notifications";
import * as Battery from "expo-battery";
import * as FileSystem from "expo-file-system";

// Tools the AI Assistant may run ON THIS PHONE. The server never connects into
// the device: it asks, the app answers from local APIs and sends the result
// back over the normal authenticated request. Everything here is read-only and
// coarse (no contacts, messages, location, SSID, installed apps or identifiers).

export const DEVICE_TOOL_NAMES = ["device_info", "network_status", "battery_status", "storage_status", "app_status"] as const;
export type DeviceToolName = (typeof DEVICE_TOOL_NAMES)[number];

const isTool = (name: string): name is DeviceToolName => (DEVICE_TOOL_NAMES as readonly string[]).includes(name);

function deviceInfo() {
  const { width, height } = Dimensions.get("screen");
  const android = Platform.OS === "android" ? (Platform.constants as any) : null;
  const ios = Platform.OS === "ios" ? (Platform.constants as any) : null;
  let timeZone: string | undefined;
  let locale: string | undefined;
  try {
    const options = Intl.DateTimeFormat().resolvedOptions();
    timeZone = options.timeZone;
    locale = options.locale;
  } catch {}
  return {
    os: Platform.OS,
    osVersion: String(Platform.Version),
    manufacturer: android?.Manufacturer ?? (ios ? "Apple" : undefined),
    brand: android?.Brand,
    model: android?.Model,
    iosInterface: ios?.interfaceIdiom,
    screen: { width: Math.round(width), height: Math.round(height), pixelRatio: PixelRatio.get(), fontScale: PixelRatio.getFontScale() },
    colorScheme: Appearance.getColorScheme() ?? "unknown",
    locale,
    timeZone,
    localTime: new Date().toString(),
    appVersion: Constants.expoConfig?.version,
  };
}

async function networkStatus() {
  const state = await NetInfo.fetch();
  const details: any = state.details ?? {};
  return {
    type: state.type,
    isConnected: state.isConnected,
    isInternetReachable: state.isInternetReachable,
    cellularGeneration: state.type === "cellular" ? details.cellularGeneration ?? null : undefined,
    isMetered: details.isConnectionExpensive ?? null,
  };
}

const BATTERY_STATES: Record<number, string> = { 0: "unknown", 1: "unplugged", 2: "charging", 3: "full" };

async function batteryStatus() {
  const [level, state, lowPower] = await Promise.all([
    Battery.getBatteryLevelAsync(),
    Battery.getBatteryStateAsync(),
    Battery.isLowPowerModeEnabledAsync().catch(() => null),
  ]);
  return {
    levelPercent: level >= 0 ? Math.round(level * 100) : null, // -1 means unavailable (e.g. simulator)
    state: BATTERY_STATES[state as number] ?? "unknown",
    lowPowerMode: lowPower,
  };
}

const toGb = (bytes: number) => Math.round((bytes / 1e9) * 10) / 10;

async function storageStatus() {
  const [free, total] = await Promise.all([FileSystem.getFreeDiskStorageAsync(), FileSystem.getTotalDiskCapacityAsync()]);
  return { freeGb: toGb(free), totalGb: toGb(total), usedPercent: total > 0 ? Math.round(((total - free) / total) * 100) : null };
}

async function appStatus() {
  let notifications: string = "unknown";
  try {
    const permission = await Notifications.getPermissionsAsync();
    notifications = permission.granted ? "granted" : permission.canAskAgain ? "not granted (can ask)" : "denied";
  } catch {}
  return { appState: AppState.currentState, notificationPermission: notifications };
}

/** Runs one requested tool; unknown names are refused, errors never throw. */
export async function runDeviceTool(name: string): Promise<unknown> {
  if (!isTool(name)) return { error: "unsupported tool" };
  try {
    if (name === "device_info") return deviceInfo();
    if (name === "network_status") return await networkStatus();
    if (name === "battery_status") return await batteryStatus();
    if (name === "storage_status") return await storageStatus();
    return await appStatus();
  } catch {
    return { error: "the phone could not read this" };
  }
}
