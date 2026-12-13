import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import { LinearGradient } from "expo-linear-gradient";
import { ArrowUp, Bot, MessageSquareText, RotateCcw, Sparkles, Trash2 } from "lucide-react-native";
import {
  askAssistant,
  clearHistory,
  loadHistory,
  newMessageId,
  type AssistantMessage,
} from "@/services/assistant";
import { TAB_BAR_HEIGHT } from "@/constants/layout";
import { themedStyles, themeColor, useThemeVersion } from "@/theme";
import { tr } from "@/utils/tr";
import { useTranslation } from "react-i18next";

const SUGGESTIONS = [
  "What phone am I using?",
  "Is my battery or storage running low?",
  "Is my internet connection good enough for calls?",
  "Why might I miss incoming call notifications?",
  "Help me write a polite text message",
];

export default function AssistantScreen() {
  useTranslation();
  useThemeVersion();
  const [messages, setMessages] = useState<AssistantMessage[] | null>(null);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const [status, setStatus] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const listRef = useRef<FlatList<AssistantMessage>>(null);
  const messagesRef = useRef<AssistantMessage[]>([]);

  const commit = useCallback((next: AssistantMessage[]) => {
    messagesRef.current = next;
    setMessages(next);
  }, []);

  useEffect(() => {
    loadHistory()
      .then((history) => commit(history))
      .catch((e) => {
        commit([]);
        setErrorText((e as Error).message);
      });
  }, [commit]);

  const scrollToEnd = () => setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);

  const send = async (raw: string) => {
    const text = raw.trim();
    if (!text || thinking || messages === null) return;
    setInput("");
    setErrorText(null);
    // Drop an earlier failed attempt so a retry doesn't duplicate it.
    const base = messagesRef.current.filter((m) => !m.failed);
    const userMessage: AssistantMessage = { id: newMessageId(), role: "user", content: text, createdAt: new Date().toISOString() };
    const withUser = [...base, userMessage];
    commit(withUser);
    setThinking(true);
    setStatus("");
    scrollToEnd();
    try {
      const reply = await askAssistant(text, setStatus);
      commit([...messagesRef.current, { id: newMessageId(), role: "assistant", content: reply, createdAt: new Date().toISOString() }]);
    } catch (e) {
      commit(messagesRef.current.map((m) => (m.id === userMessage.id ? { ...m, failed: true } : m)));
      setErrorText((e as Error).message || tr("Something went wrong. Please try again."));
    } finally {
      setThinking(false);
      scrollToEnd();
    }
  };

  const retry = () => {
    const failed = [...messagesRef.current].reverse().find((m) => m.failed);
    if (!failed) return;
    setErrorText(null);
    send(failed.content);
  };

  const clearChat = () => {
    setErrorText(null);
    messagesRef.current = [];
    setMessages([]);
    clearHistory().catch((e) => setErrorText((e as Error).message));
  };

  const empty = messages !== null && messages.length === 0;
  const canSend = input.trim().length > 0 && !thinking;

  return (
    <SafeAreaView style={s.safe} edges={["top"]}>
      <View style={s.header}>
        <LinearGradient colors={["#2B2478", "#5F56C6"]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={s.logo}>
          <Bot size={22} color="#FFF" />
        </LinearGradient>
        <View style={s.titleWrap}>
          <Text style={s.title}>{tr("AI Assistant")}</Text>
          <Text style={s.sub}>{tr("Lightweight OpenClaw agent")}</Text>
        </View>
        {!empty && messages !== null && (
          <Pressable accessibilityRole="button" accessibilityLabel={tr("Clear chat")} onPress={clearChat} style={s.iconButton}>
            <Trash2 size={19} color={themeColor("#5147AF")} />
          </Pressable>
        )}
        <Pressable accessibilityRole="button" accessibilityLabel={tr("SMS inbox")} onPress={() => router.push("/(screens)/sms")} style={s.iconButton}>
          <MessageSquareText size={20} color={themeColor("#5147AF")} />
        </Pressable>
      </View>

      <KeyboardAvoidingView style={s.flex} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={Platform.OS === "ios" ? 0 : 0}>
        {messages === null ? (
          <View style={s.center}><ActivityIndicator color={themeColor("#5F56C6")} /></View>
        ) : empty ? (
          <ScrollView contentContainerStyle={s.welcome} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            <LinearGradient colors={["#2B2478", "#5F56C6"]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={s.welcomeLogo}>
              <Sparkles size={32} color="#FCC200" />
            </LinearGradient>
            <Text style={s.welcomeTitle}>{tr("How can I help you today?")}</Text>
            <Text style={s.welcomeCopy}>{tr("Ask about your phone, your connection, or anything else. I can check basic facts about this phone (model, battery, storage, connection, app status) to help. I can’t see your contacts, messages, location or 9tel account.")}</Text>
            <View style={s.chips}>
              {SUGGESTIONS.map((suggestion) => (
                <Pressable key={suggestion} onPress={() => send(tr(suggestion))} style={({ pressed }) => [s.chip, pressed && s.chipPressed]}>
                  <Text style={s.chipText}>{tr(suggestion)}</Text>
                </Pressable>
              ))}
            </View>
          </ScrollView>
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(item) => item.id}
            contentContainerStyle={s.list}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
            renderItem={({ item }) => {
              const mine = item.role === "user";
              return (
                <View style={[s.bubbleRow, mine ? s.rowMine : s.rowTheirs]}>
                  <View style={[s.bubble, mine ? s.bubbleMine : s.bubbleTheirs, item.failed && s.bubbleFailed]}>
                    <Text selectable style={[s.bubbleText, mine && s.bubbleTextMine]}>{item.content}</Text>
                  </View>
                </View>
              );
            }}
            ListFooterComponent={
              <View>
                {thinking && (
                  <View style={[s.bubbleRow, s.rowTheirs]}>
                    <View style={[s.bubble, s.bubbleTheirs, s.typing]}>
                      <ActivityIndicator size="small" color={themeColor("#5F56C6")} />
                      <Text style={s.typingText}>{status || tr("Thinking…")}</Text>
                    </View>
                  </View>
                )}
                {errorText && !thinking && (
                  <Pressable onPress={retry} style={s.errorBanner}>
                    <Text style={s.errorText}>{errorText}</Text>
                    <View style={s.retryRow}>
                      <RotateCcw size={13} color="#B8403B" />
                      <Text style={s.errorRetry}>{tr("Tap to retry")}</Text>
                    </View>
                  </Pressable>
                )}
              </View>
            }
          />
        )}

        <View style={s.composer}>
          <TextInput
            value={input}
            onChangeText={setInput}
            placeholder={tr("Ask the assistant…")}
            placeholderTextColor={themeColor("#9995A8")}
            style={s.input}
            multiline
            maxLength={2000}
            editable={messages !== null}
            onSubmitEditing={() => send(input)}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tr("Send")}
            disabled={!canSend}
            onPress={() => send(input)}
            style={[s.send, !canSend && s.sendDisabled]}
          >
            <ArrowUp size={20} color="#FFF" />
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const s = themedStyles({
  safe: { flex: 1, backgroundColor: "#F8F8FD" },
  flex: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 20, paddingTop: 11, paddingBottom: 10 },
  logo: { height: 46, width: 46, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  titleWrap: { flex: 1, marginLeft: 12 },
  title: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 22 },
  sub: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 12, marginTop: 1 },
  iconButton: { height: 42, width: 42, borderRadius: 15, backgroundColor: "#EEECFF", alignItems: "center", justifyContent: "center", marginLeft: 8 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  welcome: { flexGrow: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 24, paddingBottom: 24 },
  welcomeLogo: { height: 72, width: 72, borderRadius: 26, alignItems: "center", justifyContent: "center" },
  welcomeTitle: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 20, marginTop: 18, textAlign: "center" },
  welcomeCopy: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 12.5, textAlign: "center", marginTop: 4, lineHeight: 19 },
  chips: { marginTop: 22, width: "100%" },
  chip: { backgroundColor: "#FFF", borderRadius: 16, borderWidth: 1, borderColor: "#E4E1F7", paddingHorizontal: 16, paddingVertical: 12, marginBottom: 9 },
  chipPressed: { backgroundColor: "#EEECFF" },
  chipText: { color: "#302C4C", fontFamily: "Poppins-Medium", fontSize: 12.5 },
  list: { paddingHorizontal: 14, paddingTop: 8, paddingBottom: 12, flexGrow: 1 },
  bubbleRow: { flexDirection: "row", marginBottom: 8 },
  rowMine: { justifyContent: "flex-end" },
  rowTheirs: { justifyContent: "flex-start" },
  bubble: { maxWidth: "84%", borderRadius: 20, paddingHorizontal: 14, paddingVertical: 10 },
  bubbleMine: { backgroundColor: "#5F56C6", borderBottomRightRadius: 6 },
  bubbleTheirs: { backgroundColor: "#FFF", borderBottomLeftRadius: 6 },
  bubbleFailed: { backgroundColor: "#C9625D" },
  bubbleText: { color: "#302C4C", fontFamily: "Poppins-Regular", fontSize: 13.5, lineHeight: 20 },
  bubbleTextMine: { color: "#FFF" },
  typing: { flexDirection: "row", alignItems: "center" },
  typingText: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 12, marginLeft: 8 },
  errorBanner: { backgroundColor: "#FFE6E4", borderRadius: 14, padding: 12, marginTop: 4 },
  errorText: { color: "#B8403B", fontFamily: "Poppins-Regular", fontSize: 12 },
  retryRow: { flexDirection: "row", alignItems: "center", marginTop: 4 },
  errorRetry: { color: "#B8403B", fontFamily: "Poppins-SemiBold", fontSize: 11.5, marginLeft: 5 },
  composer: { flexDirection: "row", alignItems: "flex-end", paddingHorizontal: 14, paddingTop: 8, paddingBottom: TAB_BAR_HEIGHT + 8, backgroundColor: "#F8F8FD" },
  input: { flex: 1, maxHeight: 120, minHeight: 46, borderRadius: 23, backgroundColor: "#FFF", paddingHorizontal: 18, paddingTop: 13, paddingBottom: 12, color: "#211B59", fontFamily: "Poppins-Regular", fontSize: 13.5 },
  send: { height: 46, width: 46, borderRadius: 23, backgroundColor: "#5F56C6", alignItems: "center", justifyContent: "center", marginLeft: 8 },
  sendDisabled: { backgroundColor: "#C3BFE6" },
});
