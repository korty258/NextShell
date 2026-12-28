import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { App } from '../../../src/App';
import { reset, update } from './doubles';

const fixture = document.querySelector('#fixture');
const results = document.querySelector('#results');
const rerun = document.querySelector('#rerun');
const heading = document.querySelector('#heading');
const root = createRoot(fixture);
let passed;
let total;

function check(label, predicate) {
  total++;
  let error;
  let ok = false;
  try {
    ok = Boolean(predicate());
  } catch (exception) {
    error = exception.message;
  }
  if (ok) passed++;
  const item = document.createElement('li');
  item.className = ok ? 'pass' : 'fail';
  item.textContent = (ok ? '通过：' : '失败：') + label + (error ? '（' + error + '）' : '');
  results.append(item);
}

function mount(state) {
  flushSync(() => update(state));
}

function button(text) {
  const node = [...fixture.querySelectorAll('button')].find(node => node.textContent.trim() === text);
  if (!node) throw new Error('未找到按钮：' + text);
  return node;
}

function editor() {
  const calls = [];
  const request = { id: 'editor-test', action: 'exit-application', affectedKeys: ['file'] };
  const file = { key: 'file', hostLabel: '测试会话', path: '/example.txt', connectionState: 'connected' };
  const state = {
    editorGuardRequest: request,
    editorFiles: [file],
    resolveEditorGuard: (...args) => calls.push(args),
  };
  mount(state);
  check('退出遇到未保存文件时，默认聚焦取消', () => document.activeElement === button('取消'));
  check('取消只回调一次，并携带当前请求 ID', () => {
    button('取消').click();
    return JSON.stringify(calls) === JSON.stringify([['cancel', request.id]]);
  });
  check('有在线文件时可保存', () => !button('全部保存并退出').disabled);
  const offlineFile = { ...file, connectionState: 'detached' };
  mount({ ...state, editorFiles: [offlineFile] });
  check('退出提示内存草稿不会保留，并说明离线草稿无法直接保存到远端', () =>
    fixture.textContent.includes('退出应用后内存草稿不会保留') &&
    fixture.textContent.includes('无法直接保存回远端服务器，请先复制需要的内容或返回查看') &&
    fixture.textContent.includes('已分离内存草稿（无法直接保存）'));
  check('仅离线草稿时禁用保存，点击不会回调', () => {
    const save = button('全部保存并退出');
    save.click();
    return save.disabled && calls.length === 1;
  });
  check('退出对话框不提供保留为内存草稿的按钮', () =>
    [...fixture.querySelectorAll('button')].every(node => !node.textContent.includes('保留为内存草稿')));
  check('放弃修改并退出回调 discard 和当前请求 ID', () => {
    button('放弃修改并退出').click();
    return JSON.stringify(calls[1]) === JSON.stringify(['discard', request.id]);
  });

  const mixedFiles = [file, { ...offlineFile, key: 'draft', path: '/draft.txt' }];
  const expandedRequest = { ...request, affectedKeys: ['file', 'draft'] };
  const discard = button('放弃修改并退出');
  discard.focus();
  const mixedState = { ...state, editorFiles: mixedFiles, editorGuardRequest: expandedRequest };
  mount(mixedState);
  check('同一退出请求的清单新增离线草稿时，更新文件清单并保留现有焦点', () =>
    fixture.textContent.includes('退出前请处理 2 个未保存文件') &&
    fixture.textContent.includes('/draft.txt') && document.activeElement === discard);

  const nextRequest = { ...expandedRequest, id: 'editor-next', affectedKeys: ['file'] };
  const nextState = { ...mixedState, editorGuardRequest: nextRequest };
  mount(nextState);
  check('新退出请求更换文件清单时，移除旧草稿并重新聚焦取消', () =>
    fixture.textContent.includes('退出前请处理 1 个未保存文件') &&
    !fixture.textContent.includes('/draft.txt') && document.activeElement === button('取消'));
  check('开始保存只回调一次，并携带新请求 ID', () => {
    button('全部保存并退出').click();
    return calls.length === 3 && JSON.stringify(calls[2]) === JSON.stringify(['save', nextRequest.id]);
  });
  mount({ ...nextState, editorGuardRequest: { ...nextRequest, busy: true } });
  check('保存中禁用保存、放弃与两个取消按钮，重复点击均不回调', () => {
    const buttons = [
      button('保存中...'), button('放弃修改并退出'), button('取消'),
      fixture.querySelector('button[title="取消 (Esc)"]'),
    ];
    for (const control of buttons) {
      control.click();
      control.click();
    }
    return buttons.every(control => control.disabled) && calls.length === 3;
  });
  check('保存中重复触发组件的 Escape 处理不会回调取消', () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.activeElement.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    }
    return calls.length === 3;
  });
  mount(nextState);
  check('恢复可操作后，组件的 Escape 处理重新回调当前请求的取消', () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.activeElement.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    return calls.length === 4 && JSON.stringify(calls[3]) === JSON.stringify(['cancel', nextRequest.id]);
  });
}

