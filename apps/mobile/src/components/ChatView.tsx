// Chat view of a hybrid session: the daemon's semantic message log.
// Same session, same process as the terminal view — input sent here types
// into the PTY.
//
// Composer architecture (learned the hard way):
// - The composer is ONE SwiftUI subtree (glass + field + send) hosted with
//   matchContents, so its size comes from SwiftUI itself. No RN overlay on
//   a separately-sized glass rectangle, no onLayout feedback loops.
// - It follows the keyboard via an animated BOTTOM offset, never a
//   transform: Liquid Glass is a backdrop material and CALayer transforms
//   invalidate its sampling (the "bubble disappears" failure). A position
//   change relayouts only this small subtree, so it stays glued to the
//   keyboard's top edge without touching the list.
// - The list is a static absolute-fill; keyboard transitions change only
//   its content padding (one relayout per transition, never per frame).

import { LegendList, LegendListRef } from "@legendapp/list/react-native";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { AttachHandle, attachChat, ConnectionConfig } from "../client";
import { Markdown } from "./Markdown";
import { kbc } from "../kb-native";
import { onDismissAllKeyboards } from "../kb";
import { SwiftUI, SwiftUIModifiers } from "../native-ui";
import { ChatItem, inputMessage } from "../proto";
import { useSessions } from "../sessions";

/** One rendered row: the item plus every piece of state that decides how
 * it looks, so row identity changes whenever its appearance should. */
/** A message this client has sent but the harness has not written to its
 * transcript yet. */
type PendingEcho = ChatItem;

interface FeedRow {
  id: number;
  item: ChatItem;
  /** Set on a local echo: how far the message has actually got. */
  pending?: "queued" | "sending";
  /** For an action: its result, once the harness reports one. */
  result?: ChatItem;
  /** For a subagent spawn: everything that agent did. Kept OUT of the
   * feed and opened from the chip — a subagent is one row, like the
   * harnesses' own TUIs show it. */
  children?: ChatItem[];
  running: boolean;
  expanded: boolean;
}

interface Props {
  cfg: ConnectionConfig;
  session: string;
  /** Height of the overlaid top bar: the feed scrolls under its fade, so
   * the clearance lives in the list's content, not around the list. */
  topInset?: number;
}

/** Reanimated, guarded (null on binaries without it). */
const anim = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const r = require("react-native-reanimated");
    if (!r.useAnimatedKeyboard || !r.default) return null;
    return {
      Animated: r.default,
      useAnimatedKeyboard: r.useAnimatedKeyboard,
      useAnimatedStyle: r.useAnimatedStyle,
      useSharedValue: r.useSharedValue,
    };
  } catch {
    return null;
  }
})();

const nativeComposer = SwiftUI !== null && SwiftUIModifiers !== null && anim !== null;
/** Native detail tray for a tool call; null on binaries without it. */
const sheets = SwiftUI?.BottomSheet ?? null;

/** Glyph per semantic action category (PROTOCOL.md § chat mode).
 *
 * Deliberately text, not an SF Symbol: a SwiftUI host is a real native view
 * and inside recycled list rows it neither clips to the row nor keeps its
 * z-order — icons drifted behind the row background and out past its
 * bottom edge. A proper RN symbol view (expo-symbols) would be the
 * native-first answer, but that is a new native dep — a new binary. */
const CATEGORY_GLYPHS: Record<string, string> = {
  command: "›_",
  file_edit: "✎",
  file_read: "≡",
  search: "⌕",
  subagent: "⑂",
  web: "◍",
  other: "⚒",
};

/** The tool call's full story, in a native bottom tray: what was asked of
 * the tool and what it answered. The feed itself stays a summary — a chip
 * per call — because a transcript of raw tool output is a log, not a
 * conversation. */
