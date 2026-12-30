import React, { useId } from "react";
import type { AppPreferences } from "../../types";
import { clipboardShortcutLabels } from "../Terminal/terminalClipboard";

const sectionStyle = "min-w-0 space-y-3 rounded-lg border border-slate-200 dark:border-slate-800 p-3.5";
const descriptionStyle = "block text-[11px] leading-relaxed text-slate-600 dark:text-slate-400";

function PreferenceSwitch({ label, description, checked, saving, onChange }: {
  label: string;
  description: string;
  checked: boolean;
  saving?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const descriptionId = useId();
  return (
    <div>
      <label className="flex items-center gap-2 font-medium cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          disabled={saving}
          aria-describedby={descriptionId}
          onChange={(event) => onChange(event.target.checked)}
          className="accent-sky-500"
        />
        {label}
      </label>
      <p id={descriptionId} className={descriptionStyle}>{description}</p>
      {saving && <p role="status" className={descriptionStyle}>正在保存…</p>}
    </div>
  );
}

export const TerminalBehaviorSettings: React.FC<{
  preferences: AppPreferences;
  multilinePastePreferenceSaving: boolean;
  updatePreferences: (patch: Partial<AppPreferences>) => Promise<void>;
  requestDisableMultilinePaste: () => void;
}> = ({ preferences, multilinePastePreferenceSaving, updatePreferences, requestDisableMultilinePaste }) => {
  const shortcuts = clipboardShortcutLabels(preferences);
  return (
    <div className="space-y-4 text-slate-800 dark:text-slate-200">
      <fieldset className={sectionStyle}>
        <legend className="px-1 font-semibold">鼠标操作</legend>
        <fieldset className="space-y-1.5">
          <legend className="mb-1 font-medium">右键行为</legend>
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="radio"
              name="terminal-right-click"
              checked={!preferences.right_click_paste}
              onChange={() => void updatePreferences({ right_click_paste: false })}
              className="mt-0.5 accent-sky-500"
            />
            <span>打开右键菜单 <span className={descriptionStyle}>打开终端菜单，可选择复制、粘贴及其他操作。</span></span>
          </label>
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="radio"
              name="terminal-right-click"
              checked={preferences.right_click_paste}
              onChange={() => void updatePreferences({ right_click_paste: true })}
              className="mt-0.5 accent-sky-500"
            />
            <span>快速粘贴 <span className={descriptionStyle}>在终端内右键发起粘贴，按当前粘贴安全设置处理。</span></span>
          </label>
        </fieldset>
        <PreferenceSwitch
          label="选中即复制"
          description="开启后，选中文本即复制到剪贴板。关闭后，可用快捷键或右键菜单复制。"
          checked={preferences.copy_on_select}
          onChange={(checked) => void updatePreferences({ copy_on_select: checked })}
        />
      </fieldset>

      <fieldset className={sectionStyle}>
        <legend className="px-1 font-semibold">键盘操作</legend>
        <PreferenceSwitch
          label="Ctrl+C 智能复制"
          description="开启后，有选区时复制，无选区时中断。关闭后，Ctrl+C 始终交给终端。"
          checked={preferences.smart_ctrl_c}
          onChange={(checked) => void updatePreferences({ smart_ctrl_c: checked })}
        />
        <PreferenceSwitch
          label="Ctrl+V 快速粘贴"
          description="开启后，Ctrl+V 发起粘贴。关闭后，Ctrl+V 向终端发送原生控制字符。"
          checked={preferences.ctrl_v_paste}
          onChange={(checked) => void updatePreferences({ ctrl_v_paste: checked })}
        />
        <p className={descriptionStyle}>右键菜单提示 <kbd>{shortcuts.copy}</kbd> 复制 · <kbd>{shortcuts.paste}</kbd> 粘贴</p>
        <p className={descriptionStyle}>固定快捷键 <kbd>Ctrl+Shift+C</kbd> 复制 · <kbd>Ctrl+Shift+V</kbd> 粘贴 · <kbd>Ctrl+Shift+F</kbd> 查找</p>
      </fieldset>

      <fieldset className={sectionStyle}>
        <legend className="px-1 font-semibold">粘贴安全</legend>
        <PreferenceSwitch
          label="多行粘贴前确认"
          description="开启后，包含换行的文本会先预览并确认。关闭后，多行文本可直接粘贴。"
          checked={preferences.confirm_multiline_paste}
          saving={multilinePastePreferenceSaving}
          onChange={(checked) => {
            if (checked) void updatePreferences({ confirm_multiline_paste: true });
            else requestDisableMultilinePaste();
          }}
        />
      </fieldset>
    </div>
  );
};
