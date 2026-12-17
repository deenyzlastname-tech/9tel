import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  Share,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { LinearGradient } from "expo-linear-gradient";
import { ArrowDown, ArrowUp, Calendar, Check, Clock, Copy, Cpu, Edit3, FileText, Folder, Lock, Mail, MessageSquare, Plus, RefreshCw, RotateCcw, Share2, ShieldCheck, Smartphone, Sparkles, Square, Trash2, X } from "lucide-react-native";
import {
  askAssistant,
  deleteChat,
  friendlyError,
  getChats,
  getUsage,
  openChat,
  startNewChat,
  type ChatInfo,
  type Usage,
  forgetAllNotes,
  forgetNote,
  getMemory,
  getModels,
  getSelectedModel,
  loadHistory,
  newMessageId,
  setSelectedModel,
  undoLast,
  type AiModel,
  type AssistantMessage,
} from "@/services/assistant";
import { takePendingAsk } from "@/services/askHandoff";
import type { ActionRequest } from "@/services/assistantActions";
import { getGrants, importDocuments, removeGrant, type Grant } from "@/services/assistantStorage";
import { connectGoogle, disconnectGoogle, getGoogleStatus, type GoogleStatus } from "@/services/assistantGoogle";
import { dismissSuggestion, loadSuggestions, setSuggestionsEnabled, suggestionsEnabled, type Suggestion } from "@/services/assistantSuggestions";
import { categoryAbility, categoryLabel, getPermissions, revokePermission, type PermissionCategory } from "@/services/assistantPermissions";
import RichText from "@/components/assistant/RichText";
import TypingDots from "@/components/assistant/TypingDots";
import { splitAttachments } from "@/utils/miniMarkdown";
import { TAB_BAR_HEIGHT } from "@/constants/layout";
import { themedStyles, themeColor, useThemeVersion } from "@/theme";
import { tr } from "@/utils/tr";
import { useTranslation } from "react-i18next";

const BRAND = "#5147AF";

// Things Aboki can do, shown on the first screen. Tapping one sends its example.
const CAPABILITIES = [
  { id: "phone", Icon: Smartphone, title: "Check my phone", example: "Is my battery or storage running low?" },
  { id: "files", Icon: Folder, title: "Organize files", example: "Analyze my phone storage and find what takes space" },
  { id: "write", Icon: FileText, title: "Write & plan", example: "Help me plan my day" },
  { id: "msg", Icon: MessageSquare, title: "Send a message", example: "Text someone that I will call back soon" },
  { id: "cal", Icon: Calendar, title: "Calendar", example: "What is on my calendar this week?" },
  { id: "mail", Icon: Mail, title: "Email & Drive", example: "Find my latest emails about invoices" },
] as const;