function ActionDetailSheet({ row, onClose }: { row: FeedRow; onClose(): void }) {
  const S = SwiftUI!;
  const m = SwiftUIModifiers!;
  const Sheet = sheets!;
  const { item, result, running, children } = row;
  const failed = result?.ok === false;
  const state = running ? "running…" : failed ? "failed" : result !== undefined ? "done" : "";
  const mono = (color?: string) => [
    m.font({ size: 12, design: "monospaced" as const }),
    ...(color === undefined ? [] : [m.foregroundColor(color)]),
  ];
  const label = (color: string) => [m.font({ size: 12 }), m.foregroundColor(color)];
  return (
    <View style={styles.sheetAnchor} pointerEvents="box-none">
      <S.Host style={{ width: 1, height: 1 }} colorScheme="dark">
        <Sheet isPresented onIsPresentedChange={(open: boolean) => !open && onClose()}>
          <S.ScrollView modifiers={[m.padding({ all: 20 })]}>
            <S.VStack alignment="leading" spacing={12}>
              <S.Text modifiers={[m.font({ size: 17, weight: "semibold" as const })]}>
                {item.title ?? item.tool ?? "tool call"}
              </S.Text>
              <S.Text modifiers={label("#8b949e")}>
                {[item.tool, item.category, state].filter(Boolean).join(" · ")}
              </S.Text>
              {item.target !== undefined && (
                <S.Text modifiers={mono()}>{item.target}</S.Text>
              )}
              <S.Text modifiers={label("#8b949e")}>Input</S.Text>
              <S.Text modifiers={mono()}>{item.text}</S.Text>
              {children !== undefined && children.length > 0 && (
                <S.VStack alignment="leading" spacing={8}>
                  <S.Text modifiers={label("#8b949e")}>Agent activity</S.Text>
                  {children.map((c) => (
                    <S.Text
                      key={String(c.id)}
                      modifiers={
                        c.kind === "action" ? mono() : [m.font({ size: 13 })]
                      }
                    >
                      {c.kind === "action"
                        ? [c.verb, c.title].filter(Boolean).join(" ")
                        : c.text}
                    </S.Text>
                  ))}
                </S.VStack>
              )}
              {result !== undefined && (
                <S.VStack alignment="leading" spacing={8}>
                  <S.Text modifiers={label(failed ? "#f85149" : "#8b949e")}>
                    {failed ? "Error" : "Result"}
                  </S.Text>
                  <S.Text modifiers={mono(failed ? "#f85149" : undefined)}>
                    {result.text +
                      (result.truncated ? "\n…(truncated — full output in the terminal)" : "")}
                  </S.Text>
                </S.VStack>
              )}
            </S.VStack>
          </S.ScrollView>
        </Sheet>
      </S.Host>
    </View>
  );
}

/** Categories whose title carries a literal: a shell command, a path, a
 * pattern. Those read as code and are set in mono; a subagent's
 * description or a web search phrase is prose and stays in the UI face. */
const CODE_CATEGORIES = new Set(["command", "file_edit", "file_read", "search"]);

/** Chip label: the harness names the action in two parts — what it does
 * ("Run", "Edit", "Agent") and what it acts on ("cargo test",
 * "src/main.rs"). They are set differently on purpose: the verb is a quiet
 * fixed-width-ish tag, the subject carries the weight, and where the
 * subject is a literal (a command, a path, a pattern) it is set in mono. */
function ActionLabel({
  verb,
  title,
  category,
  failed,
}: {
  verb?: string;
  title: string;
  category: string;
  failed: boolean;
}) {
  const code = CODE_CATEGORIES.has(category);
  return (
    <>
      {verb !== undefined && verb !== "" && (
        <Text style={styles.actionVerb}>{verb}</Text>
      )}
      {title !== "" && (
      <Text
        style={[
          styles.actionTitle,
          code && styles.actionCode,
          failed && styles.toolTextFailed,
        ]}
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {title}
      </Text>
      )}
    </>
  );
}

function ActionIcon({ category }: { category: string }) {
  return (
    <Text style={styles.actionGlyph}>
      {CATEGORY_GLYPHS[category] ?? CATEGORY_GLYPHS.other}
    </Text>
  );
}

/** The whole composer as a single SwiftUI subtree: glass panel containing
 * the multiline field and the send circle. Sizes itself (matchContents);
 * grows with text. */
/** Bubble geometry. RN owns ALL of it: the input's content height (via
 * onContentSizeChange) drives the bubble height in the same RN commit that
 * resizes the glass host (absoluteFill) — one framework, one layout pass,
 * no cross-framework seam frames. SwiftUI is decoration only: the glass
 * fill and the fixed-size send circle, neither of which is ever measured.
 * Send seat is concentric by construction: gap = R - D/2. */
/** Message body, tuned to the genre's density rather than to iOS's default
 * body style.
 *
 * They set their text in their own geometric sans, which is narrower and
 * tighter than SF Pro Text at the same nominal size — which is why their
 * lines carry visibly more words. That face is proprietary and cannot be
 * shipped here, so the density is matched with the knobs the system font
 * does give us: a point smaller, slightly negative tracking, and a wider
 * text column. Line height stays at ~1.5 — the leading is what makes long
 * answers readable, and shrinking it would only cramp them. */
const MSG_SIZE = 16;
const MSG_LINE = 24;
/** SF Pro Text is drawn loose for legibility at body sizes; a touch of
 * negative tracking closes the gap to a geometric sans without hurting
 * readability. */
