// A horizontally scrollable strip inside the session view (wide code
// blocks, tables — anything that outruns the message column).
//
// The drawer's swipe gesture covers the whole screen, so by default a
// sideways drag on one of these pulls the session card away instead of
// scrolling the content. The drawer publishes its pan gesture through
// `DrawerGestureContext` exactly so children can compose with it: this
// strip's own scroll gesture declares that it BLOCKS that pan, which makes
// the drawer wait for the scroll to fail before it can claim the drag.
// Content in the session view wins; the drawer still answers drags that
// start anywhere else.

import React from "react";
import { ScrollView, type ScrollViewProps, type ViewStyle } from "react-native";

const kit: {
  Gesture: any;
  GestureDetector: React.ComponentType<{ gesture: unknown; children: React.ReactNode }>;
  DrawerGestureContext: React.Context<unknown>;
} | null = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const gh = require("react-native-gesture-handler");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const drawer = require("react-native-drawer-layout");
    if (!gh.Gesture?.Native || !gh.GestureDetector || !drawer.DrawerGestureContext) {
      return null;
    }
    return {
      Gesture: gh.Gesture,
      GestureDetector: gh.GestureDetector,
      DrawerGestureContext: drawer.DrawerGestureContext,
    };
  } catch {
    return null;
  }
})();

interface Props extends ScrollViewProps {
  children: React.ReactNode;
  style?: ViewStyle | ViewStyle[];
}

function Strip({ children, ...rest }: Props) {
  const k = kit!;
  const drawerPan = React.useContext(k.DrawerGestureContext);
  const gesture = React.useMemo(() => {
    const native = k.Gesture.Native();
    // No drawer above us (stack layout, or a version without the context):
    // the plain scroll is already correct.
    return drawerPan === undefined ? native : native.blocksExternalGesture(drawerPan);
  }, [drawerPan, k]);
  return (
    <k.GestureDetector gesture={gesture}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} {...rest}>
        {children}
      </ScrollView>
    </k.GestureDetector>
  );
}

export function HorizontalStrip(props: Props) {
  if (kit === null) {
    return (
      <ScrollView horizontal showsHorizontalScrollIndicator={false} {...props}>
        {props.children}
      </ScrollView>
    );
  }
  return <Strip {...props} />;
}
