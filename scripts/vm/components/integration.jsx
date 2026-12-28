import React, { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { App } from '../../../src/App';
import {
  calls, dispatchNativeClose, dispatchNativeDrop, installClipboardDouble,
  listenerCounts, reset, update, useAppStore,
} from './doubles';

const fixture = document.querySelector('#fixture');
const results = document.querySelector('#results');
const rerun = document.querySelector('#rerun');
const heading = document.querySelector('#heading');
const root = createRoot(fixture);
const view = '.cm-content';
const xterm = '.xterm-helper-textarea';
const terminalSearch = 'input[placeholder="搜索终端输出..."]';
const palette = 'input[placeholder^="快速连接主机"]';
const sftpPath = 'input[placeholder="/path/to/dir"]';
const dialogRole = '[role="alertdialog"], [role="dialog"]';
const backdrop = '[inert]';
const tabA = { id: 'A', title: '同名会话', subtitle: 'deploy@alpha.invalid:2222', protocol: 'ssh', status: 'connected', cols: 80, rows: 24 };
const tabB = { ...tabA, id: 'B', subtitle: 'backup@beta.invalid:2200' };
const fileA = {
  key: 'file-A', path: '/fixture/a.txt', fileName: 'a.txt', hostLabel: tabA.title,
  originalContent: 'synthetic original', content: 'synthetic draft', connectionState: 'connected',
};
const request = (id = 'guard-A', extra = {}) => ({
  id, action: 'exit-application', affectedKeys: [fileA.key], ...extra,
});
const conflict = id => ({
  conflict_id: 'conflict-' + id, transfer_id: 'transfer-' + id, tab_id: id,
  direction: 'upload', file_name: 'same.txt', remote_path: '/same.txt',
  existing_size: 10, new_size: 20, existing_mtime: 0, allow_overwrite: true,
  can_apply_remaining: true,
});
const conflictA = conflict('A');
const conflictB = conflict('B');
const runningTask = {
  id: conflictA.transfer_id, tabId: tabA.id, hostLabel: tabA.title,
  hostEndpoint: tabA.subtitle, status: 'running',
};
const hostKey = {
  prompt: { host: 'fixture.invalid', port: 22, algorithm: 'synthetic', fingerprint: 'fixture-only' },
};
const mods = { Shift: 8, Ctrl: 2 };
const combo = mods.Shift | mods.Ctrl;
const keyCodes = { Tab: 9, Enter: 13, Escape: 27, ' ': 32, ArrowDown: 40 };
const pendingInput = new Map();
let requestNumber = 0;

globalThis.componentBrowserInputCompleted = (id, error) => {
  const { resolve, reject } = pendingInput.get(id);
  pendingInput.delete(id);
  if (error) reject(new Error(error));
  else resolve();
};

function browserInput(method, args) {
  const id = ++requestNumber;
  return new Promise((resolve, reject) => {
    pendingInput.set(id, { resolve, reject });
    globalThis.componentBrowserInput(JSON.stringify({ id, method, args }));
  });
}

function keyEvent(type, key, modifiers, autoRepeat = false) {
  const letter = /^[A-Za-z]$/.test(key) ? key.toUpperCase() : null;
  const code = key === ' ' ? 'Space' : letter ? 'Key' + letter : key;
  const text = type !== 'keyDown' || (modifiers & mods.Ctrl)
    ? undefined
    : key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  return browserInput('Input.dispatchKeyEvent', {
    type, key, code, modifiers, autoRepeat, text,
    windowsVirtualKeyCode: keyCodes[key] ?? letter.charCodeAt(0),
  });
}

async function press(key, modifiers = 0) {
  await keyEvent('keyDown', key, modifiers);
  await keyEvent('keyUp', key, modifiers);
}

const insertText = text => browserInput('Input.insertText', { text });
const change = patch => flushSync(() => update(patch));
const state = useAppStore.getState;
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

function required(selector, scope = fixture) {
  const element = scope.querySelector(selector);
  if (!element) throw new Error('未找到 ' + selector);
  return element;
}

function activeDialog() {
  const dialogs = [...fixture.querySelectorAll(dialogRole)].filter(node => !node.closest(backdrop));
  if (dialogs.length !== 1) throw new Error('可交互的对话框数量为 ' + dialogs.length);
  return dialogs[0];
}

function button(label, scope = activeDialog()) {
  const control = [...scope.querySelectorAll('button')].find(node => node.textContent.trim() === label);
  if (!control) throw new Error('未找到按钮 ' + label);
  return control;
}

function click(control) {
  flushSync(() => control.click());
}

function dialogTitle(dialog) {
  const title = document.getElementById(dialog.getAttribute('aria-labelledby'));
  return title && dialog.contains(title) ? title.textContent.trim() : '';
}

function topAt(control) {
  const rect = control.getBoundingClientRect();
  return control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
}

async function tabCycles() {
  const dialog = activeDialog();
  const controls = [...dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), [tabindex="0"]')];
  if (controls.length < 3) throw new Error('可用控件不足，无法检查 Tab 循环');
  for (const modifier of [0, mods.Shift]) {
    const start = document.activeElement;
    const touched = new Set();
    for (let i = 0; i < 2 * controls.length; i++) {
      await press('Tab', modifier);
      const focused = document.activeElement;
      if (!controls.includes(focused)) return false;
      touched.add(focused);
    }
    if (touched.size !== controls.length || document.activeElement !== start) return false;
  }
  return true;
}

async function mount(overrides = {}) {
  flushSync(() => root.render(null));
  reset({
    tabs: [tabA, tabB],
    activeTabId: tabA.id,
    editorFiles: [fileA],
    activeEditorKey: fileA.key,
    ...overrides,
  });
  flushSync(() => root.render(<StrictMode><App /></StrictMode>));
  await frame();
}

async function check(label, predicate) {
  let ok = false;
  let detail = '';
  try {
    ok = Boolean(await predicate());
  } catch (error) {
    detail = '（' + error.message + '）';
  }
  const item = document.createElement('li');
  item.className = ok ? 'pass' : 'fail';
  item.textContent = (ok ? '通过：' : '失败：') + label + detail;
  results.append(item);
}

async function guardScenario() {
  await mount({ editorOpen: true });
  const editor = required(view);
  editor.focus();
  change({ editorGuardRequest: request() });
  const guard = activeDialog();
  await check('B01-T01 编辑保护同步聚焦取消，标题可读且遮住仍挂载的编辑器', () =>
    document.activeElement === button('取消') && dialogTitle(guard).includes('退出前请处理') &&
    guard.getAttribute('aria-modal') === 'true' && topAt(button('取消')) &&
    required(view) === editor && editor.closest(backdrop) && !guard.closest(backdrop));
  await check('B01-T01 编辑保护立即回车只取消当前授权并恢复编辑焦点', async () => {
    await press('Enter');
    return calls.editorGuard.length === 1 && calls.editorGuard[0].id === 'guard-A' &&
      calls.editorGuard[0].decision === 'cancel' && document.activeElement === editor;
  });
  change({ editorGuardRequest: request() });
  await check('B01-T01 编辑保护正反 Tab 各循环两轮并仅遍历有效控件', tabCycles);
  const busyDialog = activeDialog();
  change({
    resolveEditorGuard: (decision, id) => {
      calls.editorGuard.push({ decision, id });
      update({ editorGuardRequest: decision === 'save' ? request(id, { busy: true }) : null });
    },
  });
  const save = button('全部保存并退出');
  click(save);
  await check('B01-T02 编辑保护保存中聚焦对话框，后台无法程序化聚焦', () => {
    const wasFocused = document.activeElement === busyDialog;
    editor.focus();
    required('[title="切换侧边栏"]').focus();
    return wasFocused && document.activeElement === busyDialog && topAt(busyDialog) &&
      [...busyDialog.querySelectorAll('button')].every(control => control.disabled);
  });
  await check('B01-T02 编辑保护忙时吞掉 Enter、Escape、Tab 与反向 Tab', async () => {
    for (const key of ['Enter', 'Escape', 'Tab']) await press(key);
    await press('Tab', mods.Shift);
    return document.activeElement === busyDialog && state().editorGuardRequest.busy &&
      calls.editorGuard.length === 2 && calls.editorGuard[1].decision === 'save';
  });
  change({ editorGuardRequest: request('guard-A', { errorMessage: 'fixture save failed' }) });
  await check('B01-T02 保存失败后重新聚焦安全取消，文本留在已挂载编辑器', () =>
    document.activeElement === button('取消') && activeDialog().textContent.includes('fixture save failed') &&
    !button('全部保存并退出').disabled && required(view) === editor && editor.textContent === fileA.content);

  const discard = button('放弃修改并退出');
  discard.focus();
  change({ editorGuardRequest: request('guard-A', { errorMessage: 'fixture refresh' }) });
  await check('B01-T05 同授权刷新保留焦点，替换授权立即重新聚焦取消', () => {
    if (document.activeElement !== discard) return false;
    change({ editorGuardRequest: request('guard-B') });
    return document.activeElement === button('取消');
  });
  await check('B01-T05 新授权 Escape 只回调新 ID，关闭后编辑器可继续输入', async () => {
    await press('Escape');
    if (document.activeElement !== editor) return false;
    await insertText(' resumed');
    return calls.editorGuard.length === 3 && calls.editorGuard.at(-1).id === 'guard-B' &&
      state().editorFiles[0].content.includes(' resumed');
  });
  await check('B01-T01 编辑保护可用键盘滚动受影响文件列表且焦点仍留在窗口内', async () => {
    const files = [state().editorFiles[0], ...Array.from({ length: 20 }, (_, index) => ({
      ...fileA, key: 'scroll-' + index, path: '/fixture/scroll-' + index + '.txt',
    }))];
    change({
      editorFiles: files,
      editorGuardRequest: request('guard-scroll', { affectedKeys: files.map(file => file.key) }),
    });
    const list = required('[role="region"][aria-label="受影响的文件"]', activeDialog());
    list.focus();
    await press('ArrowDown');
    await settle();
    return document.activeElement === list && list.scrollHeight > list.clientHeight && list.scrollTop > 0;
  });
}

async function shortcutScenario() {
  await mount({ editorOpen: true, sftpOpen: true });
  const editor = required(view);
  const terminal = required(xterm);
  const path = required(sftpPath);
  const before = {
    palette: state().commandPaletteOpen, sidebar: state().sidebarOpen,
    sftp: state().sftpOpen, monitor: state().monitorOpen, tab: state().activeTabId,
  };
  for (const [label, patch] of [
    ['编辑保护', { editorGuardRequest: request() }],
    ['传输冲突', { pendingConflicts: [conflictA] }],
  ]) {
    change(patch);
    await check('B01-T03 ' + label + '阻止 App P/B/J/M、编辑器保存、终端搜索和粘贴', async () => {
      for (const node of [editor, terminal, path]) node.focus();
      for (const key of ['P', 'B', 'J', 'M', 'F', 'V']) await press(key, combo);
      await press('s', mods.Ctrl);
      return activeDialog().contains(document.activeElement) && !fixture.querySelector(terminalSearch) &&
        !fixture.querySelector(palette) && state().commandPaletteOpen === before.palette &&
        state().sidebarOpen === before.sidebar && state().sftpOpen === before.sftp &&
        state().monitorOpen === before.monitor && state().activeTabId === before.tab &&
        calls.editorSave.length === 0 && calls.clipboard.length === 0 && calls.terminalWrite.length === 0 &&
        required(view) === editor && editor.textContent === fileA.content && required(sftpPath) === path;
    });
    await press('Escape');
  }
  await check('B01-T03 关闭最后一层后，同一 CodeMirror 的 Ctrl+S 恢复', async () => {
    editor.focus();
    await press('s', mods.Ctrl);
    return required(view) === editor && calls.editorSave.length === 1 && calls.editorSave[0] === fileA.key;
  });
  change({ editorOpen: false });
  await check('B01-T03 关闭后真实 xterm 处理 Ctrl+Shift+F 与 Ctrl+Shift+V', async () => {
    terminal.focus();
    await press('F', combo);
    await settle();
    if (document.activeElement !== required(terminalSearch)) return false;
    await press('Escape');
    await press('V', combo);
    await frame();
    return !fixture.querySelector(terminalSearch) && calls.clipboard.length === 1 &&
      calls.terminalWrite.some(([id, content]) => id === tabA.id && content === 'synthetic paste');
  });
  await check('B01-T03 关闭后 App 的 Ctrl+Shift+P/B/J/M 全部恢复', async () => {
    await press('P', combo);
    await settle();
    const panel = required(palette);
    if (!state().commandPaletteOpen || document.activeElement !== panel) return false;
    await press('Escape');
    await press('B', combo);
    await press('J', combo);
    await press('M', combo);
    return !state().commandPaletteOpen && state().sidebarOpen !== before.sidebar &&
      state().sftpOpen !== before.sftp && state().monitorOpen !== before.monitor;
  });
}

async function queueScenario() {
  await mount({ activeTabId: tabB.id, transfers: [runningTask] });
  const trigger = required('[title="切换侧边栏"]');
  trigger.focus();
  change({ pendingConflicts: [conflictA, conflictB] });
  await check('B01-T01 传输冲突同步聚焦取消，标题可读且队首归属于 A', () =>
    document.activeElement === button('取消传输') && dialogTitle(activeDialog()) === '远端文件已存在' &&
    activeDialog().getAttribute('aria-modal') === 'true' && topAt(button('取消传输')) &&
    activeDialog().textContent.includes(tabA.subtitle) && !activeDialog().textContent.includes(tabB.subtitle));
  await check('B01-T10 按住 Enter 跨队首切换仅取消 A，松开后 B 可再次取消', async () => {
    await keyEvent('keyDown', 'Enter', 0);
    for (let i = 0; i < 3; i++) await keyEvent('keyDown', 'Enter', 0, true);
    const preserved = calls.transferConflict.length === 1 && calls.transferConflict[0].conflict === conflictA &&
      calls.transferConflict[0].resolution.action === 'cancel' && state().pendingConflicts[0] === conflictB &&
      document.activeElement === button('取消传输');
    await keyEvent('keyUp', 'Enter', 0);
    await press('Enter');
    return preserved && calls.transferConflict.length === 2 && calls.transferConflict[1].conflict === conflictB &&
      calls.transferConflict[1].resolution.action === 'cancel' && document.activeElement === trigger;
  });

  change({ pendingConflicts: [conflictA, conflictB] });
  await check('B01-T01 传输冲突正反 Tab 各循环两轮并仅遍历有效控件', tabCycles);
  await check('B01-T01 焦点明确在确认覆盖时，Enter 仍不能覆盖', async () => {
    button('确认覆盖').focus();
    await press('Enter');
    return calls.transferConflict.length === 2 && state().pendingConflicts[0] === conflictA;
  });
  await check('B01-T01 传输冲突内仍可用空格操作复选框', async () => {
    const checkbox = required('input[type="checkbox"]', activeDialog());
    checkbox.focus();
    await press(' ');
    return checkbox.checked && document.activeElement === checkbox;
  });
  click(button('另存为'));
  const name = required('input:not([type="checkbox"])', activeDialog());
  await check('B01-T04 另存为自动聚焦，真实键入和同队首刷新保留值与选区', async () => {
    if (document.activeElement !== name || name.value !== 'same.txt') return false;
    name.select();
    await insertText('renamed.txt');
    name.setSelectionRange(2, 5);
    change({ pendingConflicts: [{ ...conflictA, reason: 'fixture refresh' }, conflictB] });
    return document.activeElement === name && name.value === 'renamed.txt' &&
      name.selectionStart === 2 && name.selectionEnd === 5;
  });
  const underlying = activeDialog();
  change({ editorGuardRequest: request() });
  await check('B01-T04 编辑保护从冲突上叠加，队首保持挂载且仅上层可聚焦、命中', () => {
    name.focus();
    return !activeDialog().contains(underlying) && underlying.closest(backdrop) &&
      underlying.contains(name) && document.activeElement === button('取消') && topAt(button('取消'));
  });
  await check('B01-T04 按住 Escape 跨叠层只取消保护，恢复 A 的输入与安全焦点', async () => {
    await keyEvent('keyDown', 'Escape', 0);
    for (let i = 0; i < 3; i++) await keyEvent('keyDown', 'Escape', 0, true);
    await keyEvent('keyUp', 'Escape', 0);
    return calls.editorGuard.length === 1 && calls.editorGuard[0].decision === 'cancel' &&
      calls.transferConflict.length === 2 && activeDialog() === underlying &&
      document.activeElement === button('取消传输') && name.value === 'renamed.txt';
  });
  await check('B01-T10 中文组合与 229 回车不提交，合成结束后输入仍可修改', async () => {
    let started = false;
    name.addEventListener('compositionstart', () => { started = true; }, { once: true });
    name.focus();
    name.select();
    await browserInput('Input.imeSetComposition', { text: '另存', selectionStart: 2, selectionEnd: 2 });
    name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
    name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, keyCode: 229 }));
    await insertText('另存.txt');
    return started && name.value === '另存.txt' && calls.transferConflict.length === 2;
  });
  await check('B01-T10 按住 Escape 跨队首也不会取消 B，B 用自己的默认值和端点', async () => {
    await keyEvent('keyDown', 'Escape', 0);
    for (let i = 0; i < 3; i++) await keyEvent('keyDown', 'Escape', 0, true);
    await keyEvent('keyUp', 'Escape', 0);
    if (calls.transferConflict.length !== 3 || calls.transferConflict[2].conflict.conflict_id !== conflictA.conflict_id ||
        document.activeElement !== button('取消传输') || !activeDialog().textContent.includes(tabB.subtitle) ||
        activeDialog().textContent.includes(tabA.subtitle) || name.isConnected) return false;
    click(button('另存为'));
    return required('input:not([type="checkbox"])', activeDialog()).value === conflictB.file_name;
  });
  await check('B01-T02 冲突提交忙时禁用控件、聚焦对话框并吞掉重复提交和 Escape', async () => {
    const dialog = activeDialog();
    const input = required('input:not([type="checkbox"])', dialog);
    input.select();
    await insertText('committed.txt');
    change({
      resolveTransferConflict: (current, resolution) => {
        calls.transferConflict.push({ conflict: current, resolution });
        update({ submittingConflictIds: { [current.conflict_id]: true } });
      },
    });
    click(button('确定另存'));
    trigger.focus();
    await press('Tab');
    await press('Escape');
    await press('Enter');
    return document.activeElement === dialog && [...dialog.querySelectorAll('button, input')].every(control => control.disabled) &&
      calls.transferConflict.length === 4 && calls.transferConflict[3].conflict === conflictB &&
      calls.transferConflict[3].resolution.new_name === 'committed.txt';
  });
  await check('B01-T02 冲突提交失败回退保留 B 的输入并恢复安全取消焦点', () => {
    change({ submittingConflictIds: {} });
    return document.activeElement === button('取消传输') &&
      required('input:not([type="checkbox"])', activeDialog()).value === 'committed.txt' &&
      !button('确定另存').disabled;
  });
}