const MSG_TRACKING = -0.2;
/** Text column gutter: narrower than the iOS default so lines run longer. */
const MSG_GUTTER = 14;
/** iOS ships Menlo as its terminal/mono face; RN's "monospace" alias
 * resolves to Courier there, which looks nothing like the genre's code
 * styling. */
const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

const BUBBLE_RADIUS = 26;
const SEND_DIAMETER = 36;
const SEND_GAP = BUBBLE_RADIUS - SEND_DIAMETER / 2;
const INPUT_LINE = 24;
const INPUT_MAX_LINES = 5;
const INPUT_PAD_TOP = 12;
const INPUT_PAD_BOTTOM = SEND_DIAMETER + SEND_GAP + 4;

function NativeComposer({
  agentName,
  working,
  onSend,
  onStop,
}: {
  agentName: string;
  /** The harness is mid-turn: the button offers to stop it. */
  working: boolean;
  onSend(text: string): void;
  onStop(): void;
}) {
  const S = SwiftUI!;
  const m = SwiftUIModifiers!;
  const [draft, setDraft] = useState("");
  const [contentH, setContentH] = useState(INPUT_LINE);
  const input = useRef<TextInput>(null);
  // iOS multiline inputs fire spurious onContentSizeChange on blur/keyboard
  // dismissal; the bubble must NEVER resize except while actively editing.
  const editing = useRef(false);
  // Fabric's onContentSizeChange is unreliable — a hidden Text twin with
  // identical metrics measures the draft instead.
  const onMeasure = (h: number) => {
    if (editing.current) setContentH(Math.ceil(h));
  };
  const send = () => {
    const text = draft.trim();
    if (text === "") return;
    onSend(text);
    setDraft("");
    setContentH(INPUT_LINE);
  };
  // Swipe-away (or any app-wide dismissal): blur the field. RN tracks this
  // input, so Keyboard.dismiss() also works — the bus blur is belt and
  // braces.
  useEffect(() => onDismissAllKeyboards(() => input.current?.blur()), []);

  const stopping = working && draft.trim() === "";
  const inputH = Math.min(INPUT_MAX_LINES * INPUT_LINE, Math.max(INPUT_LINE, contentH));
  const bubbleH = INPUT_PAD_TOP + inputH + INPUT_PAD_BOTTOM;
  return (
    <View style={{ height: bubbleH }}>
      {/* ignoreSafeArea: hosting views apply the KEYBOARD safe area to
          their SwiftUI content by default — iOS itself was insetting and
          re-animating the glass during keyboard transitions. */}
      <S.Host
        style={StyleSheet.absoluteFill}
        colorScheme="dark"
        pointerEvents="none"
        ignoreSafeArea="all"
      >
        <S.HStack
          modifiers={[
            m.frame({ maxWidth: 9999, maxHeight: 9999 }),
            m.glassEffect({
              glass: { variant: "regular" },
              shape: "roundedRectangle",
              cornerRadius: BUBBLE_RADIUS,
            }),
          ]}
        >
          <S.Spacer />
        </S.HStack>
      </S.Host>
      <TextInput
        ref={input}
        style={[styles.nativeInput, { height: inputH }]}
        value={draft}
        onChangeText={(t) => {
          setDraft(t);
          // Newline growth is deterministic — commit it in the SAME frame
          // as the text. Waiting for the async measurer leaves a lag frame
          // in which UITextView scrolls the caret into view, permanently
          // shifting the content up a row.
          const minH = ((t.match(/\n/g)?.length ?? 0) + 1) * INPUT_LINE;
          if (minH > contentH && editing.current) setContentH(minH);
        }}
        onFocus={() => {
          editing.current = true;
        }}
        onBlur={() => {
          editing.current = false;
        }}
        placeholder={`Ask ${agentName}`}
        placeholderTextColor="#8b949e"
        multiline
        scrollEnabled={contentH > INPUT_MAX_LINES * INPUT_LINE}
        autoCapitalize="none"
        autoCorrect
      />
      {/* Invisible measurer: same font, line height, and wrap width as the
          input (UITextView adds 5pt line-fragment padding per side, mirrored
          here) — its layout height is the input's content height. */}
      <Text
        style={styles.measurer}
        pointerEvents="none"
        onLayout={(e) => onMeasure(e.nativeEvent.layout.height)}
      >
        {draft.length > 0 ? draft + "\u200b" : "X"}
      </Text>
      <View style={styles.sendSeat}>
        <S.Host
          style={{ width: SEND_DIAMETER, height: SEND_DIAMETER }}
          colorScheme="dark"
          ignoreSafeArea="all"
        >
          {/* Stop only when there is nothing to send: with a draft in the
              field the button is still the way to send it (the harness
              queues it), and swapping it out would strand the text. */}
          <S.Image
            systemName={stopping ? "stop.fill" : "arrow.up"}
            size={stopping ? 13 : 16}
            color="#ffffff"
            onPress={stopping ? onStop : send}
            modifiers={[
              m.frame({ width: SEND_DIAMETER, height: SEND_DIAMETER }),
              m.glassEffect({
                glass: {
                  variant: "regular",
                  interactive: true,
                  tint: stopping ? "#8b1e1e" : "#238636",
                },
                shape: "circle",
              }),
            ]}
          />
        </S.Host>
      </View>
    </View>
  );
}

