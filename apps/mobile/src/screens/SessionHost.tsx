// Main scene content of the drawer layout: the selected session. The top
// bar is a compact custom row INSIDE the rounded card (the genre-app
// pattern — UINavigationBar can't live inside a displaced card without
// forcing its own safe-area block above the corner radius).

import { Canvas, LinearGradient, Rect, vec } from "@shopify/react-native-skia";
import React from "react";
import { Dimensions, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ConnectionConfig } from "../client";
import { ChatView } from "../components/ChatView";
import { DrawerScrim } from "../components/DrawerScrim";
import { IconButton } from "../components/IconButton";
import { SwiftUI, SwiftUIModifiers } from "../native-ui";
import { Terminal } from "../components/Terminal";
import { useSelection } from "../selection";
import { dismissAllKeyboards } from "../kb";
import { drawerKit } from "../drawer-nav";

/** Bump on every UI change batch; shows in the dev bar so a stale bundle
 * is immediately visible on-device. */
const JS_REV = "r78";

/** Height of the top bar row itself (44pt button + 6pt padding each side). */
const BAR_HEIGHT = 56;

/** The genre's top treatment: no bar, no fill — the content simply
 * dissolves into the background on its way up past the status bar. It is
 * a continuous ramp from the very top pixel (behind the clock and battery)
 * down to nothing below the controls; any flat stretch at the top reads as
 * a black bar, which is the thing being avoided. */
function TopEdgeFade({ height }: { height: number }) {
  const { width } = Dimensions.get("window");
  return (
    <Canvas
      pointerEvents="none"
      style={{ position: "absolute", top: 0, left: 0, right: 0, height }}
    >
      <Rect x={0} y={0} width={width} height={height}>
        <LinearGradient
          start={vec(0, 0)}
          end={vec(0, height)}
          // A veil, not a lid: enough to keep the status glyphs and the
          // buttons legible over moving content, gone by the row's bottom
          // edge. Text passing underneath should still be readable — if it
          // vanishes, this has become the black bar it replaced.
          positions={[0, 0.5, 0.8, 1]}
          colors={[
            "rgba(0,0,0,0.82)",
            "rgba(0,0,0,0.55)",
            "rgba(0,0,0,0.2)",
            "rgba(0,0,0,0)",
          ]}
        />
      </Rect>
    </Canvas>
  );
}

interface Props {
  cfg: ConnectionConfig;
  openDrawer(): void;
}

function TopBar({ openDrawer }: { openDrawer(): void }) {
  const { selection, view, setView } = useSelection();
  return (
    <View style={styles.bar}>
      <IconButton
        symbol="line.3.horizontal"
        fallback="☰"
        onPress={() => {
          dismissAllKeyboards();
          openDrawer();
        }}
      />
      <View style={styles.barCenter}>
        {/* Only a hybrid session has two views to switch between; a
            terminal- or chat-only session names itself instead. */}
        {selection?.interface === "hybrid" ? (
          SwiftUI !== null && SwiftUIModifiers !== null ? (
            <SwiftUI.Host style={{ width: 190, height: 44 }} colorScheme="dark">
              <SwiftUI.Picker
                selection={view}
                onSelectionChange={(v) => setView(v as "terminal" | "chat")}
                modifiers={[
                  SwiftUIModifiers.pickerStyle("segmented"),
                  // Segmented controls have a fixed intrinsic height that
                  // frame() cannot stretch; large control size matches the
                  // 44pt bar buttons.
                  SwiftUIModifiers.controlSize("large"),
                  SwiftUIModifiers.frame({ width: 190, height: 44 }),
                ]}
              >
                <SwiftUI.Text modifiers={[SwiftUIModifiers.tag("terminal")]}>
                  terminal
                </SwiftUI.Text>
                <SwiftUI.Text modifiers={[SwiftUIModifiers.tag("chat")]}>chat</SwiftUI.Text>
              </SwiftUI.Picker>
            </SwiftUI.Host>
          ) : (
          <View style={styles.segments}>
            {(["terminal", "chat"] as const).map((v) => (
              <Pressable
                key={v}
                style={[styles.segment, view === v && styles.segmentActive]}
                onPress={() => setView(v)}
              >
                <Text style={view === v ? styles.segTextActive : styles.segText}>{v}</Text>
              </Pressable>
            ))}
          </View>
          )
        ) : (
          <Text style={styles.title}>{selection ? selection.id : "landline"}</Text>
        )}
      </View>
      {/* Balance the menu button so the center stays centered. In dev,
          doubles as a bundle-freshness stamp. */}
      <View style={{ width: 44, alignItems: "center", justifyContent: "center" }}>
        {__DEV__ && <Text style={styles.stamp}>{JS_REV}</Text>}
      </View>
    </View>
  );
}