async function promptScenario() {
  await mount();
  await press('P', combo);
  await settle();
  const query = required(palette);
  await insertText('synthetic palette query');
  change({ pendingConflicts: [conflictA], pendingHostKey: hostKey });
  await check('B01-T09 命令面板保留状态，主机指纹提示置于冲突之上', () =>
    query.value === 'synthetic palette query' && query.closest(backdrop) &&
    dialogTitle(activeDialog()).includes('主机指纹确认') && topAt(button('拒绝连接')) &&
    activeDialog().contains(document.activeElement));
  change({ vaultStatus: { locked: true } });
  const password = required('input[type="password"]', activeDialog());
  password.focus();
  await insertText('synthetic unlock input');
  await check('B01-T09 凭证库提示置于指纹之上，窗口刷新不清空表单', () =>
    dialogTitle(activeDialog()).includes('解锁 NextShell') && topAt(button('解锁')) &&
    document.activeElement === password && password.value === 'synthetic unlock input');
  change({ editorGuardRequest: request() });
  await check('B01-T09 退出保护先处理，Escape 后恢复凭证库及原输入', async () => {
    await settle();
    const trapped = document.activeElement === button('取消') && password.closest(backdrop);
    await press('Escape');
    return trapped && activeDialog().contains(password) && password.value === 'synthetic unlock input' &&
      !password.closest(backdrop) && topAt(button('解锁')) && calls.unlock.length === 0;
  });
  await check('B01-T09 解锁、指纹、冲突依次恢复，最后继续原命令面板', async () => {
    click(button('解锁'));
    await frame();
    if (calls.unlock[0] !== 'synthetic unlock input' || !topAt(button('拒绝连接'))) return false;
    click(button('拒绝连接'));
    if (document.activeElement !== button('取消传输')) return false;
    await keyEvent('keyDown', 'Escape', 0);
    await keyEvent('keyDown', 'Escape', 0, true);
    await keyEvent('keyUp', 'Escape', 0);
    return calls.hostKey.length === 1 && calls.transferConflict.length === 1 &&
      required(palette) === query && document.activeElement === query &&
      query.value === 'synthetic palette query' && !query.closest(backdrop);
  });
}

