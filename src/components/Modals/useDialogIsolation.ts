import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";

type DialogLayer = "editor-guard" | "vault" | "host-key" | "transfer-conflict" | "terminal-paste" | "paste-preference";

export interface ActiveDialog {
  layer: DialogLayer;
  requestId: string;
  busy?: boolean;
}

const controlSelector =
  'button, input, select, textarea, a[href], [contenteditable="true"], [tabindex]';

function isAvailable(element: HTMLElement) {
  return (
    element.isConnected &&
    !element.matches(":disabled") &&
    !element.closest('[inert], [hidden], [aria-hidden="true"]') &&
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === "visible"
  );
}

function isTabStop(element: HTMLElement) {
  return (
    (element.tabIndex >= 0 ||
      (element.isContentEditable && !element.hasAttribute("tabindex"))) &&
    isAvailable(element)
  );
}

function tabStops(dialog: HTMLElement) {
  return [...dialog.querySelectorAll<HTMLElement>(controlSelector)].filter(isTabStop);
}

function initialControl(dialog: HTMLElement) {
  const element = dialog.querySelector<HTMLElement>("[data-dialog-initial-focus]");
  return element && isAvailable(element) ? element : null;
}

function restoreWorkspaceFocus(workspace: HTMLElement, trigger: HTMLElement | null) {
  const overlays = workspace.querySelector("[data-workspace-overlays]");
  // The workspace paints its ordinary overlays in DOM order, above the editor.
  const overlay = [...(overlays?.children ?? [])].reverse().find(
    (element): element is HTMLElement => element instanceof HTMLElement && isAvailable(element)
  );
  const visibleSurface = overlay ?? workspace;
  if (trigger && visibleSurface.contains(trigger) && isAvailable(trigger)) {
    trigger.focus({ preventScroll: true });
    if (document.activeElement === trigger) return;
  }

  const fallback = overlay
    ? [...overlay.querySelectorAll<HTMLElement>(
      'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]'
    )].find(isTabStop) ?? tabStops(overlay)[0]
    : workspace.querySelector<HTMLElement>("[data-workspace-focus]");
  fallback?.focus({ preventScroll: true });
}

