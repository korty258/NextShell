// Extracts the latest remote directory path from ANSI OSC 7 escape sequences:
// ESC ] 7 ; file://hostname/path/to/dir BEL   or   ESC ] 7 ; file://hostname/path/to/dir ESC \
const OSC7_REGEX = /\x1b\]7;file:\/\/[^/\x07\x1b]*(\/[^\x07\x1b]*?)(?:\x07|\x1b\\)/g;
const MAX_PENDING_CHARS = 512;

const decoder = new TextDecoder("utf-8", { fatal: false });
const pendingBuffers = new Map<string, string>();

export function clearOsc7Buffer(tabId: string): void {
  pendingBuffers.delete(tabId);
}

function parseOsc7InText(text: string): { lastPath: string | null; remainder: string } {
  let lastPath: string | null = null;
  let lastConsumedEnd = 0;
  OSC7_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = OSC7_REGEX.exec(text)) !== null) {
    lastConsumedEnd = match.index + match[0].length;
    try {
      lastPath = decodeURIComponent(match[1]);
    } catch {
      lastPath = match[1];
    }
  }

  // Keep an incomplete trailing OSC 7 prefix so sequences split across chunks still parse
  const tail = text.slice(lastConsumedEnd);
  let remainder = "";
  const oscStart = tail.lastIndexOf("\x1b]7;");
  if (oscStart !== -1) {
    const candidate = tail.slice(oscStart);
    if (candidate.length <= MAX_PENDING_CHARS) {
      remainder = candidate;
    }
  } else if (tail.endsWith("\x1b]7")) {
    remainder = "\x1b]7";
  } else if (tail.endsWith("\x1b]")) {
    remainder = "\x1b]";
  } else if (tail.endsWith("\x1b")) {
    remainder = "\x1b";
  }

  return { lastPath, remainder };
}

export function extractOsc7PathForTab(tabId: string, bytes: Uint8Array): string | null {
  const prev = pendingBuffers.get(tabId) ?? "";

  // Fast skip when there is no pending partial escape and no ESC byte in this chunk
  if (!prev) {
    let hasEsc = false;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0x1b) {
        hasEsc = true;
        break;
      }
    }
    if (!hasEsc) return null;
  }

  const combined = prev + decoder.decode(bytes);
  const { lastPath, remainder } = parseOsc7InText(combined);
  if (remainder) {
    pendingBuffers.set(tabId, remainder);
  } else if (prev) {
    pendingBuffers.delete(tabId);
  }
  return lastPath;
}

export function extractOsc7Path(bytes: Uint8Array): string | null {
  let hasEsc = false;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x1b) {
      hasEsc = true;
      break;
    }
  }
  if (!hasEsc) return null;
  return parseOsc7InText(decoder.decode(bytes)).lastPath;
}
