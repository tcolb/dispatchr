// The left drawer: sessions + spawn + disconnect — the app's home base in
// the drawer layout. Selecting a session swaps the main scene in place.

import { LegendList } from "@legendapp/list/react-native";
import { useMutation } from "@tanstack/react-query";
import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ConnectionConfig } from "../client";
import { DrawerRevealFx } from "../components/DrawerScrim";
import { GlassPillButton, IconButton } from "../components/IconButton";
import { SessionInfo, SessionInterface } from "../proto";
import { killSession, useSessions } from "../sessions";

export interface SessionSelection {
  id: string;
  chat: boolean;
  /** What this session presents; "hybrid" is the only one with a toggle. */
  interface: SessionInterface;
}

/** Interface of a session, tolerating daemons older than the field. */
export function sessionInterface(info: SessionInfo): SessionInterface {
  return info.interface ?? (info.chat === true ? "chat" : "terminal");
}

export function selectionOf(info: SessionInfo): SessionSelection {
  return { id: info.id, chat: info.chat === true, interface: sessionInterface(info) };
}

interface Props {
  cfg: ConnectionConfig;
  selected: string | null;
  onSelect(sel: SessionSelection): void;
  onSpawn(): void;
  onSettings(): void;
}

/** A session row, carrying whether it is the selected one. Selection has
 * to live IN the row data: a virtualized list re-renders a row when its
 * item changes, and nothing else — with the flag read from a closure the
 * highlight only appeared once a press forced the row to redraw. */
type SessionRow = SessionInfo & { active: boolean };

export function SessionDrawer({ cfg, selected, onSelect, onSpawn, onSettings }: Props) {
  const sessions = useSessions(cfg);
  const kill = useMutation({ mutationFn: (id: string) => killSession(cfg, id) });
  const rows: SessionRow[] = React.useMemo(
    () => (sessions.data ?? []).map((s) => ({ ...s, active: s.id === selected })),
    [sessions.data, selected],
  );

  const renderItem = ({ item }: { item: SessionRow }) => {
    const running = item.status.state === "running";
    const active = item.active;
    return (
      <Pressable
        style={({ pressed }) => [
          styles.row,
          active && styles.rowActive,
          pressed && !active && styles.rowPressed,
        ]}
        onPress={() => onSelect(selectionOf(item))}
        onLongPress={() => running && kill.mutate(item.id)}
      >
        <View style={[styles.dot, { backgroundColor: running ? "#3fb950" : "#8b949e" }]} />
        <View style={styles.rowBody}>
          <Text style={[styles.name, active && styles.nameActive]} numberOfLines={1}>
            {item.name}
          </Text>
          <Text style={[styles.dim, active && styles.dimActive]} numberOfLines={1}>
            {item.cmd.join(" ")}
            {item.status.state === "exited" ? ` · exited(${item.status.code ?? "?"})` : ""}
          </Text>
        </View>
      </Pressable>
    );
  };

  return (
    <SafeAreaView style={styles.root} edges={["top", "left"]}>
      <DrawerRevealFx>
      <View style={styles.header}>
        <Text style={styles.title}>landline</Text>
      </View>
      <LegendList
        data={rows}
        extraData={selected}
        keyExtractor={(s: SessionRow) => s.id}
        renderItem={renderItem}
        estimatedItemSize={54}
        recycleItems
        ListEmptyComponent={
          <Text style={[styles.dim, styles.empty]}>
            {sessions.isLoading ? "loading…" : "no sessions"}
          </Text>
        }
      />
      <View style={styles.gear}>
        <IconButton symbol="gearshape" fallback="⚙" onPress={onSettings} />
      </View>
      <View style={styles.fab}>
        <GlassPillButton label="New Session" symbol="plus" onPress={onSpawn} />
      </View>
      </DrawerRevealFx>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000000" },
  // Bottom controls nestle into the screen bottom (no safe-area lift):
  // the gear clears the display's rounded corner, the pill mirrors it.
  fab: { position: "absolute", right: 14, bottom: 14 },
  gear: { position: "absolute", left: 18, bottom: 18 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  title: { color: "#c9d1d9", fontSize: 18, fontWeight: "700" },
  newBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: "#238636",
    alignItems: "center",
    justifyContent: "center",
  },
  newText: { color: "#fff", fontSize: 18, fontWeight: "600" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginHorizontal: 8,
    marginVertical: 1,
    borderRadius: 12,
    borderCurve: "continuous",
  },
  // Selected row, the way a native sidebar marks one: a filled, generously
  // rounded capsule inset from the edges, with the text lifted to full
  // strength rather than a different colour.
  rowActive: { backgroundColor: "#1f1f1f" },
  rowPressed: { backgroundColor: "#141414" },
  nameActive: { color: "#ffffff", fontWeight: "600" },
  dimActive: { color: "#a8b3bd" },
  rowBody: { flex: 1 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  name: { color: "#c9d1d9", fontSize: 14, fontWeight: "500" },
  dim: { color: "#8b949e", fontSize: 11 },
  empty: { textAlign: "center", marginTop: 40 },
  footer: { padding: 16 },
});
