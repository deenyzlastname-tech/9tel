import { AdEventType, RewardedAd, RewardedAdEventType } from "react-native-google-mobile-ads";
import { authedJson } from "@/services/http";
import { REWARDED_UNIT_ID } from "@/utils/adUnits";

export type RewardedStatus = { userId: string; enabled: boolean; cents: number; remainingToday: number; dailyMax: number };

export async function getRewardedStatus(): Promise<RewardedStatus | null> {
  if (!REWARDED_UNIT_ID) return null;
  try {
    return await authedJson<RewardedStatus>("/api/v1/rewards/ad/status");
  } catch {
    return null;
  }
}

export type WatchResult = "earned" | "closed" | "unavailable";

// Loads and shows a rewarded ad. The credit itself is added by the server when
// AdMob confirms the view (server-side verification), never by the app.
export function watchRewardedAd(userId: string): Promise<WatchResult> {
  return new Promise((resolve) => {
    if (!REWARDED_UNIT_ID) return resolve("unavailable");
    const ad = RewardedAd.createForAdRequest(REWARDED_UNIT_ID, {
      requestNonPersonalizedAdsOnly: true,
      serverSideVerificationOptions: { userId },
    });
    let earned = false;
    const offs: Array<() => void> = [];
    const finish = (r: WatchResult) => {
      clearTimeout(timer);
      offs.forEach((off) => off());
      resolve(r);
    };
    const timer = setTimeout(() => finish("unavailable"), 15000);
    offs.push(
      ad.addAdEventListener(RewardedAdEventType.LOADED, () => {
        clearTimeout(timer);
        ad.show().catch(() => finish("unavailable"));
      }),
      ad.addAdEventListener(RewardedAdEventType.EARNED_REWARD, () => { earned = true; }),
      ad.addAdEventListener(AdEventType.CLOSED, () => finish(earned ? "earned" : "closed")),
      ad.addAdEventListener(AdEventType.ERROR, () => finish("unavailable")),
    );
    ad.load();
  });
}
