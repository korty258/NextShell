import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TerminalTab } from "../../types";
import { TerminalWorkspace } from "./TerminalWorkspace";

const workspace = vi.hoisted(() => ({
  tabs: ["A", "B", "C"].map((id) => ({ id, protocol: "local", status: "connected", title: id })),
  activeTabId: "A",
  secondaryTabId: "B",
  splitMode: "vertical",
  localShells: [],
  sftpOpen: false,
}));

vi.mock("../../store/useAppStore", () => ({
  useAppStore: (select: (state: typeof workspace) => unknown) => select(workspace),
}));
vi.mock("../Sftp/SftpPanel", () => ({ SftpPanel: () => null }));
vi.mock("./TerminalPane", () => ({
  TerminalPane: ({ tab, isFocused }: { tab: TerminalTab; isFocused: boolean }) =>
    createElement("span", { "data-terminal-id": tab.id, "data-focused": String(isFocused) }),
}));

describe("terminal workspace instance ownership", () => {
  it.each(["vertical", "horizontal", "none"])("renders one terminal per session in %s layout", (mode) => {
    workspace.splitMode = mode;
    workspace.activeTabId = "A";
    workspace.secondaryTabId = "B";
    const before = renderToStaticMarkup(createElement(TerminalWorkspace));
    workspace.activeTabId = "B";
    workspace.secondaryTabId = "A";
    const after = renderToStaticMarkup(createElement(TerminalWorkspace));
    for (const id of ["A", "B", "C"]) {
      const pane = new RegExp(`data-terminal-id="${id}"`, "g");
      expect(before.match(pane)).toHaveLength(1);
      expect(after.match(pane)).toHaveLength(1);
    }
    expect(before).toContain('data-terminal-id="A" data-focused="true"');
    expect(after).toContain('data-terminal-id="B" data-focused="true"');
  });
});