async function lifecycleScenario() {
  await mount({ sftpOpen: true });
  const trigger = required(sftpPath);
  trigger.focus();
  change({ pendingConflicts: [conflictA] });
  const skip = button('跳过');
  skip.focus();
  await check('B01-T05 窗口失焦后返回保持合法焦点，失去焦点时回到安全取消', () => {
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    if (document.activeElement !== skip) return false;
    skip.blur();
    window.dispatchEvent(new Event('focus'));
    return document.activeElement === button('取消传输');
  });
  await check('B01-T05 触发点随 SFTP 面板移除后，关闭复位到可见工作区', async () => {
    change({ sftpOpen: false });
    await press('Escape');
    const focus = document.activeElement;
    return !trigger.isConnected && fixture.contains(focus) && !focus.closest(backdrop) &&
      focus === required('[data-workspace-focus]') && focus.getClientRects().length > 0;
  });
  await check('B01-T05 StrictMode 重挂载与卸载清理原生订阅和键盘隔离', async () => {
    const live = listenerCounts();
    change({ editorGuardRequest: request() });
    flushSync(() => root.render(null));
    await frame();
    const removed = listenerCounts();
    await press('P', combo);
    const leakedShortcut = state().commandPaletteOpen;
    await mount({ sftpOpen: true });
    await settle();
    const restored = listenerCounts();
    await press('P', combo);
    return live.close === 1 && removed.close === 0 && removed.drop === 0 && !leakedShortcut &&
      restored.close === 1 && restored.drop === 1 && state().commandPaletteOpen &&
      !fixture.querySelector(backdrop);
  });
  await check('B01-T06 原生窗口关闭两次均走现有守卫，显式批准只销毁一次', async () => {
    let approve;
    await mount({
      requestAppExit: callback => {
        calls.close.push('request');
        approve = callback;
        update({ editorGuardRequest: request() });
        return true;
      },
    });
    const first = flushSync(() => dispatchNativeClose());
    const second = flushSync(() => dispatchNativeClose());
    if (!first || !second || document.activeElement !== button('取消') || calls.close.includes('destroy')) return false;
    approve();
    approve();
    await frame();
    return calls.close.join(',') === 'request,request,destroy';
  });
}