export default function AssistantScreen() {
  useTranslation();
  useThemeVersion();
  const [messages, setMessages] = useState<AssistantMessage[] | null>(null);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const [status, setStatus] = useState("");
  // The action the assistant proposes, waiting for the user's Approve / Cancel.
  const [proposal, setProposal] = useState<ActionRequest | null>(null);
  const decision = useRef<((answer: "always" | "once" | "deny") => void) | null>(null);
  const callAfterReply = useRef<string | null>(null);
  // Model picker: which AI model answers. The server decides what is offered.
  const [modelOpen, setModelOpen] = useState(false);
  const [models, setModels] = useState<AiModel[]>([]);
  const [defaultModel, setDefaultModel] = useState("");
  const [model, setModel] = useState("");
  const [modelsError, setModelsError] = useState(false);
  const openModels = () => {
    setModelOpen(true);
    setModelsError(false);
    getSelectedModel().then(setModel);
    getGrants().then(setGrants);
    suggestionsEnabled().then(setSuggestOn);
    refreshGoogle();
    loadNotes();
    getUsage().then(setUsage).catch(() => setUsage(null));
    getPermissions().then(setPermissions);
    getModels()
      .then((data) => { setModels(data.models); setDefaultModel(data.default); })
      .catch(() => setModelsError(true));
  };
  const chooseModel = async (id: string) => {
    setModel(id);
    await setSelectedModel(id);
  };
  const activeModel = models.find((m) => m.id === (model || defaultModel))?.id ?? defaultModel;

  // What Aboki may do without asking again, and the folders shared with it.
  const [grants, setGrants] = useState<Grant[]>([]);
  const [permissions, setPermissions] = useState<PermissionCategory[]>([]);
  const revoke = async (name: string) => {
    await removeGrant(name);
    setGrants(await getGrants());
  };
  // Gmail and Drive: one Google sign-in, done in the browser.
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleError, setGoogleError] = useState("");
  const refreshGoogle = () => { getGoogleStatus().then(setGoogle).catch(() => setGoogle(null)); };
  const toggleGoogle = async () => {
    setGoogleBusy(true);
    setGoogleError("");
    try {
      if (google?.connected) await disconnectGoogle();
      else await connectGoogle();
      setGoogle(await getGoogleStatus());
    } catch (e) {
      setGoogleError((e as Error).message || tr("Something went wrong. Please try again."));
    } finally {
      setGoogleBusy(false);
    }
  };
  const takeBack = async (category: PermissionCategory) => {
    await revokePermission(category);
    setPermissions(await getPermissions());
  };
  // What Aboki remembers: notes it saved about the user. Viewable and deletable.
  const [notes, setNotes] = useState<string[] | null>(null);
  const [notesError, setNotesError] = useState(false);
  const loadNotes = () => {
    setNotesError(false);
    getMemory().then(setNotes).catch(() => { setNotes(null); setNotesError(true); });
  };
  const removeNote = async (index: number) => {
    const text = notes?.[index];
    if (text === undefined) return;
    try {
      await forgetNote(index, text);
    } catch (e) {
      setErrorText((e as Error).message);
    }
    loadNotes();
  };
  const clearNotes = () =>
    Alert.alert(tr("Forget everything?"), tr("Aboki will delete all the notes it saved about you. Your chat stays."), [
      { text: tr("Cancel"), style: "cancel" },
      { text: tr("Forget all"), style: "destructive", onPress: () => forgetAllNotes().then(loadNotes).catch((e) => setErrorText((e as Error).message)) },
    ]);
  // Proactive suggestions (worked out on this phone, from allowed sources only).
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [suggestOn, setSuggestOn] = useState(true);
  const refreshSuggestions = useCallback(() => { loadSuggestions().then(setSuggestions).catch(() => setSuggestions([])); }, []);
  const toggleSuggestions = async (on: boolean) => {
    setSuggestOn(on);
    await setSuggestionsEnabled(on);
    if (on) refreshSuggestions(); else setSuggestions([]);
  };
  const tapSuggestion = (sg: Suggestion) => {
    setSuggestions((list) => list.filter((x) => x.id !== sg.id));
    if (sg.urgent) dismissSuggestion(sg);
    send(sg.prompt);
  };
  const hideSuggestion = (sg: Suggestion) => {
    setSuggestions((list) => list.filter((x) => x.id !== sg.id));
    dismissSuggestion(sg);
  };
  // Documents the user attached to the next message (copied to the private folder).
  const [attached, setAttached] = useState<string[]>([]);
  const attach = async () => {
    if (thinking) return;
    try {
      const { imported, note } = await importDocuments(true);
      if (imported.length) setAttached((list) => Array.from(new Set([...list, ...imported])).slice(0, 5));
      if (note) setErrorText(note);
    } catch (e) {
      setErrorText((e as Error).message || tr("Couldn’t add that file. Please try again."));
    }
  };
  const [errorText, setErrorText] = useState<string | null>(null);
  // Older messages that Aboki folded into a summary to stay fast.
  const [summary, setSummary] = useState("");
  const [summaryOpen, setSummaryOpen] = useState(false);
  // Earlier chats.
  const [chatsOpen, setChatsOpen] = useState(false);
  const [chats, setChats] = useState<ChatInfo[] | null>(null);
  const [chatsError, setChatsError] = useState(false);
  const loadChats = () => {
    setChatsError(false);
    getChats().then(setChats).catch(() => { setChats(null); setChatsError(true); });
  };
  const openChats = () => { setChatsOpen(true); setChats(null); loadChats(); };
  // Today's message allowance.
  const [usage, setUsage] = useState<Usage | null>(null);
  const listRef = useRef<FlatList<AssistantMessage>>(null);
  const messagesRef = useRef<AssistantMessage[]>([]);

  const commit = useCallback((next: AssistantMessage[]) => {
    messagesRef.current = next;
    setMessages(next);
  }, []);

  // Reload whenever the tab is shown, so results of scheduled tasks (which
  // arrive while the app is closed) appear without a restart.
  const busy = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (busy.current) return;
      refreshSuggestions();
      loadHistory()
        .then((history) => { if (!busy.current) { commit(history.messages); setSummary(history.summary); } })
        .catch((e) => {
          if (messagesRef.current.length === 0) commit([]);
          setErrorText((e as Error).message);
        });
    }, [commit, refreshSuggestions])
  );

  // A link like 9tel://messages?ask=... only fills the box; the user decides whether to send.
  const params = useLocalSearchParams<{ ask?: string }>();
  useEffect(() => {
    const ask = typeof params.ask === "string" ? params.ask.trim().slice(0, 500) : "";
    if (ask) {
      setInput(ask);
      router.setParams({ ask: undefined });
    }
  }, [params.ask]);

  const confirm = useCallback(
    (request: ActionRequest) =>
      new Promise<"always" | "once" | "deny">((resolve) => {
        decision.current = resolve;
        setProposal(request);
      }),
    []
  );

  const decide = (answer: "always" | "once" | "deny") => {
    decision.current?.(answer);
    decision.current = null;
    setProposal(null);
  };

  // Live answer while it is being written, and Stop.
  const [streamText, setStreamText] = useState("");
  const streamBuf = useRef("");
  const streamTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const onDelta = (text: string) => {
    streamBuf.current = text;
    if (text === "") { // Aboki moved on to using a tool: drop the half-sentence
      if (streamTimer.current) { clearTimeout(streamTimer.current); streamTimer.current = null; }
      setStreamText("");
      return;
    }
    if (!streamTimer.current) {
      streamTimer.current = setTimeout(() => { // ~12 updates a second is plenty
        streamTimer.current = null;
        setStreamText(streamBuf.current);
      }, 80);
    }
  };
  const resetStream = () => {
    if (streamTimer.current) { clearTimeout(streamTimer.current); streamTimer.current = null; }
    streamBuf.current = "";
    setStreamText("");
  };
  const stop = () => {
    setStatus(tr("Stopping…"));
    abortRef.current?.abort();
    if (decision.current) { decision.current("deny"); decision.current = null; setProposal(null); }
  };

  // Follow new messages only while the reader is at the bottom; otherwise show a jump button.
  const nearBottom = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const scrollToEnd = () => {
    nearBottom.current = true;
    setShowJump(false);
    setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
  };
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distance = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    nearBottom.current = distance < 120;
    const far = distance > 320;
    setShowJump((prev) => (prev === far ? prev : far));
  };

  const send = async (raw: string) => {
    const typed = raw.trim();
    if ((!typed && attached.length === 0) || thinking || messages === null) return;
    // Attached files were copied to the private folder; tell Aboki where they are.
    const files = attached.map((f) => `[Attached: ${f}]`).join("\n");
    const text = [typed || (attached.length ? tr("Please look at the attached file.") : ""), files].filter(Boolean).join("\n\n");
    setAttached([]);
    setInput("");
    setErrorText(null);
    // Drop an earlier failed attempt so a retry doesn't duplicate it.
    const base = messagesRef.current.filter((m) => !m.failed);
    const userMessage: AssistantMessage = { id: newMessageId(), role: "user", content: text, createdAt: new Date().toISOString() };
    const withUser = [...base, userMessage];
    commit(withUser);
    setThinking(true);
    busy.current = true;
    setStatus("");
    resetStream();
    const controller = new AbortController();
    abortRef.current = controller;
    scrollToEnd();
    try {
      const reply = await askAssistant(text, {
        onStatus: setStatus,
        onDelta,
        signal: controller.signal,
        confirm,
        openCall: (number) => { callAfterReply.current = number; },
      });
      commit([...messagesRef.current, { id: newMessageId(), role: "assistant", content: reply, createdAt: new Date().toISOString() }]);
    } catch (e) {
      commit(messagesRef.current.map((m) => (m.id === userMessage.id ? { ...m, failed: true } : m)));
      setErrorText(friendlyError(e));
      getUsage().then(setUsage).catch(() => {});
    } finally {
      abortRef.current = null;
      resetStream();
      setThinking(false);
      busy.current = false;
      refreshSuggestions();
      scrollToEnd();
      // An approved call opens only once the assistant's answer is on screen.
      const number = callAfterReply.current;
      callAfterReply.current = null;
      if (number) router.push({ pathname: "/(screens)/call", params: { number } });
    }
  };

  const retry = () => {
    const failed = [...messagesRef.current].reverse().find((m) => m.failed);
    if (!failed) return;
    setErrorText(null);
    send(failed.content);
  };

  // Actions on the latest exchange.
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyReply = async (m: AssistantMessage) => {
    try {
      await Clipboard.setStringAsync(m.content);
      setCopiedId(m.id);
      setTimeout(() => setCopiedId((id) => (id === m.id ? null : id)), 1600);
    } catch {
      setErrorText(tr("Couldn’t copy. Please try again."));
    }
  };
  const shareReply = (m: AssistantMessage) => { Share.share({ message: m.content }).catch(() => {}); };
  // Regenerate and edit both remove the last exchange on the server first, so the saved chat matches.
  const takeBackLast = async (): Promise<string | null> => {
    try {
      const text = await undoLast();
      const list = messagesRef.current;
      const at = [...list].map((m) => m.role).lastIndexOf("user");
      commit(at >= 0 ? list.slice(0, at) : list);
      return text;
    } catch (e) {
      setErrorText((e as Error).message || tr("Couldn’t do that right now. Please try again."));
      return null;
    }
  };
  const regenerate = async () => {
    if (thinking) return;
    const text = await takeBackLast();
    if (text) send(text);
  };
  const editLast = async () => {
    if (thinking) return;
    const text = await takeBackLast();
    if (text === null) return;
    const { text: words, files } = splitAttachments(text);
    setInput(words);
    setAttached(files.map((f) => `imports/${f}`));
  };

  // New chat keeps the current one in the history list.
  const showChat = (list: AssistantMessage[], sum: string) => {
    setErrorText(null);
    setSummaryOpen(false);
    setSummary(sum);
    commit(list);
  };
  const newChat = async () => {
    if (thinking) return;
    try {
      await startNewChat();
      showChat([], "");
    } catch (e) {
      setErrorText(friendlyError(e));
    }
  };
  const pickChat = async (c: ChatInfo) => {
    if (thinking) return;
    setChatsOpen(false);
    if (c.active) return;
    try {
      await openChat(c.id);
      const h = await loadHistory();
      showChat(h.messages, h.summary);
    } catch (e) {
      setErrorText(friendlyError(e));
    }
  };
  const removeChat = (c: ChatInfo) =>
    Alert.alert(tr("Delete this chat?"), c.title, [
      { text: tr("Cancel"), style: "cancel" },
      {
        text: tr("Delete"),
        style: "destructive",
        onPress: async () => {
          try {
            await deleteChat(c.id);
            if (c.active) showChat([], "");
          } catch (e) {
            setErrorText(friendlyError(e));
          }
          loadChats();
        },
      },
    ]);
  const chatTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const same = d.toDateString() === new Date().toDateString();
    return same ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" });
  };

  // A question typed on the Home screen is sent once, as soon as the chat is loaded.
  useEffect(() => {
    if (messages === null || thinking) return;
    const text = takePendingAsk();
    if (text) send(text);
  });

  const empty = messages !== null && messages.length === 0;
  const canSend = (input.trim().length > 0 || attached.length > 0) && !thinking;
  const modelLabel = models.find((m) => m.id === activeModel)?.label;
  const hasFailed = messages?.some((m) => m.failed) ?? false;
  const lastAssistantId = [...(messages ?? [])].reverse().find((m) => m.role === "assistant")?.id;
  const lastUserId = [...(messages ?? [])].reverse().find((m) => m.role === "user")?.id;
  const lastId = messages?.[messages.length - 1]?.id;

  const renderMessage = ({ item }: { item: AssistantMessage }) => {
    if (item.role === "user") {
      const { text, files } = splitAttachments(item.content);
      return (
        <View style={s.rowMine}>
          <View style={[s.bubbleMine, item.failed && s.bubbleFailed]}>
            {files.map((f) => (
              <View key={f} style={s.fileInBubble}>
                <FileText size={14} color="#FFF" />
                <Text numberOfLines={1} style={s.fileInBubbleText}>{f}</Text>
              </View>
            ))}
            {text !== "" && <Text selectable style={s.bubbleTextMine}>{text}</Text>}
          </View>
          {item.id === lastUserId && lastId === lastAssistantId && !thinking && !item.failed && (
            <Pressable accessibilityRole="button" accessibilityLabel={tr("Edit message")} onPress={editLast} style={s.editLink} hitSlop={8}>
              <Edit3 size={13} color={themeColor("#85829B")} />
              <Text style={s.actionText}>{tr("Edit")}</Text>
            </Pressable>
          )}
          {item.failed && (
            <Pressable accessibilityRole="button" onPress={retry} style={s.notSent} hitSlop={8}>
              <RotateCcw size={12} color="#B8403B" />
              <Text style={s.notSentText}>{tr("Not sent. Tap to retry")}</Text>
            </Pressable>
          )}
        </View>
      );
    }
    return (
      <View style={s.rowTheirs}>
        <LinearGradient colors={["#2B2478", "#5F56C6"]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={s.miniAvatar}>
          <Sparkles size={14} color="#FCC200" />
        </LinearGradient>
        <View style={s.replyBody}>
          <RichText text={item.content} />
          {item.id === lastAssistantId && lastId === item.id && !thinking && (
            <View style={s.actions}>
              <Pressable accessibilityRole="button" accessibilityLabel={tr("Copy reply")} onPress={() => copyReply(item)} style={s.actionButton} hitSlop={6}>
                {copiedId === item.id ? <Check size={16} color={themeColor("#2E9E6B")} /> : <Copy size={16} color={themeColor("#85829B")} />}
                <Text style={s.actionText}>{copiedId === item.id ? tr("Copied") : tr("Copy")}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel={tr("Share reply")} onPress={() => shareReply(item)} style={s.actionButton} hitSlop={6}>
                <Share2 size={16} color={themeColor("#85829B")} />
                <Text style={s.actionText}>{tr("Share")}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel={tr("Regenerate reply")} onPress={regenerate} style={s.actionButton} hitSlop={6}>
                <RefreshCw size={16} color={themeColor("#85829B")} />
                <Text style={s.actionText}>{tr("Retry")}</Text>
              </Pressable>
            </View>
          )}
        </View>
      </View>
    );
  };

  return (
    <SafeAreaView style={s.safe} edges={["top"]}>
      <View style={s.header}>
        <LinearGradient colors={["#2B2478", "#5F56C6"]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={s.logo}>
          <Sparkles size={20} color="#FCC200" />
        </LinearGradient>
        <View style={s.titleWrap} accessible accessibilityRole="header">
          <Text style={s.title}>{tr("Aboki AI")}</Text>
          <Text style={s.sub}>{tr("Assistant")}</Text>
        </View>
        {messages !== null && (
          <Pressable accessibilityRole="button" accessibilityLabel={tr("Chat history")} onPress={openChats} style={s.iconButton}>
            <Clock size={20} color={themeColor(BRAND)} />
          </Pressable>
        )}
        {!empty && messages !== null && (
          <Pressable accessibilityRole="button" accessibilityLabel={tr("New chat")} onPress={newChat} style={s.iconButton}>
            <Edit3 size={19} color={themeColor(BRAND)} />
          </Pressable>
        )}
        <Pressable accessibilityRole="button" accessibilityLabel={tr("AI model & permissions")} onPress={openModels} style={s.iconButton}>
          <Cpu size={20} color={themeColor(BRAND)} />
        </Pressable>
      </View>

      <KeyboardAvoidingView style={s.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <View style={s.flex}>
          {messages === null ? (
            <View style={s.center}><ActivityIndicator color={themeColor("#5F56C6")} /></View>
          ) : empty ? (
            <ScrollView contentContainerStyle={s.welcome} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
              <Text style={s.greeting}>{tr("Hi, I’m Aboki 👋")}</Text>
              <Text style={s.greetingSub}>{tr("Ask me anything or give me a task. Here are some things I can do:")}</Text>
              <View style={s.grid}>
                {CAPABILITIES.map(({ id, Icon, title, example }) => (
                  <Pressable
                    key={id}
                    accessibilityRole="button"
                    accessibilityLabel={`${tr(title)}. ${tr(example)}`}
                    onPress={() => send(tr(example))}
                    style={({ pressed }) => [s.card, pressed && s.cardPressed]}
                  >
                    <View style={s.cardIcon}><Icon size={20} color={themeColor(BRAND)} /></View>
                    <Text style={s.cardTitle}>{tr(title)}</Text>
                    <Text numberOfLines={2} style={s.cardExample}>{tr(example)}</Text>
                  </Pressable>
                ))}
              </View>
              <Pressable accessibilityRole="button" onPress={openModels} style={s.privacy}>
                <Lock size={13} color={themeColor("#85829B")} />
                <Text style={s.privacyText}>{tr("You choose what Aboki can use. It never sees your 9tel account. Manage in settings.")}</Text>
              </Pressable>
            </ScrollView>
          ) : (
            <>
              <FlatList
                ref={listRef}
                data={messages}
                ListHeaderComponent={summary ? (
                  <Pressable accessibilityRole="button" onPress={() => setSummaryOpen((v) => !v)} style={s.notice}>
                    <Text style={s.noticeTitle}>{tr("Earlier messages were summarized to keep Aboki fast.")}</Text>
                    <Text style={s.noticeLink}>{summaryOpen ? tr("Hide summary") : tr("Show summary")}</Text>
                    {summaryOpen && <Text style={s.noticeBody}>{summary}</Text>}
                  </Pressable>
                ) : null}
                keyExtractor={(item) => item.id}
                contentContainerStyle={s.list}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                onScroll={onScroll}
                scrollEventThrottle={100}
                onContentSizeChange={() => { if (nearBottom.current) listRef.current?.scrollToEnd({ animated: false }); }}
                renderItem={renderMessage}
                ListFooterComponent={
                  <View>
                    {thinking && (
                      <View style={s.rowTheirs} accessibilityLiveRegion="polite">
                        <LinearGradient colors={["#2B2478", "#5F56C6"]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={s.miniAvatar}>
                          <Sparkles size={14} color="#FCC200" />
                        </LinearGradient>
                        {streamText !== "" ? (
                          <View style={s.replyBody}>
                            <RichText text={streamText} />
                          </View>
                        ) : (
                          <View style={s.workingPill}>
                            <TypingDots />
                            <Text style={s.workingText}>{status || tr("Aboki is thinking…")}</Text>
                          </View>
                        )}
                      </View>
                    )}
                    {errorText && !thinking && (
                      <View style={s.errorBanner} accessibilityLiveRegion="polite">
                        <Text style={s.errorText}>{errorText}</Text>
                        <View style={s.errorActions}>
                          {hasFailed && (
                            <Pressable accessibilityRole="button" onPress={retry} style={s.retryRow} hitSlop={8}>
                              <RotateCcw size={13} color="#B8403B" />
                              <Text style={s.errorRetry}>{tr("Try again")}</Text>
                            </Pressable>
                          )}
                          <Pressable accessibilityRole="button" onPress={() => setErrorText(null)} hitSlop={8} style={s.retryRow}>
                            <Text style={s.errorRetry}>{tr("Dismiss")}</Text>
                          </Pressable>
                        </View>
                      </View>
                    )}
                  </View>
                }
              />
              {showJump && (
                <Pressable accessibilityRole="button" accessibilityLabel={tr("Jump to latest")} onPress={scrollToEnd} style={s.jump}>
                  <ArrowDown size={18} color={themeColor(BRAND)} />
                </Pressable>
              )}
            </>
          )}
        </View>

        {messages !== null && !thinking && suggestions.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={s.tipsRow} contentContainerStyle={s.tips}>
            {suggestions.map((sg) => (
              <View key={sg.id} style={[s.tip, sg.urgent && s.tipUrgent]}>
                <Pressable accessibilityRole="button" onPress={() => tapSuggestion(sg)} style={s.tipMain}>
                  <Sparkles size={13} color={themeColor(BRAND)} />
                  <Text style={s.tipText}>{sg.text}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={tr("Hide suggestion")} onPress={() => hideSuggestion(sg)} hitSlop={10} style={s.tipClose}>
                  <X size={13} color={themeColor("#85829B")} />
                </Pressable>
              </View>
            ))}
          </ScrollView>
        )}

        <View style={s.composerWrap}>
          <View style={s.composerCard}>
            {attached.length > 0 && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={s.attachedRow}>
                {attached.map((f) => (
                  <View key={f} style={s.attachedChip}>
                    <FileText size={14} color={themeColor(BRAND)} />
                    <Text numberOfLines={1} style={s.attachedText}>{f.replace(/^imports\//, "")}</Text>
                    <Pressable accessibilityRole="button" accessibilityLabel={tr("Remove attachment")} onPress={() => setAttached((list) => list.filter((x) => x !== f))} hitSlop={10} style={s.attachedClose}>
                      <X size={13} color={themeColor("#85829B")} />
                    </Pressable>
                  </View>
                ))}
              </ScrollView>
            )}
            <TextInput
              value={input}
              onChangeText={setInput}
              placeholder={tr("Message Aboki…")}
              placeholderTextColor={themeColor("#9995A8")}
              style={s.input}
              multiline
              maxLength={2000}
              editable={messages !== null}
              accessibilityLabel={tr("Message Aboki")}
            />
            <View style={s.composerBar}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={tr("Add a document")}
                disabled={thinking || messages === null}
                onPress={attach}
                style={({ pressed }) => [s.attach, pressed && s.cardPressed, (thinking || messages === null) && s.dim]}
              >
                <Plus size={20} color={themeColor(BRAND)} />
              </Pressable>
              {thinking ? (
                <Pressable accessibilityRole="button" accessibilityLabel={tr("Stop")} onPress={stop} style={s.send}>
                  <Square size={14} color="#FFF" fill="#FFF" />
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={tr("Send")}
                  accessibilityState={{ disabled: !canSend }}
                  disabled={!canSend}
                  onPress={() => send(input)}
                  style={[s.send, !canSend && s.sendDisabled]}
                >
                  <ArrowUp size={20} color="#FFF" />
                </Pressable>
              )}
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>

      {/* Chat history */}
      <Modal visible={chatsOpen} transparent animationType="slide" onRequestClose={() => setChatsOpen(false)}>
        <View style={s.scrim}>
          <Pressable style={s.scrimTap} accessibilityLabel={tr("Close")} onPress={() => setChatsOpen(false)} />
          <View style={s.sheet} accessibilityViewIsModal>
            <View style={s.grabber} />
            <View style={s.sheetHeader}>
              <Text style={s.sheetTitle}>{tr("Chats")}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={tr("Close")} onPress={() => setChatsOpen(false)} hitSlop={10} style={s.closeButton}>
                <X size={20} color={themeColor(BRAND)} />
              </Pressable>
            </View>
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={s.sheetScroll}>
              <Pressable accessibilityRole="button" disabled={thinking} onPress={() => { setChatsOpen(false); newChat(); }} style={[s.primaryButton, thinking && { opacity: 0.5 }]}>
                <Text style={s.primaryButtonText}>{tr("New chat")}</Text>
              </Pressable>
              <View style={[s.group, { marginTop: 14 }]}>
                {chats === null && <Text style={[s.rowNote, s.padded]}>{chatsError ? tr("Couldn’t load your chats. Try again in a moment.") : tr("Loading…")}</Text>}
                {chats !== null && chats.length === 0 && <Text style={[s.rowNote, s.padded]}>{tr("No chats yet.")}</Text>}
                {chats?.map((c, i) => (
                  <View key={c.id} style={[s.row, i > 0 && s.rowDivider]}>
                    <Pressable accessibilityRole="button" accessibilityState={{ selected: c.active }} disabled={thinking} onPress={() => pickChat(c)} style={s.rowText}>
                      <Text style={s.rowTitle} numberOfLines={1}>{c.title}</Text>
                      <Text style={s.rowNote}>{c.active ? tr("Open now") : chatTime(c.updatedAt)}</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel={tr("Delete this chat?")} disabled={thinking} onPress={() => removeChat(c)} hitSlop={8} style={s.noteDelete}>
                      <Trash2 size={16} color="#B8403B" />
                    </Pressable>
                  </View>
                ))}
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Settings: model, suggestions, Google, what Aboki may do, shared folders */}
      <Modal visible={modelOpen} transparent animationType="slide" onRequestClose={() => setModelOpen(false)}>
        <View style={s.scrim}>
          <Pressable style={s.scrimTap} accessibilityLabel={tr("Close")} onPress={() => setModelOpen(false)} />
          <View style={s.sheet} accessibilityViewIsModal>
            <View style={s.grabber} />
            <View style={s.sheetHeader}>
              <Text style={s.sheetTitle}>{tr("AI model & permissions")}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={tr("Close")} onPress={() => setModelOpen(false)} hitSlop={10} style={s.closeButton}>
                <X size={20} color={themeColor(BRAND)} />
              </Pressable>
            </View>
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={s.sheetScroll}>
              <Text style={s.section}>{tr("AI model")}</Text>
              <View style={s.group}>
                {models.length === 0 && (
                  <Text style={[s.rowNote, s.padded]}>{modelsError ? tr("Couldn’t load the models. Try again in a moment.") : tr("Loading models…")}</Text>
                )}
                {models.map((m, i) => {
                  const selected = m.id === activeModel;
                  return (
                    <Pressable key={m.id} accessibilityRole="radio" accessibilityState={{ selected }} onPress={() => chooseModel(m.id)} style={[s.row, i > 0 && s.rowDivider]}>
                      <View style={s.rowText}>
                        <Text style={s.rowTitle}>{m.label}</Text>
                        {m.label !== m.id && <Text style={s.rowNote}>{m.id}</Text>}
                      </View>
                      {selected && <Check size={20} color={themeColor(BRAND)} />}
                    </Pressable>
                  );
                })}
              </View>

              {usage && usage.limit > 0 && (
                <>
                  <Text style={s.section}>{tr("Today")}</Text>
                  <View style={s.group}>
                    <View style={s.row}>
                      <View style={s.rowText}>
                        <Text style={s.rowTitle}>{tr("{{used}} of {{limit}} messages used", { used: usage.used, limit: usage.limit })}</Text>
                        <Text style={s.rowNote}>{tr("The limit resets at midnight UTC.")}</Text>
                      </View>
                    </View>
                  </View>
                </>
              )}

              <Text style={s.section}>{tr("Suggestions")}</Text>
              <View style={s.group}>
                <View style={s.row}>
                  <View style={s.rowText}>
                    <Text style={s.rowTitle}>{tr("Show suggestions")}</Text>
                    <Text style={s.rowNote}>{tr("Worked out on your phone from what you already allowed. Nothing is sent until you tap one.")}</Text>
                  </View>
                  <Switch value={suggestOn} onValueChange={toggleSuggestions} />
                </View>
              </View>

              {google?.available && (
                <>
                  <Text style={s.section}>{tr("Gmail and Google Drive")}</Text>
                  <View style={s.group}>
                    <View style={s.row}>
                      <View style={s.rowText}>
                        <Text style={s.rowTitle}>{google.connected ? (google.email || tr("Connected")) : tr("Not connected")}</Text>
                        <Text style={s.rowNote}>{tr("Aboki can search and read your email and Drive files, and save email drafts. It never sends email.")}</Text>
                      </View>
                      <Pressable accessibilityRole="button" disabled={googleBusy} onPress={toggleGoogle} style={google.connected ? s.smallButtonDanger : s.smallButton}>
                        <Text style={google.connected ? s.smallButtonDangerText : s.smallButtonText}>{googleBusy ? "…" : google.connected ? tr("Disconnect") : tr("Connect")}</Text>
                      </Pressable>
                    </View>
                    {googleError !== "" && <Text style={[s.rowNote, s.padded]}>{googleError}</Text>}
                  </View>
                </>
              )}

              <Text style={s.section}>{tr("Allowed without asking")}</Text>
              <View style={s.group}>
                {permissions.length === 0 && <Text style={[s.rowNote, s.padded]}>{tr("Nothing yet. Aboki asks once, the first time it needs something, and remembers your answer.")}</Text>}
                {permissions.map((c, i) => (
                  <View key={c} style={[s.row, i > 0 && s.rowDivider]}>
                    <View style={s.rowText}>
                      <Text style={s.rowTitle}>{categoryLabel(c)}</Text>
                      <Text style={s.rowNote}>{categoryAbility(c)}</Text>
                    </View>
                    <Pressable accessibilityRole="button" accessibilityLabel={tr("Stop allowing: {{what}}", { what: categoryLabel(c) })} onPress={() => takeBack(c)} style={s.smallButtonDanger}>
                      <Text style={s.smallButtonDangerText}>{tr("Revoke")}</Text>
                    </Pressable>
                  </View>
                ))}
              </View>

              <Text style={s.section}>{tr("What Aboki remembers")}</Text>
              <View style={s.group}>
                {notes === null && <Text style={[s.rowNote, s.padded]}>{notesError ? tr("Couldn’t load your notes. Try again in a moment.") : tr("Loading…")}</Text>}
                {notes !== null && notes.length === 0 && <Text style={[s.rowNote, s.padded]}>{tr("Nothing saved. When you tell Aboki something to remember, it shows up here.")}</Text>}
                {notes?.map((note, i) => (
                  <View key={`${i}-${note}`} style={[s.row, i > 0 && s.rowDivider]}>
                    <View style={s.rowText}><Text style={s.rowTitle}>{note}</Text></View>
                    <Pressable accessibilityRole="button" accessibilityLabel={tr("Forget this note")} onPress={() => removeNote(i)} hitSlop={8} style={s.noteDelete}>
                      <Trash2 size={16} color="#B8403B" />
                    </Pressable>
                  </View>
                ))}
                {notes !== null && notes.length > 1 && (
                  <Pressable accessibilityRole="button" onPress={clearNotes} style={[s.row, s.rowDivider]}>
                    <Text style={s.forgetAll}>{tr("Forget everything")}</Text>
                  </Pressable>
                )}
              </View>

              <Text style={s.section}>{tr("Shared folders")}</Text>
              <View style={s.group}>
                <View style={s.row}>
                  <View style={s.rowText}>
                    <Text style={s.rowTitle}>{tr("Aboki’s private folder")}</Text>
                    <Text style={s.rowNote}>{tr("Always available. Attached documents and notes live here.")}</Text>
                  </View>
                </View>
                {grants.map((grant) => (
                  <View key={grant.name} style={[s.row, s.rowDivider]}>
                    <View style={s.rowText}><Text style={s.rowTitle}>{grant.name}</Text></View>
                    <Pressable accessibilityRole="button" accessibilityLabel={tr("Stop sharing {{name}}", { name: grant.name })} onPress={() => revoke(grant.name)} style={s.smallButtonDanger}>
                      <Text style={s.smallButtonDangerText}>{tr("Remove")}</Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Permission request: asked once per kind of action */}
      <Modal visible={proposal !== null} transparent animationType="slide" onRequestClose={() => decide("deny")}>
        <View style={s.scrim}>
          <View style={s.sheet} accessibilityViewIsModal>
            <View style={s.grabber} />
            <View style={s.askIcon}><ShieldCheck size={26} color={themeColor(BRAND)} /></View>
            <Text style={s.askTitle}>{proposal?.title}</Text>
            <View style={s.askBody}>
              {proposal?.lines.map((line, i) => (
                <Text key={i} style={s.askLine}>{line}</Text>
              ))}
            </View>
            {proposal && proposal.category !== "picker" && (
              <Text style={s.askNote}>
                {tr("“Always allow” lets Aboki {{what}} without asking again. You can change this any time in settings.", { what: categoryAbility(proposal.category) })}
              </Text>
            )}
            {proposal?.category === "picker" ? (
              <>
                <Pressable accessibilityRole="button" onPress={() => decide("once")} style={s.primaryButton}>
                  <Text style={s.primaryButtonText}>{proposal?.approveLabel ?? tr("Continue")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={() => decide("deny")} style={s.textButton}>
                  <Text style={s.textButtonText}>{tr("Cancel")}</Text>
                </Pressable>
              </>
            ) : (
              <>
                <Pressable accessibilityRole="button" onPress={() => decide("always")} style={s.primaryButton}>
                  <Text style={s.primaryButtonText}>{tr("Always allow")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={() => decide("once")} style={s.secondaryButton}>
                  <Text style={s.secondaryButtonText}>{tr("Just this once")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={() => decide("deny")} style={s.textButton}>
                  <Text style={s.textButtonText}>{tr("Don't allow")}</Text>
                </Pressable>
              </>
            )}
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const s = themedStyles({
  safe: { flex: 1, backgroundColor: "#F8F8FD" },
  flex: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  dim: { opacity: 0.4 },

  // header
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 18, paddingTop: 8, paddingBottom: 8 },
  logo: { height: 40, width: 40, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  titleWrap: { flex: 1, marginLeft: 12 },
  title: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 19, lineHeight: 24 },
  sub: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 12, marginTop: 4 },
  notice: { backgroundColor: "#EEECFF", borderRadius: 14, padding: 12, marginBottom: 12 },
  noticeTitle: { color: "#211B59", fontFamily: "Poppins-Medium", fontSize: 12.5 },
  noticeLink: { color: "#5147AF", fontFamily: "Poppins-SemiBold", fontSize: 12, marginTop: 4 },
  noticeBody: { color: "#211B59", fontFamily: "Poppins-Regular", fontSize: 12.5, lineHeight: 18, marginTop: 8 },
  iconButton: { height: 44, width: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", marginLeft: 4 },

  // welcome
  welcome: { flexGrow: 1, paddingHorizontal: 18, paddingTop: 20, paddingBottom: 16, justifyContent: "center" },
  greeting: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 26, lineHeight: 34 },
  greetingSub: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 14, lineHeight: 21, marginTop: 4 },
  grid: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", marginTop: 20 },
  card: { width: "48.5%", backgroundColor: "#FFF", borderRadius: 20, borderWidth: 1, borderColor: "#E4E1F7", padding: 14, marginBottom: 12, minHeight: 128 },
  cardPressed: { backgroundColor: "#EEECFF" },
  cardIcon: { height: 38, width: 38, borderRadius: 13, backgroundColor: "#EEECFF", alignItems: "center", justifyContent: "center" },
  cardTitle: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 14, marginTop: 10 },
  cardExample: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 12, lineHeight: 17, marginTop: 2 },
  privacy: { flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 10, paddingHorizontal: 8 },
  privacyText: { flex: 1, color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 11.5, lineHeight: 17, marginLeft: 8 },

  // conversation
  list: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 16, flexGrow: 1 },
  rowMine: { alignItems: "flex-end", marginBottom: 16 },
  bubbleMine: { maxWidth: "84%", backgroundColor: "#5F56C6", borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 14, paddingVertical: 10 },
  bubbleFailed: { backgroundColor: "#C9625D" },
  bubbleTextMine: { color: "#FFF", fontFamily: "Poppins-Regular", fontSize: 14.5, lineHeight: 21 },
  fileInBubble: { flexDirection: "row", alignItems: "center", backgroundColor: "rgba(255,255,255,0.18)", borderRadius: 10, paddingHorizontal: 8, paddingVertical: 5, marginBottom: 6, maxWidth: 220 },
  fileInBubbleText: { color: "#FFF", fontFamily: "Poppins-Medium", fontSize: 12, marginLeft: 6, flexShrink: 1 },
  actions: { flexDirection: "row", marginTop: 6, marginLeft: -6 },
  actionButton: { flexDirection: "row", alignItems: "center", paddingHorizontal: 8, minHeight: 36, marginRight: 4 },
  actionText: { color: "#85829B", fontFamily: "Poppins-Medium", fontSize: 12, marginLeft: 5 },
  editLink: { flexDirection: "row", alignItems: "center", marginTop: 4, minHeight: 32 },
  noteDelete: { height: 36, width: 36, borderRadius: 12, backgroundColor: "#FFE6E4", alignItems: "center", justifyContent: "center" },
  forgetAll: { color: "#B8403B", fontFamily: "Poppins-SemiBold", fontSize: 13.5 },
  notSent: { flexDirection: "row", alignItems: "center", marginTop: 5, minHeight: 28 },
  notSentText: { color: "#B8403B", fontFamily: "Poppins-Medium", fontSize: 11.5, marginLeft: 5 },
  rowTheirs: { flexDirection: "row", alignItems: "flex-start", marginBottom: 18, paddingRight: 8 },
  miniAvatar: { height: 28, width: 28, borderRadius: 10, alignItems: "center", justifyContent: "center", marginRight: 10, marginTop: 1 },
  replyBody: { flex: 1 },
  workingPill: { flexDirection: "row", alignItems: "center", backgroundColor: "#FFF", borderRadius: 16, paddingHorizontal: 12, paddingVertical: 8, borderWidth: 1, borderColor: "#E4E1F7", flexShrink: 1 },
  workingText: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 12, marginLeft: 8, flexShrink: 1 },
  errorBanner: { backgroundColor: "#FFE6E4", borderRadius: 14, padding: 12, marginTop: 4 },
  errorText: { color: "#B8403B", fontFamily: "Poppins-Regular", fontSize: 12.5, lineHeight: 18 },
  errorActions: { flexDirection: "row", marginTop: 6 },
  retryRow: { flexDirection: "row", alignItems: "center", marginRight: 18, minHeight: 32 },
  errorRetry: { color: "#B8403B", fontFamily: "Poppins-SemiBold", fontSize: 12, marginLeft: 5 },
  jump: { position: "absolute", right: 16, bottom: 12, height: 40, width: 40, borderRadius: 20, backgroundColor: "#FFF", borderWidth: 1, borderColor: "#E4E1F7", alignItems: "center", justifyContent: "center", shadowColor: "#211B59", shadowOpacity: 0.12, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 4 },

  // suggestions
  tipsRow: { flexGrow: 0 },
  tips: { paddingHorizontal: 16, paddingVertical: 6 },
  tip: { flexDirection: "row", alignItems: "center", borderRadius: 18, backgroundColor: "#EEEBFF", borderWidth: 1, borderColor: "#DAD5F7", marginRight: 8 },
  tipUrgent: { backgroundColor: "#FFF3E6", borderColor: "#F6D4AE" },
  tipMain: { flexDirection: "row", alignItems: "center", paddingLeft: 12, minHeight: 38 },
  tipText: { color: "#2B2478", fontFamily: "Poppins-Medium", fontSize: 12.5, marginLeft: 6 },
  tipClose: { paddingHorizontal: 10, minHeight: 38, justifyContent: "center" },

  // composer
  composerWrap: { paddingHorizontal: 12, paddingTop: 4, paddingBottom: TAB_BAR_HEIGHT + 8 },
  composerCard: { backgroundColor: "#FFF", borderRadius: 24, borderWidth: 1, borderColor: "#E4E1F7", paddingTop: 6, paddingBottom: 6, paddingHorizontal: 8 },
  input: { maxHeight: 130, minHeight: 44, paddingHorizontal: 10, paddingTop: 10, paddingBottom: 6, color: "#211B59", fontFamily: "Poppins-Regular", fontSize: 15 },
  composerBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  attach: { height: 40, width: 40, borderRadius: 20, backgroundColor: "#EEECFF", alignItems: "center", justifyContent: "center" },
  send: { height: 40, width: 40, borderRadius: 20, backgroundColor: "#5F56C6", alignItems: "center", justifyContent: "center" },
  sendDisabled: { backgroundColor: "#C3BFE6" },
  attachedRow: { paddingHorizontal: 4, paddingBottom: 4 },
  attachedChip: { flexDirection: "row", alignItems: "center", backgroundColor: "#EEECFF", borderRadius: 12, paddingLeft: 10, marginRight: 6, maxWidth: 220, minHeight: 34 },
  attachedText: { color: "#2B2478", fontFamily: "Poppins-Medium", fontSize: 12, marginLeft: 6, flexShrink: 1 },
  attachedClose: { paddingHorizontal: 10, minHeight: 34, justifyContent: "center" },

  // sheets
  scrim: { flex: 1, backgroundColor: "rgba(20,16,60,0.5)", justifyContent: "flex-end" },
  scrimTap: { flex: 1 },
  sheet: { backgroundColor: "#F8F8FD", borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingHorizontal: 18, paddingTop: 8, paddingBottom: 28, maxHeight: "88%" },
  grabber: { alignSelf: "center", height: 4, width: 38, borderRadius: 2, backgroundColor: "#D5D2EA", marginBottom: 10 },
  sheetHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 4 },
  sheetTitle: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 18 },
  closeButton: { height: 40, width: 40, borderRadius: 20, backgroundColor: "#EEECFF", alignItems: "center", justifyContent: "center" },
  sheetScroll: { paddingBottom: 12 },
  section: { color: "#85829B", fontFamily: "Poppins-SemiBold", fontSize: 11.5, letterSpacing: 0.6, textTransform: "uppercase", marginTop: 18, marginBottom: 8, marginLeft: 4 },
  group: { backgroundColor: "#FFF", borderRadius: 18, borderWidth: 1, borderColor: "#E4E1F7", overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 12, minHeight: 52 },
  rowDivider: { borderTopWidth: 1, borderTopColor: "#EEECFF" },
  rowText: { flex: 1, paddingRight: 10 },
  rowTitle: { color: "#211B59", fontFamily: "Poppins-Medium", fontSize: 14, lineHeight: 20 },
  rowNote: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 12, lineHeight: 17, marginTop: 1 },
  padded: { paddingHorizontal: 14, paddingVertical: 12 },
  smallButton: { backgroundColor: "#EEECFF", borderRadius: 12, paddingHorizontal: 14, minHeight: 36, alignItems: "center", justifyContent: "center" },
  smallButtonText: { color: "#5147AF", fontFamily: "Poppins-SemiBold", fontSize: 12.5 },
  smallButtonDanger: { backgroundColor: "#FFE6E4", borderRadius: 12, paddingHorizontal: 14, minHeight: 36, alignItems: "center", justifyContent: "center" },
  smallButtonDangerText: { color: "#B8403B", fontFamily: "Poppins-SemiBold", fontSize: 12.5 },

  // permission request
  askIcon: { height: 52, width: 52, borderRadius: 18, backgroundColor: "#EEECFF", alignItems: "center", justifyContent: "center", alignSelf: "center", marginTop: 6 },
  askTitle: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 18, textAlign: "center", marginTop: 12 },
  askBody: { backgroundColor: "#FFF", borderRadius: 16, borderWidth: 1, borderColor: "#E4E1F7", padding: 14, marginTop: 14 },
  askLine: { color: "#302C4C", fontFamily: "Poppins-Regular", fontSize: 14, lineHeight: 21 },
  askNote: { color: "#85829B", fontFamily: "Poppins-Regular", fontSize: 12, lineHeight: 18, marginTop: 10, textAlign: "center" },
  primaryButton: { backgroundColor: "#5F56C6", borderRadius: 16, minHeight: 52, alignItems: "center", justifyContent: "center", marginTop: 16 },
  primaryButtonText: { color: "#FFF", fontFamily: "Poppins-SemiBold", fontSize: 15 },
  secondaryButton: { backgroundColor: "#EEECFF", borderRadius: 16, minHeight: 52, alignItems: "center", justifyContent: "center", marginTop: 10 },
  secondaryButtonText: { color: "#5147AF", fontFamily: "Poppins-SemiBold", fontSize: 15 },
  textButton: { minHeight: 48, alignItems: "center", justifyContent: "center", marginTop: 4 },
  textButtonText: { color: "#85829B", fontFamily: "Poppins-SemiBold", fontSize: 14 },
});
