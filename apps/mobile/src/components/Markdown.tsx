// Markdown rendering for agent prose.
//
// Agents write markdown; showing raw `**bold**` is showing the wire, not
// the message. The maintained RN markdown libraries all pull a native
// module (react-native-svg, vector-icons) and so a new binary — while the
// parser itself, `marked`, is zero-dependency pure JS. So: standard lexer,
// our own renderer. It costs ~150 lines and buys exact control over the
// typography the feed already uses.

import { marked, type Token, type Tokens } from "marked";
import React from "react";
import { Linking, StyleSheet, Text, View } from "react-native";
import { HorizontalStrip } from "./HorizontalStrip";

interface Props {
  text: string;
  /** Base text style; block spacing and code styling derive from it. */
  style: { fontSize: number; lineHeight: number; color: string; letterSpacing?: number };
  /** Monospace family for code spans and fences. */
  mono: string;
  /** The message column's gutter. Wide blocks (code, tables) cancel it so
   * they can scroll all the way to the screen edge, while still starting
   * at the gutter like everything else. */
  bleed?: number;
  selectable?: boolean;
}

/** Inline tokens → nested <Text>. Everything here inherits the parent's
 * size and colour, so styling composes the way markdown expects. */
function inline(tokens: Token[] | undefined, mono: string, key = "i"): React.ReactNode {
  if (tokens === undefined) return null;
  return tokens.map((t, idx) => {
    const k = `${key}.${idx}`;
    switch (t.type) {
      case "strong":
        return (
          <Text key={k} style={styles.strong}>
            {inline((t as Tokens.Strong).tokens, mono, k)}
          </Text>
        );
      case "em":
        return (
          <Text key={k} style={styles.em}>
            {inline((t as Tokens.Em).tokens, mono, k)}
          </Text>
        );
      case "del":
        return (
          <Text key={k} style={styles.del}>
            {inline((t as Tokens.Del).tokens, mono, k)}
          </Text>
        );
      case "codespan":
        return (
          <Text key={k} style={[styles.codespan, { fontFamily: mono }]}>
            {(t as Tokens.Codespan).text}
          </Text>
        );
      case "link": {
        const link = t as Tokens.Link;
        return (
          <Text
            key={k}
            style={styles.link}
            onPress={() => Linking.openURL(link.href).catch(() => {})}
          >
            {inline(link.tokens, mono, k)}
          </Text>
        );
      }
      case "br":
        return <Text key={k}>{"\n"}</Text>;
      case "image": {
        // No dimensions are known ahead of time and a mis-sized image
        // shoves the whole feed around, so the alt text stands in and the
        // URL opens.
        const img = t as Tokens.Image;
        return (
          <Text
            key={k}
            style={styles.link}
            onPress={() => Linking.openURL(img.href).catch(() => {})}
          >
            {img.text !== "" ? img.text : "image"}
          </Text>
        );
      }
      case "escape":
        return <Text key={k}>{(t as Tokens.Escape).text}</Text>;
      default: {
        // text, html, and anything else: show the raw characters.
        const any = t as { tokens?: Token[]; text?: string; raw?: string };
        if (any.tokens !== undefined) return <Text key={k}>{inline(any.tokens, mono, k)}</Text>;
        return <Text key={k}>{any.text ?? any.raw ?? ""}</Text>;
      }
    }
  });
}

/** One list, flattened to rows so nesting keeps its own bullets. */
function listRows(
  list: Tokens.List,
  p: Props,
  depth: number,
  key: string,
): React.ReactNode[] {
  const rows: React.ReactNode[] = [];
  list.items.forEach((item, idx) => {
    const marker = list.ordered ? `${(Number(list.start) || 1) + idx}.` : "•";
    const [first, ...rest] = item.tokens ?? [];
    rows.push(
      <View key={`${key}.${idx}`} style={[styles.listRow, { marginLeft: depth * 16 }]}>
        <Text style={[p.style, styles.bullet]}>{marker}</Text>
        <Text style={[p.style, styles.listText]} selectable={p.selectable}>
          {first !== undefined && "tokens" in first
            ? inline((first as Tokens.Text).tokens, p.mono, `${key}.${idx}`)
            : ((first as { text?: string } | undefined)?.text ?? "")}
        </Text>
      </View>,
    );
    for (const [n, sub] of rest.entries()) {
      if (sub.type === "list") {
        rows.push(...listRows(sub as Tokens.List, p, depth + 1, `${key}.${idx}.${n}`));
      } else {
        rows.push(...blocks([sub], p, `${key}.${idx}.${n}`, depth + 1));
      }
    }
  });
  return rows;
}