async function dragScenario() {
  await mount({ sftpOpen: true, transfers: [runningTask] });
  await settle();
  const panel = required(sftpPath).closest('section');
  const rect = panel.getBoundingClientRect();
  const payload = {
    position: { x: (rect.left + 20) * devicePixelRatio, y: (rect.top + 20) * devicePixelRatio },
    paths: ['C:\\fixture\\synthetic.txt'],
  };
  const nativeDrop = type => flushSync(() => dispatchNativeDrop({ ...payload, type }));
  const highlighted = () => panel.classList.contains('ring-inset');
  await check('B01-T08 真实 SFTP 面板在无保护层时接收原生拖放回调', () => {
    nativeDrop('over');
    if (!highlighted()) return false;
    nativeDrop('drop');
    return !highlighted() && calls.upload.length === 1 &&
      JSON.stringify(calls.upload[0]) === JSON.stringify([tabA.id, payload.paths, '/fixture']);
  });
  await check('B01-T08 编辑保护和冲突期间清除拖放高亮并阻止新的上传', async () => {
    for (const patch of [{ editorGuardRequest: request() }, { pendingConflicts: [conflictA] }]) {
      nativeDrop('over');
      if (!highlighted()) return false;
      change(patch);
      if (highlighted()) return false;
      nativeDrop('enter');
      nativeDrop('drop');
      if (highlighted() || calls.upload.length !== 1 || required(sftpPath).closest('section') !== panel) return false;
      await press('Escape');
    }
    return true;
  });
  await check('B01-T08 已有任务状态仍可刷新，最后一层关闭后原生拖放恢复', () => {
    change({ pendingConflicts: [conflictA] });
    const progressed = { ...runningTask, status: 'completed' };
    change({ transfers: [progressed] });
    if (state().transfers[0] !== progressed || calls.upload.length !== 1) return false;
    change({ pendingConflicts: [] });
    nativeDrop('drop');
    return calls.upload.length === 2 && listenerCounts().drop === 1;
  });
}

async function run() {
  rerun.disabled = true;
  results.replaceChildren();
  installClipboardDouble();
  for (const scenario of [guardScenario, shortcutScenario, queueScenario, promptScenario, lifecycleScenario, dragScenario]) {
    try {
      await scenario();
    } catch (error) {
      await check(scenario.name + ' 无法完成：' + error.message, () => false);
    }
  }
  flushSync(() => root.render(null));
  const total = results.children.length;
  const passed = results.querySelectorAll('.pass').length;
  heading.textContent = document.title = 'NextShell B01 前端集成检查 · ' + passed + '/' + total + ' 通过';
  rerun.disabled = false;
}

rerun.addEventListener('click', run);
if (typeof globalThis.componentBrowserInput === 'function') {
  void run();
} else {
  rerun.disabled = true;
  heading.textContent = '请通过 node scripts/vm/components/run-headless.mjs 运行集成检查';
}
