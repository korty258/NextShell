import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/ipc";
import type { AppPreferences } from "../types";
import { useAppStore } from "./useAppStore";

vi.mock("../lib/ipc", () => ({
  api: {
    getPreferences: vi.fn(),
    savePreferences: vi.fn(),
    vaultStatus: vi.fn(async () => ({ locked: false, master_password_enabled: false })),
    detectLocalShells: vi.fn(async () => []),
    listGroups: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    listQuickCommands: vi.fn(async () => []),
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const defaults = useAppStore.getInitialState().preferences;
const save = vi.mocked(api.savePreferences);
const read = vi.mocked(api.getPreferences);

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({ monitorOpen: false });
  read.mockResolvedValue(defaults);
  save.mockImplementation(async (preferences) => preferences);
});

describe("terminal preference persistence", () => {
  it("defaults to a menu, smart copy, quick paste and multiline confirmation", () => {
    expect(useAppStore.getState().preferences).toMatchObject({
      copy_on_select: true,
      right_click_paste: false,
      smart_ctrl_c: true,
      ctrl_v_paste: true,
      confirm_multiline_paste: true,
    });
  });

  it("fills in missing terminal fields without resetting other values and orders a save after startup", async () => {
    const incoming = deferred<AppPreferences>();
    read.mockReturnValueOnce(incoming.promise);
    const startup = useAppStore.getState().bootstrap();
    const editing = useAppStore.getState().updatePreferences({ smart_ctrl_c: false });
    const { smart_ctrl_c, ctrl_v_paste, confirm_multiline_paste, ...legacy } = defaults;
    expect([smart_ctrl_c, ctrl_v_paste, confirm_multiline_paste]).toEqual([true, true, true]);
    incoming.resolve({ ...legacy, right_click_paste: true, font_size: 19 } as AppPreferences);
    await Promise.all([startup, editing]);
    expect(save).toHaveBeenCalledExactlyOnceWith({
      ...defaults, right_click_paste: true, font_size: 19, smart_ctrl_c: false,
    });
    expect(useAppStore.getState().preferences).toEqual(save.mock.calls[0][0]);
  });

  it("loads saved false values on restart", async () => {
    const saved = {
      ...defaults, smart_ctrl_c: false, ctrl_v_paste: false, confirm_multiline_paste: false, font_size: 18,
    };
    read.mockResolvedValueOnce(saved);
    await useAppStore.getState().bootstrap();
    expect(useAppStore.getState().preferences).toEqual(saved);
    expect(save).not.toHaveBeenCalled();
  });

  it("reloads confirmed preferences before writing after a startup read failure", async () => {
    read.mockRejectedValueOnce(new Error("synthetic startup read failure"));
    await useAppStore.getState().bootstrap();
    read.mockRejectedValueOnce(new Error("synthetic reload failure"));
    await useAppStore.getState().updatePreferences({ ctrl_v_paste: false });
    expect(save).not.toHaveBeenCalled();
    expect(useAppStore.getState().preferences.ctrl_v_paste).toBe(true);

    const persisted = { ...defaults, font_size: 21, right_click_paste: true };
    read.mockResolvedValueOnce(persisted);
    await useAppStore.getState().updatePreferences({ smart_ctrl_c: false });
    expect(save).toHaveBeenCalledExactlyOnceWith({ ...persisted, smart_ctrl_c: false });
    expect(useAppStore.getState().preferences).toEqual(save.mock.calls[0][0]);
  });

  it("serializes requests and preserves later choices for multiple fields and repeated toggles", async () => {
    const first = deferred<AppPreferences>();
    const second = deferred<AppPreferences>();
    save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const update = useAppStore.getState().updatePreferences;
    const turningOff = update({ ctrl_v_paste: false });
    const mouse = update({ right_click_paste: true });
    const turningOn = update({ ctrl_v_paste: true, smart_ctrl_c: false });
    expect(useAppStore.getState().preferences).toMatchObject({
      ctrl_v_paste: true, smart_ctrl_c: false, right_click_paste: true,
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ ...defaults, ctrl_v_paste: false }));
    first.resolve({ ...defaults, ctrl_v_paste: false });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(useAppStore.getState().preferences.ctrl_v_paste).toBe(true);
    expect(save.mock.calls[1][0]).toEqual({ ...defaults, ctrl_v_paste: false, right_click_paste: true });
    second.resolve(save.mock.calls[1][0]);
    await Promise.all([turningOff, mouse, turningOn]);
    expect(save).toHaveBeenCalledTimes(3);
    expect(save.mock.calls[2][0]).toEqual({ ...defaults, right_click_paste: true, smart_ctrl_c: false });
    expect(useAppStore.getState().preferences).toEqual(save.mock.calls[2][0]);
  });

  it("restores the confirmed value after failure without persisting a failed earlier patch", async () => {
    const first = deferred<AppPreferences>();
    const second = deferred<AppPreferences>();
    save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const update = useAppStore.getState().updatePreferences;
    const earlier = update({ copy_on_select: false, font_size: 20 });
    const later = update({ font_size: 18, right_click_paste: true });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    first.reject(new Error("synthetic IO failure"));
    await earlier;
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][0]).toEqual({ ...defaults, font_size: 18, right_click_paste: true });
    expect(useAppStore.getState().preferences).toEqual(save.mock.calls[1][0]);
    expect(useAppStore.getState().toast?.text).toContain("保存偏好失败");
    second.resolve(save.mock.calls[1][0]);
    await later;
    expect(useAppStore.getState().preferences).toEqual(save.mock.calls[1][0]);
  });

  it("restarts monitoring for a persisted interval change and restores the interval after failure", async () => {
    const restart = vi.fn(async () => {});
    useAppStore.setState({ restartMonitorForActiveTab: restart });
    await useAppStore.getState().updatePreferences({ monitor_interval_ms: 1000 });
    expect(restart).toHaveBeenCalledTimes(1);
    save.mockRejectedValueOnce(new Error("synthetic monitor preference failure"));
    await useAppStore.getState().updatePreferences({ monitor_interval_ms: 5000 });
    expect(restart).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().preferences.monitor_interval_ms).toBe(1000);
  });
});