/** Worklet-free fallback: drop keyboards whenever the drawer's nav state
 * flips to open (covers gesture opens even if the progress worklet path
 * fails). Rendered only when the drawer stack is available so the hook
 * call is unconditional within it. */
function DismissOnDrawerOpen() {
  const status = drawerKit!.useDrawerStatus!();
  React.useEffect(() => {
    if (status === "open") dismissAllKeyboards();
  }, [status]);
  return null;
}

export function SessionHost({ cfg, openDrawer }: Props) {
  const { selection, view } = useSelection();
  // Inset padding, not SafeAreaView: SafeAreaView re-measures during the
  // drawer's slide animation and visibly jumps.
  const insets = useSafeAreaInsets();

  // The session's interface has the final say: a chat-only session never
  // shows the terminal, a terminal-only session never shows chat.
  const activeView =
    selection === null
      ? "terminal"
      : selection.interface === "chat"
        ? "chat"
        : selection.interface === "terminal"
          ? "terminal"
          : view;
  // The bar floats over the content: the chat feed scrolls under its fade,
  // while the terminal grid is padded clear of it (a cell grid sliding
  // under a gradient reads as a rendering bug, not a fade).
  const barZone = insets.top + BAR_HEIGHT;
  return (
    <View style={styles.root}>
      {drawerKit?.useDrawerStatus !== undefined && <DismissOnDrawerOpen />}
      {selection === null ? (
        <View style={[styles.emptyWrap, { paddingTop: barZone }]}>
          <Text style={styles.emptyTitle}>No session selected</Text>
          <Pressable onPress={openDrawer} style={styles.emptyBtn}>
            <Text style={styles.emptyBtnText}>Open sessions</Text>
          </Pressable>
        </View>
      ) : activeView === "chat" ? (
        <ChatView cfg={cfg} session={selection.id} topInset={barZone} />
      ) : (
        <View style={{ flex: 1, paddingTop: barZone }}>
          <Terminal cfg={cfg} session={selection.id} onBack={openDrawer} showBack={false} />
        </View>
      )}
      {/* Same height as the list's indicator inset: one number for where
          the bar zone ends and the readable area begins. */}
      <TopEdgeFade height={barZone} />
      <View style={[styles.barLayer, { top: insets.top }]}>
        <TopBar openDrawer={openDrawer} />
      </View>
      <DrawerScrim />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000000" },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  barCenter: { flex: 1, alignItems: "center" },
  barLayer: { position: "absolute", left: 0, right: 0 },
  title: { color: "#c9d1d9", fontSize: 15, fontWeight: "600" },
  stamp: { color: "#30363d", fontSize: 10 },
  segments: {
    flexDirection: "row",
    backgroundColor: "#141414",
    borderRadius: 8,
    padding: 2,
  },
  segment: { paddingHorizontal: 14, paddingVertical: 4, borderRadius: 6 },
  segmentActive: { backgroundColor: "#2a2a2a" },
  segText: { color: "#8b949e", fontSize: 13 },
  segTextActive: { color: "#c9d1d9", fontSize: 13, fontWeight: "600" },
  emptyWrap: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16 },
  emptyTitle: { color: "#8b949e", fontSize: 16 },
  emptyBtn: {
    backgroundColor: "#238636",
    borderRadius: 8,
    paddingHorizontal: 18,
    paddingVertical: 10,
  },
  emptyBtnText: { color: "#fff", fontWeight: "600" },
});
