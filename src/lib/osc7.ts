// Extracts the latest remote directory path from ANSI OSC 7 escape sequences:
// ESC ] 7 ; file://hostname/path/to/dir BEL   or   ESC ] 7 ; file://hostname/path/to/dir ESC \
const OSC7_REGEX = /\x1b\]7;file:\/\/[^/\x07\x1b]*(\/[^\x07\x1b]*?)(?:\x07|\x1b\\)/g;

const decoder = new TextDecoder("utf-8", { fatal: false });

export function extractOsc7Path(bytes: Uint8Array): string | null {
  // Fast check: must contain ESC (0x1b) and ']' (0x5d)
  let hasEsc = false;
  for (let i = 0; i < bytes.length - 3; i++) {
    if (bytes[i] === 0x1b && bytes[i + 1] === 0x5d && bytes[i + 2] === 0x37) {
      hasEsc = true;
      break;
    }
  }
  if (!hasEsc) return null;

  const text = decoder.decode(bytes);
  let lastPath: string | null = null;
  OSC7_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = OSC7_REGEX.exec(text)) !== null) {
    try {
      lastPath = decodeURIComponent(match[1]);
    } catch {
      lastPath = match[1];
    }
  }
  return lastPath;
}