describe("disable multiline confirmation settings gesture", () => {
  function request() {
    useAppStore.getState().setSettingsModalOpen(true, "terminal");
    useAppStore.getState().requestDisableMultilinePaste();
    return useAppStore.getState().disableMultilinePasteRequest!;
  }

  it("cancels without writing and requires a fresh decision on every transition to off", async () => {
    const first = request();
    const actions = useAppStore.getState();
    expect(actions.settingsPage).toBe("terminal");
    expect(actions.preferences.confirm_multiline_paste).toBe(true);
    await actions.resolveDisableMultilinePaste(first, false);
    expect(useAppStore.getState().disableMultilinePasteRequest).toBeNull();
    expect(save).not.toHaveBeenCalled();
    const second = request();
    expect(second).not.toBe(first);
    await actions.resolveDisableMultilinePaste(first, true);
    expect(save).not.toHaveBeenCalled();
    await actions.resolveDisableMultilinePaste(second, true);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(false);
    await actions.updatePreferences({ confirm_multiline_paste: true });
    expect(request()).not.toBe(second);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    useAppStore.getState().setSettingsModalOpen(false);
    expect(useAppStore.getState().disableMultilinePasteRequest).toBeNull();
  });

  it("keeps confirmation active until saving succeeds and reports failures", async () => {
    const writing = deferred<AppPreferences>();
    save.mockReturnValueOnce(writing.promise);
    const id = request();
    const approving = useAppStore.getState().resolveDisableMultilinePaste(id, true);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    await vi.waitFor(() => expect(save.mock.calls[0]?.[0].confirm_multiline_paste).toBe(false));
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    writing.reject(new Error("synthetic safe-setting failure"));
    await approving;
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    expect(useAppStore.getState().toast?.text).toContain("保存偏好失败");
  });

  it("F01-V01 keeps a pending enable effective and rejects disabling during its save", async () => {
    useAppStore.setState({ preferences: { ...defaults, confirm_multiline_paste: false } });
    const writing = deferred<AppPreferences>();
    save.mockReturnValueOnce(writing.promise);
    const actions = useAppStore.getState();
    actions.setSettingsModalOpen(true, "terminal");
    const enabling = actions.updatePreferences({ confirm_multiline_paste: true });
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(true);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    actions.requestDisableMultilinePaste();
    expect(useAppStore.getState().disableMultilinePasteRequest).toBeNull();
    await actions.updatePreferences({ confirm_multiline_paste: false });
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    await vi.waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(defaults));
    writing.resolve(defaults);
    await enabling;
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(false);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("F01-V02 never creates a second confirmation during an approved disable", async () => {
    const writing = deferred<AppPreferences>();
    save.mockReturnValueOnce(writing.promise);
    const id = request();
    const actions = useAppStore.getState();
    const disabling = actions.resolveDisableMultilinePaste(id, true);
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(true);
    actions.requestDisableMultilinePaste();
    actions.requestDisableMultilinePaste();
    expect(useAppStore.getState().disableMultilinePasteRequest).toBeNull();
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    const disabled = { ...defaults, confirm_multiline_paste: false };
    await vi.waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(disabled));
    writing.resolve(disabled);
    await disabling;
    actions.requestDisableMultilinePaste();
    expect(useAppStore.getState().disableMultilinePasteRequest).toBeNull();
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(false);
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(false);
  });

  it("F01-V03 recovers protection and permits a fresh request after a disable failure", async () => {
    const writing = deferred<AppPreferences>();
    save.mockReturnValueOnce(writing.promise);
    const id = request();
    const actions = useAppStore.getState();
    const disabling = actions.resolveDisableMultilinePaste(id, true);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    writing.reject(new Error("synthetic disable failure"));
    await disabling;
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(false);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    expect(useAppStore.getState().toast?.text).toContain("synthetic disable failure");
    actions.requestDisableMultilinePaste();
    const retryId = useAppStore.getState().disableMultilinePasteRequest;
    expect(retryId).not.toBeNull();
    expect(retryId).not.toBe(id);
    await actions.resolveDisableMultilinePaste(retryId!, false);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("F01-V04 requires a new approval after an enable is confirmed", async () => {
    const previousId = request();
    const actions = useAppStore.getState();
    await actions.resolveDisableMultilinePaste(previousId, false);
    useAppStore.setState({ preferences: { ...defaults, confirm_multiline_paste: false } });
    await actions.updatePreferences({ confirm_multiline_paste: true });
    actions.requestDisableMultilinePaste();
    const currentId = useAppStore.getState().disableMultilinePasteRequest;
    expect(currentId).not.toBeNull();
    expect(currentId).not.toBe(previousId);
    await actions.resolveDisableMultilinePaste(previousId, true);
    expect(save).toHaveBeenCalledExactlyOnceWith(defaults);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    await actions.resolveDisableMultilinePaste(currentId!, true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(false);
  });

  it("F01-V05 retains the saving state across closing, reopening and switching settings pages", async () => {
    const writing = deferred<AppPreferences>();
    save.mockReturnValueOnce(writing.promise);
    const id = request();
    const actions = useAppStore.getState();
    const disabling = actions.resolveDisableMultilinePaste(id, true);
    actions.setSettingsModalOpen(false);
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(true);
    actions.setSettingsModalOpen(true, "terminal");
    actions.requestDisableMultilinePaste();
    expect(useAppStore.getState().disableMultilinePasteRequest).toBeNull();
    actions.setSettingsPage("appearance");
    actions.setSettingsPage("terminal");
    actions.requestDisableMultilinePaste();
    expect(useAppStore.getState().disableMultilinePasteRequest).toBeNull();
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(true);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(true);
    writing.resolve({ ...defaults, confirm_multiline_paste: false });
    await disabling;
    expect(save).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(false);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(false);
  });

  it("F01-V06 queues ordinary edits during a safety write and discards their conflicting safety field", async () => {
    const safetyWrite = deferred<AppPreferences>();
    const ordinaryWrite = deferred<AppPreferences>();
    save.mockReturnValueOnce(safetyWrite.promise).mockReturnValueOnce(ordinaryWrite.promise);
    const id = request();
    const actions = useAppStore.getState();
    const disabling = actions.resolveDisableMultilinePaste(id, true);
    const editing = actions.updatePreferences({ confirm_multiline_paste: true, right_click_paste: true });
    expect(useAppStore.getState().preferences).toMatchObject({
      confirm_multiline_paste: true, right_click_paste: true,
    });
    const disabled = { ...defaults, confirm_multiline_paste: false };
    await vi.waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(disabled));
    safetyWrite.resolve(disabled);
    await disabling;
    const expected = { ...disabled, right_click_paste: true };
    await vi.waitFor(() => expect(save).toHaveBeenNthCalledWith(2, expected));
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(false);
    expect(useAppStore.getState().preferences).toEqual(expected);
    ordinaryWrite.resolve(expected);
    await editing;
    expect(useAppStore.getState().preferences).toEqual(expected);
  });

  it("F01-V08 consumes approval once and rejects stale callbacks and unapproved off writes", async () => {
    const oldId = request();
    const actions = useAppStore.getState();
    actions.setSettingsPage("appearance");
    actions.setSettingsPage("terminal");
    actions.requestDisableMultilinePaste();
    const id = useAppStore.getState().disableMultilinePasteRequest!;
    expect(id).not.toBe(oldId);
    await actions.resolveDisableMultilinePaste(oldId, true);
    await actions.updatePreferences({ confirm_multiline_paste: false });
    expect(save).not.toHaveBeenCalled();
    expect(useAppStore.getState().disableMultilinePasteRequest).toBe(id);

    const writing = deferred<AppPreferences>();
    save.mockReturnValueOnce(writing.promise);
    const disabling = actions.resolveDisableMultilinePaste(id, true);
    await actions.resolveDisableMultilinePaste(id, true);
    await actions.resolveDisableMultilinePaste(id, false);
    await actions.resolveDisableMultilinePaste(oldId, true);
    expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(true);
    expect(useAppStore.getState().disableMultilinePasteRequest).toBeNull();
    const disabled = { ...defaults, confirm_multiline_paste: false };
    await vi.waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(disabled));
    writing.resolve(disabled);
    await disabling;
    await actions.resolveDisableMultilinePaste(id, true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(false);
  });
});