/** Positions the composer above the keyboard by animating its bottom
 * offset on the UI thread (position, never transform — see header).
 * Driver preference: keyboard-controller's native projections (exact
 * system curve) when the binary has it; reanimated's tracker otherwise. */
function DockedByController({ children }: { children: React.ReactNode }) {
  const a = anim!;
  const h = a.useSharedValue!(0);
  kbc!.useKeyboardHandler(
    {
      onMove: (e) => {
        "worklet";
        h.value = e.height;
      },
      onInteractive: (e) => {
        "worklet";
        h.value = e.height;
      },
      onEnd: (e) => {
        "worklet";
        h.value = e.height;
      },
    },
    [],
  );
  // Clamp: the system curve can overshoot below zero at the end of a
  // dismissal, which would drag the dock past the screen edge.
  const style = a.useAnimatedStyle(() => ({ bottom: Math.max(0, h.value) }));
  const A = a.Animated.View;
  return <A style={[styles.dock, style]}>{children}</A>;
}

function DockedByReanimated({ children }: { children: React.ReactNode }) {
  const a = anim!;
  const kb = a.useAnimatedKeyboard();
  const style = a.useAnimatedStyle(() => ({
    bottom: Math.max(0, kb.height.value),
  }));
  const A = a.Animated.View;
  return <A style={[styles.dock, style]}>{children}</A>;
}

function KeyboardDocked({ children }: { children: React.ReactNode }) {
  if (kbc !== null && anim?.useSharedValue) {
    return <DockedByController>{children}</DockedByController>;
  }
  return <DockedByReanimated>{children}</DockedByReanimated>;
}