function blocks(tokens: Token[], p: Props, key: string, depth = 0): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  tokens.forEach((t, idx) => {
    const k = `${key}.${idx}`;
    switch (t.type) {
      case "space":
        return;
      case "heading": {
        const h = t as Tokens.Heading;
        const bump = h.depth <= 2 ? 4 : 2;
        out.push(
          <Text
            key={k}
            selectable={p.selectable}
            style={[
              p.style,
              styles.heading,
              { fontSize: p.style.fontSize + bump, lineHeight: p.style.lineHeight + bump },
            ]}
          >
            {inline(h.tokens, p.mono, k)}
          </Text>,
        );
        return;
      }
      case "code": {
        const c = t as Tokens.Code;
        const bleed = p.bleed ?? 0;
        out.push(
          <HorizontalStrip
            key={k}
            style={[styles.wideScroll, { marginHorizontal: -bleed }]}
            contentContainerStyle={{ paddingHorizontal: bleed }}
          >
            <View style={styles.codeBlock}>
              <Text
                selectable={p.selectable}
                style={[
                  styles.codeText,
                  { fontFamily: p.mono, fontSize: p.style.fontSize - 3 },
                ]}
              >
                {c.text}
              </Text>
            </View>
          </HorizontalStrip>,
        );
        return;
      }
      case "blockquote": {
        const b = t as Tokens.Blockquote;
        out.push(
          <View key={k} style={styles.quote}>
            {blocks(b.tokens ?? [], p, k, depth)}
          </View>,
        );
        return;
      }
      case "list":
        out.push(...listRows(t as Tokens.List, p, depth, k));
        return;
      case "hr":
        out.push(<View key={k} style={styles.rule} />);
        return;
      case "table": {
        // Agents reach for tables constantly. A wide one scrolls inside
        // its own row rather than stretching the message column.
        const tb = t as Tokens.Table;
        const align = tb.align ?? [];
        const cell = (
          c: Tokens.TableCell,
          col: number,
          rowKey: string,
          header: boolean,
        ) => (
          <View key={`${rowKey}.${col}`} style={styles.cell}>
            <Text
              selectable={p.selectable}
              style={[
                p.style,
                styles.cellText,
                header && styles.cellHeader,
                align[col] === "center" && styles.cellCenter,
                align[col] === "right" && styles.cellRight,
              ]}
            >
              {inline(c.tokens, p.mono, `${rowKey}.${col}`)}
            </Text>
          </View>
        );
        out.push(
          <HorizontalStrip
            key={k}
            style={[styles.wideScroll, { marginHorizontal: -(p.bleed ?? 0) }]}
            contentContainerStyle={[styles.tableContent, { paddingHorizontal: p.bleed ?? 0 }]}
          >
            <View style={styles.table}>
              <View style={[styles.tableRow, styles.tableHeadRow]}>
                {tb.header.map((c, col) => cell(c, col, `${k}.h`, true))}
              </View>
              {tb.rows.map((row, r) => (
                <View key={`${k}.${r}`} style={styles.tableRow}>
                  {row.map((c, col) => cell(c, col, `${k}.${r}`, false))}
                </View>
              ))}
            </View>
          </HorizontalStrip>,
        );
        return;
      }
      default: {
        const any = t as { tokens?: Token[]; text?: string; raw?: string };
        out.push(
          <Text key={k} style={[p.style, styles.paragraph]} selectable={p.selectable}>
            {any.tokens !== undefined
              ? inline(any.tokens, p.mono, k)
              : (any.text ?? any.raw ?? "")}
          </Text>,
        );
      }
    }
  });
  return out;
}

export function Markdown(props: Props) {
  // Items arrive whole and never change, so one lex per item is the whole
  // cost — memoized on the text itself.
  const tokens = React.useMemo(() => {
    try {
      return marked.lexer(props.text);
    } catch {
      return null;
    }
  }, [props.text]);
  if (tokens === null) {
    return (
      <Text style={props.style} selectable={props.selectable}>
        {props.text}
      </Text>
    );
  }
  return <View>{blocks(tokens, props, "b")}</View>;
}

const styles = StyleSheet.create({
  paragraph: { marginBottom: 6 },
  heading: { fontWeight: "700", marginTop: 6, marginBottom: 4 },
  strong: { fontWeight: "700" },
  em: { fontStyle: "italic" },
  del: { textDecorationLine: "line-through" },
  link: { color: "#58a6ff", textDecorationLine: "underline" },
  codespan: { color: "#e6edf3", backgroundColor: "#1c1c1c" },
  codeBlock: {
    backgroundColor: "#111111",
    borderRadius: 10,
    borderCurve: "continuous",
    padding: 10,
  },
  codeText: { color: "#c9d1d9" },
  quote: {
    borderLeftWidth: 2,
    borderLeftColor: "#30363d",
    paddingLeft: 10,
    marginVertical: 4,
  },
  listRow: { flexDirection: "row", gap: 8, marginBottom: 4 },
  bullet: { opacity: 0.6 },
  listText: { flex: 1 },
  rule: { height: 1, backgroundColor: "#21262d", marginVertical: 10 },
  // Full-bleed strip: cancels the column gutter so the content can reach
  // the screen edge, then pays it back as padding so at rest it lines up
  // with the prose.
  wideScroll: { marginVertical: 8 },
  tableContent: { alignItems: "flex-start" },
  table: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "#30363d",
    borderRadius: 10,
    borderCurve: "continuous",
    overflow: "hidden",
  },
  tableRow: {
    flexDirection: "row",
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "#21262d",
  },
  tableHeadRow: { backgroundColor: "#141414", borderTopWidth: 0 },
  cell: { paddingHorizontal: 12, paddingVertical: 8, minWidth: 72 },
  cellText: { marginBottom: 0 },
  cellHeader: { fontWeight: "700" },
  cellCenter: { textAlign: "center" },
  cellRight: { textAlign: "right" },
});
