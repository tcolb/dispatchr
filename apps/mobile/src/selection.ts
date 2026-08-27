// Currently selected session in the drawer layout. A tiny store so the
// spawn modal (on the root stack, outside the drawer) can select the
// session it just created.

import { create } from "zustand";
import { SessionSelection } from "./screens/SessionDrawer";

interface SelectionState {
  selection: SessionSelection | null;
  view: "terminal" | "chat";
  setSelection(sel: SessionSelection | null): void;
  setView(view: "terminal" | "chat"): void;
}

/** Opening view for a session: its interface decides, and for a hybrid
 * session the terminal is the default half. */
function initialView(sel: SessionSelection | null): "terminal" | "chat" {
  return sel?.interface === "chat" ? "chat" : "terminal";
}

export const useSelection = create<SelectionState>((set) => ({
  selection: null,
  view: "terminal",
  setSelection: (selection) => set({ selection, view: initialView(selection) }),
  setView: (view) => set({ view }),
}));
