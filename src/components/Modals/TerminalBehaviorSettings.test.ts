import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { useAppStore } from "../../store/useAppStore";
import { DisableMultilinePasteModal } from "./DisableMultilinePasteModal";
import { TerminalBehaviorSettings } from "./TerminalBehaviorSettings";
import { trackDialogActionKey } from "./useDialogIsolation";

describe("terminal behavior settings presentation", () => {
  it("renders the separate sections, radio choices and effective shortcut labels", () => {
    const preferences = { ...useAppStore.getInitialState().preferences, smart_ctrl_c: false, ctrl_v_paste: false };
    const html = renderToStaticMarkup(createElement(TerminalBehaviorSettings, {
      preferences,
      multilinePastePreferenceSaving: false,
      updatePreferences: async () => {},
      requestDisableMultilinePaste: () => {},
    }));
    for (const label of ["鼠标操作", "键盘操作", "粘贴安全", "打开右键菜单", "快速粘贴", "选中即复制", "多行粘贴前确认"]) {
      expect(html).toContain(label);
    }
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).toContain("<kbd>Ctrl+Shift+C</kbd> 复制 · <kbd>Ctrl+Shift+V</kbd> 粘贴");
    expect(html).toContain("<kbd>Ctrl+Shift+F</kbd> 查找");
  });

  it("disables only the multiline safety switch and announces its pending save", () => {
    const html = renderToStaticMarkup(createElement(TerminalBehaviorSettings, {
      preferences: useAppStore.getInitialState().preferences,
      multilinePastePreferenceSaving: true,
      updatePreferences: async () => {},
      requestDisableMultilinePaste: () => {},
    }));
    expect(html.match(/<input[^>]*disabled=""/g)).toHaveLength(1);
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*\/>多行粘贴前确认/);
    expect(html).toMatch(/role="status"[^>]*>正在保存…/);
  });

  it("renders the specified warning and marks cancellation as the initial action", () => {
    const html = renderToStaticMarkup(createElement(DisableMultilinePasteModal, { requestId: 42, onResolve: () => {} }));
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('data-dialog-request="42"');
    expect(html).toContain("data-dialog-protect-space");
    expect(html).toContain("关闭后，粘贴包含换行的内容可能直接执行命令，请仅粘贴可信内容。");
    expect(html).toMatch(/data-dialog-initial-focus="true" data-dialog-escape="true"[^>]*>取消/);
  });

  it.each(["Enter", " ", "Escape"])("consumes a held %j arriving at the risk dialog", (key) => {
    const risk = { hasAttribute: (name: string) => name === "data-dialog-protect-space" };
    const tracked = new Set<string>();
    expect(trackDialogActionKey({ key, repeat: true }, risk, tracked)).toBe(true);
    expect(trackDialogActionKey({ key, repeat: false }, risk, tracked)).toBe(false);
    expect(tracked.has(key)).toBe(true);
    expect(trackDialogActionKey({ key, repeat: true }, null, tracked)).toBe(true);
    expect(trackDialogActionKey({ key, repeat: false }, null, tracked)).toBe(false);
    expect(tracked.has(key)).toBe(false);
  });
});