export function ChatView({ cfg, session, topInset = 0 }: Props) {
  const sessions = useSessions(cfg);
  // The agent's identity is its command ("claude" -> "Claude"), never the
  // session id.
  const agentCmd = sessions.data?.find((s) => s.id === session)?.cmd?.[0] ?? "";
  const agentBase = agentCmd.split("/").pop() ?? "";
  const agentName =
    agentBase === "" ? "agent" : agentBase.charAt(0).toUpperCase() + agentBase.slice(1);

  const [items, setItems] = useState<ChatItem[]>([]);
  // Local echo: the harness writes your message to its transcript a beat
  // after it reaches the PTY, so without this your own words show up
  // *after* the agent is already visibly working. Echoes are dropped as
  // the real items arrive.
  const [echoes, setEchoes] = useState<PendingEcho[]>([]);
  const [status, setStatus] = useState("connecting…");
  const [draft, setDraft] = useState("");
  const [kbClearance, setKbClearance] = useState(0);
  const [ptyWorking, setPtyWorking] = useState(false);
  /** Messages the harness has queued and not yet taken up — its own count,
   * not a guess from how busy it looks. */
  const [queuedCount, setQueuedCount] = useState(0);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  /** The tool call whose detail tray is open. */
  const [detail, setDetail] = useState<FeedRow | null>(null);
  // Unresolved actions (no linked result yet) render a spinner.
  const unresolved = useMemo(() => {
    const resultIds = new Set(
      items.filter((i) => i.kind === "action_result" && i.call_id).map((i) => i.call_id),
    );
    const unresolved = new Set(
      items
        .filter(
          (i) => i.kind === "action" && i.call_id !== undefined && !resultIds.has(i.call_id),
        )
        .map((i) => i.id),
    );
    return unresolved;
  }, [items]);
  // The harness's own working indicator, relayed by the daemon. Guessing
  // from the transcript ("the last item is a user message, so it must be
  // thinking") outlives an abandoned turn: interrupt a turn and the guess
  // stays true forever, because no reply is ever written.
  const showWorking = ptyWorking;
  // A result belongs to its action, not to the transcript: it is folded
  // into the chip and opened in a sheet. Orphans (no matching action)
  // still render on their own so nothing is silently lost.
  //
  // Rows are built as fresh objects whenever their rendered state changes
  // (result arrived, spinner stopped, row expanded). A virtualized list
  // only re-renders a row when its data changes — with the state living in
  // closures instead, a result that resolves a chip changed nothing the
  // list could see and its spinner span forever.
  const alive = !status.startsWith("exited");
  const feed = useMemo(() => {
    const resultOf = new Map<string, ChatItem>();
    const actionCalls = new Set<string>();
    for (const i of items) {
      if (i.kind === "action" && i.call_id !== undefined) actionCalls.add(i.call_id);
    }
    for (const i of items) {
      if (
        (i.kind === "action_result" || i.kind === "tool_result") &&
        i.call_id !== undefined &&
        actionCalls.has(i.call_id)
      ) {
        resultOf.set(i.call_id, i);
      }
    }
    // A subagent's own work belongs to its chip, not to the conversation:
    // the harnesses themselves collapse it to one row and let you open it.
    const childrenOf = new Map<string, ChatItem[]>();
    for (const i of items) {
      if (i.parent_call_id === undefined) continue;
      const list = childrenOf.get(i.parent_call_id);
      if (list === undefined) childrenOf.set(i.parent_call_id, [i]);
      else list.push(i);
    }
    const rows: FeedRow[] = [];
    for (const item of items) {
      if (item.parent_call_id !== undefined) continue;
      const folded =
        (item.kind === "action_result" || item.kind === "tool_result") &&
        item.call_id !== undefined &&
        resultOf.has(item.call_id);
      if (folded) continue;
      const result = item.call_id !== undefined ? resultOf.get(item.call_id) : undefined;
      rows.push({
        id: item.id,
        item,
        result,
        children: item.call_id !== undefined ? childrenOf.get(item.call_id) : undefined,
        // A dead session's calls are never coming back: no spinner should
        // outlive the process it was reporting on.
        running: alive && unresolved.has(item.id),
        expanded: expandedIds.has(item.id),
      });
    }
    for (const echo of echoes) {
      rows.push({
        id: echo.id,
        item: echo,
        // Derived, not remembered: the harness says how many messages are
        // waiting, so a message stops reading as queued the moment its
        // queue drains — even if the transcript lags behind.
        pending: queuedCount > 0 ? "queued" : "sending",
        running: false,
        expanded: false,
      });
    }
    return rows;
  }, [items, echoes, unresolved, expandedIds, alive, queuedCount]);
  const handle = useRef<AttachHandle | null>(null);
  const list = useRef<LegendListRef>(null);

  useEffect(() => {
    let alive = true;
    let h: AttachHandle | null = null;
    attachChat(cfg, session, {
      snapshot: (snap) => alive && setItems(snap),
      item: (item) =>
        alive &&
        setItems((prev) =>
          prev.some((p) => p.id === item.id) ? prev : [...prev, item],
        ),
      status: (working, queued) => {
        if (!alive) return;
        setPtyWorking(working);
        setQueuedCount(queued);
      },
      exited: (code) => alive && setStatus(`exited(${code ?? "?"})`),
      error: (m) => alive && setStatus(m),
      closed: () => alive && setStatus((s) => (s.startsWith("exited") ? s : "disconnected")),
    })
      .then((got) => {
        if (!alive) return got.detach();
        h = got;
        handle.current = got;
        setStatus("");
      })
      .catch((e) => alive && setStatus(String(e.message ?? e)));
    return () => {
      alive = false;
      h?.detach();
      handle.current = null;
    };
  }, [cfg, session]);

  useEffect(() => {
    if (feed.length > 0) {
      requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
    }
  }, [feed.length]);

  useEffect(() => {
    setEchoes((prev) =>
      prev.length === 0
        ? prev
        : prev.filter(
            (e) =>
              !items.some(
                (i) => i.role === "user" && i.kind === "text" && i.text.trim() === e.text,
              ),
          ),
    );
  }, [items]);

  // One relayout per keyboard transition: pad the list clear of the lifted
  // composer.
  useEffect(() => {
    if (Platform.OS !== "ios" || !nativeComposer) return;
    const show = Keyboard.addListener("keyboardWillShow", (e) => {
      setKbClearance(e.endCoordinates.height);
      requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
    });
    const hide = Keyboard.addListener("keyboardWillHide", () => setKbClearance(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  const sendText = (text: string) => {
    if (handle.current === null) return;
    // Types into the same PTY the terminal shows: text, then Enter.
    handle.current.send(inputMessage(text));
    setTimeout(() => handle.current?.send(inputMessage("\r")), 120);
    const trimmed = text.trim();
    if (trimmed !== "") {
      // The echo stands in until the harness writes the message to its
      // transcript; whether it is queued meanwhile is read live from the
      // harness's queue, never frozen here.
      setEchoes((prev) => [
        ...prev,
        { id: -Date.now(), role: "user", kind: "text", text: trimmed },
      ]);
    }
  };

  /** Stop the current turn without killing the session. Which key that is
   * belongs to the harness, so the daemon types it. */
  const stop = () => handle.current?.send({ type: "interrupt" });

  const sendDraft = () => {
    const text = draft.trim();
    if (text === "") return;
    sendText(text);
    setDraft("");
  };

  const renderItem = ({ item: row }: { item: FeedRow }) => {
    const { item, result, running, expanded, pending, children } = row;
    // Nested items never reach the feed: they are folded into the chip of
    // the agent that produced them, so every row here is the main agent's.
    const wrap = (node: React.ReactElement) => node;
    const toggle = () =>
      setExpandedIds((prev) => {
        const next = new Set(prev);
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      });
    if (item.kind === "event") {
      return wrap(
        <Pressable style={styles.eventRow} onPress={toggle}>
          <Text style={styles.eventText} numberOfLines={expanded ? undefined : 1}>
            — {item.title ?? "event"}{expanded ? `: ${item.text}` : ""} —
          </Text>
        </Pressable>,
      );
    }
    if (item.kind === "thinking") {
      return wrap(
        <Pressable style={styles.thinkingRow} onPress={toggle}>
          <Text
            style={styles.thinkingText}
            numberOfLines={expanded ? undefined : 2}
            selectable={expanded}
          >
            {item.text}
          </Text>
        </Pressable>,
      );
    }
    if (item.kind === "action" || item.kind === "tool_use") {
      const failed = result?.ok === false;
      // A subagent's work is counted here and read in the tray.
      const steps = (children ?? []).filter((c) => c.kind === "action").length;
      // Tapping opens the detail tray; inline expansion is the fallback
      // for binaries without the native sheet.
      const open = () => (sheets ? setDetail(row) : toggle());
      return wrap(
        <View style={styles.actionRow}>
          <Pressable
            style={[styles.actionChip, failed && styles.actionChipFailed]}
            onPress={open}
            hitSlop={6}
          >
            <ActionIcon category={item.category ?? "other"} />
            <ActionLabel
              verb={item.verb}
              title={item.title ?? item.tool ?? "tool"}
              category={item.category ?? "other"}
              failed={failed}
            />
            {steps > 0 && (
              <Text style={styles.actionSteps}>{`${steps} step${steps === 1 ? "" : "s"}`}</Text>
            )}
            {/* Fixed-size slot: the spinner and the chevron it swaps with
                are both smaller than it, so the chip's height never moves
                when a call starts or finishes. */}
            <View style={styles.actionSlot}>
              {running ? (
                <ActivityIndicator size="small" color="#8b949e" style={styles.spinner} />
              ) : (
                <Text style={styles.actionMark}>{failed ? "!" : "›"}</Text>
              )}
            </View>
          </Pressable>
          {expanded && !sheets && (
            <View style={styles.actionDetail}>
              <Text style={styles.toolText} numberOfLines={12}>
                {item.text}
              </Text>
              {result !== undefined && (
                <Text
                  style={[styles.toolText, styles.resultText, failed && styles.toolTextFailed]}
                  numberOfLines={40}
                >
                  {result.text}
                  {result.truncated ? " …(truncated — see terminal)" : ""}
                </Text>
              )}
            </View>
          )}
        </View>,
      );
    }
    if (item.kind === "action_result" || item.kind === "tool_result") {
      const failed = item.ok === false;
      return wrap(
        <Pressable
          style={[styles.toolRow, failed && styles.toolRowFailed]}
          onPress={toggle}
        >
          <Text
            style={[styles.toolText, failed && styles.toolTextFailed]}
            numberOfLines={expanded ? 40 : 3}
          >
            {item.text}
            {item.truncated ? " …(truncated — see terminal)" : ""}
          </Text>
        </Pressable>,
      );
    }
    // Genre convention: only the user's messages sit in a bubble; the
    // agent's prose flows as full-width text blocks.
    if (item.role === "user") {
      return (
        <View style={styles.userRow}>
          <View
            style={[
              styles.bubble,
              styles.userBubble,
              pending !== undefined && styles.bubblePending,
            ]}
          >
            <Text style={styles.userText} selectable>
              {item.text}
            </Text>
          </View>
          {pending === "queued" && <Text style={styles.pendingNote}>queued</Text>}
        </View>
      );
    }
    return wrap(
      <View style={styles.assistantBlock}>
        {/* Agents write markdown; render it rather than showing the
            asterisks. */}
        <Markdown
          text={item.text}
          style={styles.assistantText}
          mono={MONO}
          bleed={MSG_GUTTER}
          selectable
        />
      </View>,
    );
  };

  const messageList = (
    <LegendList
      ref={list}
      data={feed}
      keyExtractor={(r: FeedRow) => String(r.id)}
      renderItem={renderItem}
      estimatedItemSize={64}
      recycleItems
      contentContainerStyle={{
        paddingTop: topInset + 8,
        paddingBottom: kbClearance + 120,
      }}
      // The bar floats over the list, so the indicator has to be told
      // where the readable area starts and ends. iOS's automatic inset
      // adjustment adds the safe area on top of whatever we pass, which
      // pushed the indicator a notch's worth too far down — so the
      // adjustment is switched off and the insets are ours alone.
      contentInsetAdjustmentBehavior="never"
      automaticallyAdjustContentInsets={false}
      // UIKit adds the safe area to whatever indicator insets it is given,
      // which stacked a second notch's worth on top of ours.
      automaticallyAdjustsScrollIndicatorInsets={false}
      scrollIndicatorInsets={{ top: topInset, bottom: kbClearance }}
      ListFooterComponent={
        showWorking ? (
          <View style={styles.workingRow}>
            <ActivityIndicator size="small" color="#6e7681" />
            <Text style={styles.workingText}>working…</Text>
          </View>
        ) : null
      }
      ListEmptyComponent={
        <Text style={styles.empty}>
          {status === "" ? "no messages yet — say something" : ""}
        </Text>
      }
    />
  );

  const detailTray = detail === null ? null : (
    <ActionDetailSheet row={detail} onClose={() => setDetail(null)} />
  );

  if (nativeComposer) {
    return (
      <View style={styles.root}>
        <View style={StyleSheet.absoluteFill}>{messageList}</View>
        {status !== "" && <Text style={styles.status}>{status}</Text>}
        <KeyboardDocked>
          <NativeComposer
            agentName={agentName}
            working={showWorking}
            onSend={sendText}
            onStop={stop}
          />
        </KeyboardDocked>
        {detailTray}
      </View>
    );
  }

  // Fallback (Android / pre-module binaries): plain RN composer.
  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      {status !== "" && <Text style={styles.status}>{status}</Text>}
      {messageList}
      <View style={styles.fallbackRow}>
        <TextInput
          style={styles.fallbackInput}
          value={draft}
          onChangeText={setDraft}
          placeholder={`Ask ${agentName}`}
          placeholderTextColor="#8b949e"
          multiline
          autoCapitalize="none"
          autoCorrect
        />
        {showWorking && draft.trim() === "" ? (
          <Pressable style={[styles.sendBtn, styles.stopBtn]} onPress={stop}>
            <View style={styles.stopSquare} />
          </Pressable>
        ) : (
          <Pressable style={styles.sendBtn} onPress={sendDraft}>
            <Text style={styles.sendText}>↑</Text>
          </Pressable>
        )}
      </View>
      {detailTray}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000000" },
  status: { color: "#8b949e", fontSize: 12, textAlign: "center", padding: 4 },
  empty: { color: "#484f58", textAlign: "center", marginTop: 48 },
  // Message typography, ported from the genre leader's iOS app: the system
  // face (it uses SF Pro like any native app — its custom Söhne/OpenAI Sans
  // are web-only and licensed), body size, regular weight, and a 1.5 line
  // height, which is what makes long answers readable rather than dense.
  // Both roles share one face and size; only the bubble separates them.
  bubble: {
    maxWidth: "82%",
    borderRadius: 20,
    // Apple's continuous corner curve (squircle) — the native softness of
    // iOS surfaces, vs the basic circular arc borderRadius draws alone.
    borderCurve: "continuous",
    paddingHorizontal: 15,
    paddingVertical: 10,
    marginHorizontal: MSG_GUTTER,
    marginVertical: 4,
  },
  userRow: { alignSelf: "stretch", alignItems: "flex-end" },
  userBubble: { alignSelf: "flex-end", backgroundColor: "#303030" },
  // Not yet in the harness's transcript: shown, but visibly not landed.
  bubblePending: { opacity: 0.55 },
  pendingNote: {
    color: "#6e7681",
    fontSize: 11,
    marginRight: MSG_GUTTER + 4,
    marginBottom: 2,
  },
  userText: {
    color: "#ececec",
    fontSize: MSG_SIZE,
    lineHeight: MSG_LINE,
    letterSpacing: MSG_TRACKING,
  },
  assistantBlock: {
    alignSelf: "stretch",
    marginHorizontal: MSG_GUTTER,
    marginVertical: 8,
  },
  assistantText: {
    color: "#ececec",
    fontSize: MSG_SIZE,
    lineHeight: MSG_LINE,
    letterSpacing: MSG_TRACKING,
  },

  eventRow: { marginHorizontal: 16, marginVertical: 6, alignItems: "center" },
  eventText: { color: "#484f58", fontSize: 12 },
  workingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginHorizontal: 16,
    marginVertical: 8,
  },
  workingText: { color: "#6e7681", fontSize: 14, fontStyle: "italic" },
  toolRowFailed: { borderLeftColor: "#f85149" },
  toolTextFailed: { color: "#f85149" },
  toolRow: {
    alignSelf: "stretch",
    backgroundColor: "#141414",
    borderLeftWidth: 2,
    borderLeftColor: "#2a2a2a",
    marginHorizontal: 12,
    marginVertical: 3,
    padding: 8,
    borderRadius: 8,
    borderCurve: "continuous",
  },
  toolTitle: { color: "#8b949e", fontSize: 12, fontWeight: "600", marginBottom: 2 },
  thinkingRow: { marginHorizontal: 16, marginVertical: 4 },
  thinkingText: { color: "#6e7681", fontSize: 14, lineHeight: 20, fontStyle: "italic" },
  actionRow: { marginHorizontal: 12, marginVertical: 3, alignItems: "flex-start" },
  actionChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    // Hugs its content but never past the row: the title then ellipsizes
    // instead of running off the edge of the screen.
    alignSelf: "flex-start",
    maxWidth: "100%",
    backgroundColor: "#161b22",
    borderRadius: 10,
    borderCurve: "continuous",
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  actionTitle: { color: "#8b949e", fontSize: 13, flexShrink: 1 },
  // Mono runs visually larger at the same point size; a point down keeps
  // the chip's two faces on the same optical line.
  actionCode: { fontFamily: MONO, fontSize: 12 },
  // Verb as written by the harness descriptor — no case transform. It
  // reads as a label through weight and colour instead, which sits better
  // beside a lowercase command than shouting caps do.
  actionVerb: { color: "#6e7681", fontSize: 12, fontWeight: "600" },
  sheetAnchor: { position: "absolute", left: 0, top: 0, width: 1, height: 1 },
  actionChipFailed: { borderWidth: 1, borderColor: "#f85149" },
  actionMark: { color: "#484f58", fontSize: 12, lineHeight: 14 },
  actionSteps: { color: "#484f58", fontSize: 11 },
  actionSlot: { width: 14, height: 14, alignItems: "center", justifyContent: "center" },
  // iOS's small indicator is 20pt tall; scaled down it fits the slot
  // without the chip growing around it.
  spinner: { transform: [{ scale: 0.62 }] },
  actionDetail: {
    marginTop: 4,
    marginLeft: 8,
    borderLeftWidth: 2,
    borderLeftColor: "#21262d",
    paddingLeft: 8,
    gap: 6,
  },
  resultText: { color: "#6e7681" },
  actionGlyph: { color: "#8b949e", fontSize: 12, width: 16, textAlign: "center" },
  toolText: { color: "#8b949e", fontFamily: MONO, fontSize: 11 },
  // Composer dock: absolute strip pinned above the keyboard by an animated
  // bottom offset.
  dock: {
    position: "absolute",
    left: 12,
    right: 12,
    bottom: 0,
    paddingBottom: 10,
  },
  nativeInput: {
    position: "absolute",
    top: INPUT_PAD_TOP,
    left: 16,
    right: 16,
    color: "#ececec",
    backgroundColor: "transparent",
    fontSize: MSG_SIZE,
    letterSpacing: MSG_TRACKING,
    lineHeight: INPUT_LINE,
    paddingTop: 0,
    paddingBottom: 0,
    textAlignVertical: "top",
  },
  measurer: {
    position: "absolute",
    left: 16 + 5,
    right: 16 + 5,
    top: 0,
    opacity: 0,
    fontSize: MSG_SIZE,
    letterSpacing: MSG_TRACKING,
    lineHeight: INPUT_LINE,
  },
  sendSeat: { position: "absolute", right: SEND_GAP, bottom: SEND_GAP },
  // Fallback composer.
  fallbackRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  fallbackInput: {
    flex: 1,
    color: "#c9d1d9",
    backgroundColor: "#141414",
    borderRadius: 22,
    paddingHorizontal: 16,
    paddingVertical: 12,
    maxHeight: 120,
    fontSize: 17,
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "#238636",
    alignItems: "center",
    justifyContent: "center",
  },
  sendText: { color: "#fff", fontSize: 18, fontWeight: "700" },
  stopBtn: { backgroundColor: "#8b1e1e" },
  stopSquare: { width: 12, height: 12, borderRadius: 2, backgroundColor: "#fff" },
});
