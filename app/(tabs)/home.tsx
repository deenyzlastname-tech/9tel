import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient as SvgGradient, Rect, Stop } from "react-native-svg";
import { router, useFocusEffect } from "expo-router";
import { Activity, ArrowUp, BadgeCheck, Ban, Crown, Hash, PhoneForwarded, Sparkles, Wallet } from "lucide-react-native";
import { useLoginContext } from "@/context/LoginProvider";
import KeypadFab from "@/components/KeypadFab";
import CallNotificationsBell from "@/components/CallNotificationsBell";
import GetNumberFlow, { type GetNumberFlowHandle } from "@/components/GetNumberFlow";
import { setPendingAsk } from "@/services/askHandoff";
import { getRewardedStatus, watchRewardedAd, type RewardedStatus } from "@/services/rewardedAd";
import { getCreditsBalance, type CreditsBalance } from "@/services/credits";
import { getMyNumber } from "@/services/numbers";
import { formatCents } from "@/constants/creditPacks";
import { FAB_CLEARANCE } from "@/constants/layout";
import { themedStyles, themeColor, useThemeVersion } from "@/theme";
import { tr } from "@/utils/tr";
import { useTranslation } from "react-i18next";

// Card background gradient, drawn with react-native-svg (already required by the icon
// library) so Home doesn't depend on an extra native module being in the installed build.
function GradientBackground() {
  return (
    <Svg style={StyleSheet.absoluteFill} width="100%" height="100%" preserveAspectRatio="none">
      <Defs>
        <SvgGradient id="balanceGradient" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#5F56C6" />
          <Stop offset="1" stopColor="#3B2F9E" />
        </SvgGradient>
      </Defs>
      <Rect x="0" y="0" width="100%" height="100%" fill="url(#balanceGradient)" />
    </Svg>
  );
}

type Service = { label: string; icon: any; bg: string; fg: string; onPress: () => void };