function consume(event: Event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

export function isComposingKey(event: KeyboardEvent) {
  // WebView2 can report 229 for the key that commits the current composition.
  return event.isComposing || event.keyCode === 229;
}

export function trackDialogActionKey(
  event: Pick<KeyboardEvent, "key" | "repeat">,
  dialog: Pick<HTMLElement, "hasAttribute"> | null,
  handledPresses: Set<string>,
) {
  const { key } = event;
  const space = key === " " && (handledPresses.has(key) || dialog?.hasAttribute("data-dialog-protect-space"));
  if (key !== "Enter" && key !== "Escape" && !space) return false;
  if (event.repeat && (dialog || handledPresses.has(key))) return true;
  if (dialog) handledPresses.add(key);
  else handledPresses.delete(key);
  return false;
}

export function useDialogIsolation(rootRef: RefObject<HTMLDivElement | null>, selected: ActiveDialog | null) {
  const activeDialog = useRef<HTMLElement | null>(null);
  const triggerToRestore = useRef<HTMLElement | null>(null);
  const lastFocus = useRef<{ dialog: HTMLElement; requestId: string | undefined; busy: boolean } | null>(null);

  const ensureFocus = useCallback(() => {
    const dialog = activeDialog.current;
    if (!dialog?.isConnected) return;

    const state = {
      dialog,
      requestId: dialog.dataset.dialogRequest,
      busy: dialog.getAttribute("aria-busy") === "true",
    };
    const previous = lastFocus.current;
    lastFocus.current = state;
    const reset = previous?.dialog !== dialog || previous.requestId !== state.requestId ||
      (previous.busy && !state.busy);
    const focused = document.activeElement;
    const stops = tabStops(dialog);
    if (state.busy || !stops.length) {
      if (focused !== dialog) dialog.focus();
    } else if (reset || !(focused instanceof HTMLElement && stops.includes(focused))) {
      (initialControl(dialog) ?? stops[0]).focus();
    }
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const handledPresses = new Set<string>();
    let disposed = false;

    const onKeyDown = (event: KeyboardEvent) => {
      // Window close is handled by Tauri's onCloseRequested.
      if (event.altKey && event.key === "F4") return;
      const dialog = activeDialog.current;
      const { key } = event;
      if (trackDialogActionKey(event, dialog, handledPresses)) {
        consume(event);
        return;
      }
      if (!dialog) return;
      const inside = event.target instanceof Node && dialog.contains(event.target);
      const busy = dialog.getAttribute("aria-busy") === "true";
      if (inside && isComposingKey(event)) return;

      if (key === "Escape") {
        consume(event);
        const cancel = initialControl(dialog);
        if (!busy && cancel instanceof HTMLButtonElement && cancel.hasAttribute("data-dialog-escape")) {
          cancel.click();
        }
        return;
      }

      if (key === "Tab") {
        consume(event);
        const stops = busy ? [] : tabStops(dialog);
        if (!stops.length) {
          dialog.focus();
          return;
        }
        const index = stops.findIndex((element) => element === document.activeElement);
        const next = event.shiftKey
          ? (index <= 0 ? stops.length - 1 : index - 1)
          : (index + 1) % stops.length;
        stops[next].focus();
        return;
      }

      const lowerKey = key.toLowerCase();
      const globalShortcut = event.ctrlKey && event.shiftKey && !event.altKey &&
        ["p", "b", "j", "m", "f"].includes(lowerKey);
      const saveShortcut = (event.ctrlKey || event.metaKey) && !event.altKey && lowerKey === "s";
      if (!inside || globalShortcut || saveShortcut || (busy && key === "Enter")) consume(event);
    };

    const blockBackground = (event: Event) => {
      const dialog = activeDialog.current;
      if (dialog && !(event.target instanceof Node && dialog.contains(event.target))) consume(event);
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.altKey && event.key === "F4") return;
      const handled = handledPresses.delete(event.key);
      if (handled && !activeDialog.current) consume(event);
      else blockBackground(event);
    };

    const onFocusIn = (event: FocusEvent) => {
      const dialog = activeDialog.current;
      if (!dialog || (event.target instanceof Node && dialog.contains(event.target))) return;
      event.stopImmediatePropagation();
      ensureFocus();
    };

    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget || !(event.target instanceof Node) ||
        !activeDialog.current?.contains(event.target)) return;
      queueMicrotask(() => {
        if (!disposed && document.hasFocus()) ensureFocus();
      });
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("keypress", blockBackground, true);
    window.addEventListener("paste", blockBackground, true);
    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("focusout", onFocusOut, true);
    window.addEventListener("focus", ensureFocus);
    return () => {
      disposed = true;
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("keypress", blockBackground, true);
      window.removeEventListener("paste", blockBackground, true);
      window.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("focusout", onFocusOut, true);
      window.removeEventListener("focus", ensureFocus);
      for (const layer of root.children) layer.removeAttribute("inert");
      activeDialog.current?.removeAttribute("aria-modal");
      activeDialog.current = null;
      lastFocus.current = null;
    };
  }, [rootRef, ensureFocus]);

  const layerName = selected?.layer;
  const requestId = selected?.requestId;
  const busy = selected?.busy;

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const layers = [...root.children];
    const workspace = root.querySelector<HTMLElement>('[data-dialog-layer="workspace"]');
    const layer = layers.find((element) => element.getAttribute("data-dialog-layer") === layerName);
    const dialog = layer?.querySelector<HTMLElement>("[data-dialog-request]") ?? null;
    const previous = activeDialog.current;
    if (!previous && dialog && document.activeElement instanceof HTMLElement &&
      workspace?.contains(document.activeElement)) {
      triggerToRestore.current = document.activeElement;
    }

    if (previous !== dialog) previous?.removeAttribute("aria-modal");
    activeDialog.current = dialog;
    // Enable and focus the incoming layer before making the old focus target inert.
    layer?.removeAttribute("inert");
    dialog?.setAttribute("aria-modal", "true");
    ensureFocus();
    for (const sibling of layers) sibling.toggleAttribute("inert", Boolean(dialog && sibling !== layer));

    if (!dialog) {
      if (previous && workspace) restoreWorkspaceFocus(workspace, triggerToRestore.current);
      triggerToRestore.current = null;
      lastFocus.current = null;
      return;
    }

    const observer = new MutationObserver(ensureFocus);
    observer.observe(dialog, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-busy", "aria-hidden", "class", "disabled", "hidden", "style", "tabindex"],
    });
    return () => observer.disconnect();
  }, [rootRef, layerName, requestId, busy, ensureFocus]);
}
