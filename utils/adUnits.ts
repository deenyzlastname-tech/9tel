import { TestIds } from "react-native-google-mobile-ads";

// Development builds always use Google's test ads. Production ids come from the
// AdMob console. The rewarded id is read from EXPO_PUBLIC_ADMOB_REWARDED_ID
// (set it in your EAS build env); until it is set, rewarded ads stay hidden.
export const INTERSTITIAL_UNIT_ID = __DEV__ ? TestIds.INTERSTITIAL : "ca-app-pub-4516568539037938/4288649621";
export const REWARDED_UNIT_ID = __DEV__ ? TestIds.REWARDED : process.env.EXPO_PUBLIC_ADMOB_REWARDED_ID || "";