export default function Home() {
  useTranslation();
  useThemeVersion();
  const { user } = useLoginContext();
  const [balance, setBalance] = useState<CreditsBalance | null>(null);
  const [balanceError, setBalanceError] = useState(false);
  const [rewarded, setRewarded] = useState<RewardedStatus | null>(null);
  const [watching, setWatching] = useState(false);
  const [rewardNote, setRewardNote] = useState("");
  const [myNumber, setMyNumber] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const getNumberRef = useRef<GetNumberFlowHandle>(null);

  const load = useCallback(async () => {
    setBalanceError(false);
    const [balanceResult, numberResult] = await Promise.allSettled([getCreditsBalance(), getMyNumber()]);
    if (balanceResult.status === "fulfilled") setBalance(balanceResult.value);
    else setBalanceError(true);
    setMyNumber(numberResult.status === "fulfilled" ? numberResult.value : null);
  }, []);

  useFocusEffect(useCallback(() => { load(); getRewardedStatus().then(setRewarded); }, [load]));

  const watchAd = async () => {
    if (!rewarded || watching) return;
    setWatching(true);
    setRewardNote("");
    const result = await watchRewardedAd(rewarded.userId);
    setWatching(false);
    if (result === "earned") {
      setRewardNote(tr("Thanks! Your credit is being added…"));
      // Google confirms the view to our server a moment after the ad closes.
      for (const wait of [2500, 5000, 8000]) {
        await new Promise((r) => setTimeout(r, wait));
        await load();
      }
      getRewardedStatus().then(setRewarded);
      setRewardNote("");
    } else if (result === "unavailable") {
      setRewardNote(tr("No ad is available right now. Try again in a moment."));
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const firstName = (user?.fullName || "there").split(" ")[0];
  const minutes = balance && balance.ratePerMinuteCents > 0 ? Math.floor(balance.balanceCents / balance.ratePerMinuteCents) : null;

  const services: Service[] = [
    { label: tr("Virtual Number"), icon: Hash, bg: "#E5E0FF", fg: "#5147AF", onPress: () => getNumberRef.current?.start() },
    { label: tr("Calling Plans"), icon: Crown, bg: "#FFF0CC", fg: "#B8860B", onPress: () => router.push("/(tabs)/(sub-tabs)/calling-plan") },
    { label: tr("Top Up"), icon: Wallet, bg: "#DDF4EA", fg: "#2EAF7D", onPress: () => router.push("/(tabs)/(sub-tabs)/calling-plan") },
    { label: tr("Caller ID"), icon: BadgeCheck, bg: "#FFE6E4", fg: "#D9534F", onPress: () => router.push("/(tabs)/(sub-tabs)/settings") },
    { label: tr("Call Stats"), icon: Activity, bg: "#EDE4FF", fg: "#7A55D6", onPress: () => router.push("/(tabs)/stats") },
    { label: tr("Forwarding"), icon: PhoneForwarded, bg: "#E0ECFF", fg: "#3F6FD8", onPress: () => router.push("/(tabs)/(sub-tabs)/call-forwarding") },
    { label: tr("Blacklist"), icon: Ban, bg: "#FFE3E0", fg: "#D64B45", onPress: () => router.push("/(tabs)/(sub-tabs)/blocked-numbers") },
    { label: tr("Assistant"), icon: Sparkles, bg: "#E5E0FF", fg: "#5147AF", onPress: () => router.push("/(tabs)/messages") },
  ];

  const [ask, setAsk] = useState("");
  const submitAsk = () => {
    const text = ask.trim();
    if (!text) return;
    setPendingAsk(text);
    setAsk("");
    router.push("/(tabs)/messages");
  };

  return (
    <SafeAreaView style={s.safe} edges={["top"]}>
      <ScrollView
        contentContainerStyle={s.page}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={themeColor("#5F56C6")} />}
      >
        <View style={s.topbar}>
          <View>
            <Text style={s.hello}>{tr("Hello, {{name}} 👋", { name: firstName })}</Text>
            <Text style={s.sub}>{tr("Welcome back")}</Text>
          </View>
          <View style={s.topActions}>
            <CallNotificationsBell />
          </View>
        </View>

        <View style={s.askBar}>
          <Sparkles size={18} color={themeColor("#5F56C6")} />
          <TextInput
            value={ask}
            onChangeText={setAsk}
            onSubmitEditing={submitAsk}
            returnKeyType="send"
            maxLength={2000}
            placeholder={tr("Ask Aboki…")}
            placeholderTextColor={themeColor("#85829B")}
            accessibilityLabel={tr("Ask Aboki")}
            style={s.askInput}
          />
          <Pressable accessibilityRole="button" accessibilityLabel={tr("Send")} disabled={!ask.trim()} onPress={submitAsk} style={[s.askSend, !ask.trim() && { opacity: 0.4 }]}>
            <ArrowUp size={16} color="#FFF" />
          </Pressable>
        </View>

        <View style={s.card}>
          <View style={s.cardInner}>
          <GradientBackground />
          <View style={s.cardTop}>
            <Text style={s.cardLabel}>{tr("Available balance")}</Text>
            {user?.isPremium === true && (
              <View style={s.chip}><Crown size={11} color={themeColor("#FFE29A")} /><Text style={s.chipText}>{tr("Airbundle active")}</Text></View>
            )}
          </View>

          {balance ? (
            <>
              <Text style={s.amount}>{formatCents(balance.balanceCents)}</Text>
              <Text style={s.cardHint}>{minutes !== null ? tr("≈ {{minutes}} min to mobile networks", { minutes }) : tr("Prepaid credit")}</Text>
            </>
          ) : balanceError ? (
            <>
              <Text style={s.amount}>—</Text>
              <Pressable onPress={load}><Text style={s.retry}>{tr("Couldn't load balance · Tap to retry")}</Text></Pressable>
            </>
          ) : (
            <View style={s.loadingBalance}><ActivityIndicator color={themeColor("#FFF")} /></View>
          )}

          <View style={s.cardBottom}>
            <View style={s.numberBox}>
              <Text style={s.numberLabel}>{tr("Your 9tel number")}</Text>
              <Text style={s.numberValue} numberOfLines={1}>{myNumber ?? tr("Not set up yet")}</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel={tr("Top up balance")} onPress={() => router.push("/(tabs)/(sub-tabs)/calling-plan")} style={s.topUp}>
              <Text style={s.topUpText}>{tr("Top up")}</Text>
            </Pressable>
          </View>
          </View>
        </View>

        {rewarded?.enabled && rewarded.remainingToday > 0 && (
          <Pressable accessibilityRole="button" disabled={watching} onPress={watchAd} style={[s.adCard, watching && { opacity: 0.6 }]}>
            <Sparkles size={20} color={themeColor("#5F56C6")} />
            <View style={{ flex: 1 }}>
              <Text style={s.adTitle}>{tr("Watch a short ad, get free credit")}</Text>
              <Text style={s.adNote}>{rewardNote || tr("Earn {{amount}} per ad · {{left}} left today", { amount: formatCents(rewarded.cents), left: rewarded.remainingToday })}</Text>
            </View>
          </Pressable>
        )}

        <Text style={s.heading}>{tr("Services")}</Text>
        <View style={s.grid}>
          {services.map(({ label, icon, bg, fg, onPress }) => {
            const Icon = icon || Sparkles;
            return (
            <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={s.tile}>
              <View style={[s.tileIcon, { backgroundColor: bg }]}><Icon size={22} color={fg} /></View>
              <Text style={s.tileLabel} numberOfLines={2}>{label}</Text>
            </Pressable>
            );
          })}
        </View>
      </ScrollView>
      <GetNumberFlow ref={getNumberRef} onPurchased={load} />
      <KeypadFab />
    </SafeAreaView>
  );
}

const s = themedStyles({
  safe: { flex: 1, backgroundColor: "#F8F8FD" },
  page: { paddingHorizontal: 20, paddingTop: 8, paddingBottom: FAB_CLEARANCE },
  topbar: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 20 },
  hello: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 21 },
  sub: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 11.5, marginTop: 1 },
  topActions: { flexDirection: "row", alignItems: "center", gap: 10 },
  askBar: { flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: "#FFF", borderRadius: 18, borderWidth: 1, borderColor: "#E4E1F7", paddingLeft: 14, paddingRight: 6, paddingVertical: 6, marginBottom: 16 },
  askInput: { flex: 1, color: "#211B59", fontFamily: "Poppins-Regular", fontSize: 14, paddingVertical: 6 },
  askSend: { height: 34, width: 34, borderRadius: 17, backgroundColor: "#5F56C6", alignItems: "center", justifyContent: "center" },
  adCard: { flexDirection: "row", alignItems: "center", gap: 12, backgroundColor: "#EEECFF", borderRadius: 18, padding: 14, marginBottom: 16 },
  adTitle: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 14 },
  adNote: { color: "#5147AF", fontFamily: "Poppins-Regular", fontSize: 12, marginTop: 2 },
  card: { borderRadius: 26, backgroundColor: "#3B2F9E", shadowColor: "#3B2F9E", shadowOpacity: 0.3, shadowRadius: 18, shadowOffset: { width: 0, height: 10 }, elevation: 8 },
  cardInner: { borderRadius: 26, padding: 20, overflow: "hidden" },
  cardTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  cardLabel: { color: "#D9D5FF", fontFamily: "Poppins-Medium", fontSize: 12 },
  chip: { flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: "rgba(255,255,255,0.16)", borderRadius: 10, paddingHorizontal: 8, paddingVertical: 3 },
  chipText: { color: "#FFF", fontFamily: "Poppins-Medium", fontSize: 10 },
  amount: { color: "#FFF", fontFamily: "Poppins-Bold", fontSize: 38, marginTop: 6, lineHeight: 48 },
  cardHint: { color: "#C9C4F5", fontFamily: "Poppins-Regular", fontSize: 11.5 },
  retry: { color: "#FFE29A", fontFamily: "Poppins-Medium", fontSize: 11.5 },
  loadingBalance: { height: 66, alignItems: "flex-start", justifyContent: "center" },
  cardBottom: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 18, paddingTop: 14, borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.16)" },
  numberBox: { flex: 1, marginRight: 12 },
  numberLabel: { color: "#C9C4F5", fontFamily: "Poppins-Regular", fontSize: 10 },
  numberValue: { color: "#FFF", fontFamily: "Poppins-SemiBold", fontSize: 14, marginTop: 1 },
  topUp: { backgroundColor: "#FFF", borderRadius: 14, paddingHorizontal: 18, paddingVertical: 10 },
  topUpText: { color: "#4B41B5", fontFamily: "Poppins-SemiBold", fontSize: 12.5 },
  heading: { color: "#908CA2", fontFamily: "Poppins-SemiBold", fontSize: 11, letterSpacing: 1, marginTop: 28, marginBottom: 12, textTransform: "uppercase" },
  grid: { flexDirection: "row", flexWrap: "wrap", rowGap: 18 },
  tile: { width: "25%", alignItems: "center", paddingHorizontal: 2 },
  tileIcon: { height: 56, width: 56, borderRadius: 19, alignItems: "center", justifyContent: "center" },
  tileLabel: { color: "#302C4C", fontFamily: "Poppins-Medium", fontSize: 10.5, textAlign: "center", marginTop: 7 },
});
