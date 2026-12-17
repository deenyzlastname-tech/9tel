import { AdEventType, InterstitialAd } from "react-native-google-mobile-ads";
import { canShowInterstitial, markInterstitialShown } from "@/utils/adFrequency";
import { INTERSTITIAL_UNIT_ID } from "@/utils/adUnits";

const GIVE_UP_MS = 4000;

// Shows one interstitial when the app-wide frequency gate allows it. Always
// resolves (ad closed, failed, no fill or timed out) so callers can navigate
// afterwards without ever being left waiting on an ad.
export async function showInterstitialIfAllowed(): Promise<void> {
  if (!(await canShowInterstitial())) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const ad = InterstitialAd.createForAdRequest(INTERSTITIAL_UNIT_ID, { requestNonPersonalizedAdsOnly: true });
    const offs: Array<() => void> = [];
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      offs.forEach((off) => off());
      resolve();
    };
    const timer = setTimeout(finish, GIVE_UP_MS);
    offs.push(
      ad.addAdEventListener(AdEventType.LOADED, () => {
        clearTimeout(timer); // once it is showing, wait for the person to close it
        markInterstitialShown();
        ad.show().catch(finish);
      }),
      ad.addAdEventListener(AdEventType.CLOSED, finish),
      ad.addAdEventListener(AdEventType.ERROR, finish),
    );
    ad.load();
  });
}