function transfer() {
  const calls = [];
  const conflict = id => ({
    conflict_id: 'conflict-' + id, transfer_id: 'transfer-' + id, tab_id: id,
    direction: 'upload', file_name: 'same.txt', remote_path: '/same.txt',
    existing_size: 10, new_size: 20, existing_mtime: 0, allow_overwrite: true,
  });
  const a = conflict('A');
  const b = conflict('B');
  const hostLabel = '同名会话';
  const endpointA = 'deploy@alpha.invalid:2222';
  const endpointB = 'backup@beta.invalid:2200';
  const state = {
    editorGuardRequest: null,
    pendingConflicts: [a, b], activeTabId: 'B', submittingConflictIds: {},
    transfers: [{ id: a.transfer_id, tabId: a.tab_id, hostLabel, hostEndpoint: endpointA }],
    tabs: [{ id: b.tab_id, title: hostLabel, subtitle: endpointB }],
    resolveTransferConflict: (...args) => calls.push(args),
  };
  const shows = (endpoint, otherEndpoint) => {
    const text = fixture.querySelector('[role="alertdialog"]').textContent;
    return text.includes(a.remote_path) && text.includes(hostLabel) &&
      text.includes(`(${endpoint})`) && !text.includes(otherEndpoint);
  };
  mount(state);
  check('显示名和路径相同、活动标签为 B 时，队首仍仅显示 A 的完整端点', () => shows(endpointA, endpointB));
  check('身份完整时允许覆盖，默认焦点仍在取消传输', () =>
    !button('确认覆盖').disabled && document.activeElement === button('取消传输'));
  mount({ ...state, activeTabId: 'A' });
  check('切换活动标签到 A 后，队首仍仅显示 A 的完整端点', () => shows(endpointA, endpointB));
  check('跳过只回调 A 的队首冲突，并且不应用到剩余冲突', () => {
    button('跳过').focus();
    button('跳过').click();
    return calls.length === 1 && calls[0][0] === a &&
      calls[0][1].action === 'skip' && calls[0][1].apply_to_remaining === false;
  });
  mount({ ...state, activeTabId: 'A', pendingConflicts: [b] });
  check('测试替身推进队列后，队首仅显示 B 的完整端点并重新聚焦取消', () =>
    shows(endpointB, endpointA) && document.activeElement === button('取消传输'));
  check('取消只新增 B 队首的取消回调，A 仍只有原先的跳过回调', () => {
    button('取消传输').click();
    return calls.length === 2 && calls[0][0] === a && calls[0][1].action === 'skip' &&
      calls[1][0] === b && calls[1][1].action === 'cancel' &&
      calls[1][1].apply_to_remaining === undefined;
  });
  mount({ ...state, pendingConflicts: [conflict('unknown')] });
  check('缺少所属身份时提示未知会话、禁用覆盖且点击不回调', () => {
    const overwrite = button('确认覆盖');
    const text = overwrite.closest('[role="alertdialog"]').textContent;
    overwrite.click();
    return overwrite.disabled && calls.length === 2 && text.includes('未知会话') &&
      !text.includes(endpointA) && !text.includes(endpointB) &&
      text.includes('无法核实此冲突所属的目标主机身份');
  });
}

function run() {
  rerun.disabled = true;
  results.replaceChildren();
  total = passed = 0;
  try {
    reset();
    flushSync(() => root.render(<App />));
    editor();
    transfer();
  } catch (error) {
    check('测试运行未完成：' + error.message, () => false);
  } finally {
    flushSync(() => root.render(null));
    heading.textContent = document.title = 'NextShell 组件检查 · ' + passed + '/' + total + ' 通过';
    rerun.disabled = false;
  }
}

rerun.addEventListener('click', run);
void run();
