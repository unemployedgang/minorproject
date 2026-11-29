export type KeyboardLockState = "inactive" | "locked" | "unsupported" | "denied";

interface NavigatorKeyboardApi {
  lock?: (keyCodes?: string[]) => Promise<void>;
  unlock?: () => void;
}

type NavigatorWithKeyboard = Navigator & {
  keyboard?: NavigatorKeyboardApi;
};

/**
 * Physical key codes locked via the W3C Keyboard Lock API while in fullscreen.
 * Scoping to switching/escape keys avoids disrupting normal text input and IMEs
 * inside Monaco Editor while forwarding Alt+Tab, Meta+Tab, Ctrl+Tab, and Alt+Esc
 * to the page's keydown listener instead of the OS window switcher.
 */
const LOCKED_SWITCH_KEY_CODES = [
  "Tab",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "Escape",
];

const FALLBACK_LOCKED_KEY_CODES = ["Tab", "AltLeft", "AltRight"];

function getKeyboardApi(): NavigatorKeyboardApi | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as NavigatorWithKeyboard;
  return nav.keyboard ?? null;
}

/**
 * Request a system-level keyboard lock so OS/browser shortcuts like Alt+Tab are
 * routed to DOM key listeners instead of switching windows. Must be invoked
 * while fullscreen is active (ideally within a user gesture).
 */
export async function acquireSystemKeyboardLock(): Promise<
  Exclude<KeyboardLockState, "inactive">
> {
  const keyboard = getKeyboardApi();
  if (!keyboard || typeof keyboard.lock !== "function") {
    return "unsupported";
  }

  try {
    await keyboard.lock(LOCKED_SWITCH_KEY_CODES);
    return "locked";
  } catch (err) {
    if (err instanceof DOMException && err.name === "InvalidAccessError") {
      try {
        await keyboard.lock(FALLBACK_LOCKED_KEY_CODES);
        return "locked";
      } catch {
        return "denied";
      }
    }
    return "denied";
  }
}

/**
 * Release any active system keyboard lock cleanly.
 */
export function releaseSystemKeyboardLock(): void {
  try {
    getKeyboardApi()?.unlock?.();
  } catch {
    // Ignore cleanup errors if document is already unloading or unlocked
  }
}

/**
 * Returns true if the keyboard event represents an Alt+Tab or similar
 * window/tab-switching shortcut that must be intercepted.
 */
export function isTabSwitchShortcut(
  event: KeyboardEvent,
  activeModifiers?: { altHeld?: boolean; metaHeld?: boolean },
): boolean {
  const key = event.key.toLowerCase();
  const isTabKey = key === "tab" || event.code === "Tab";
  const isEscapeKey = key === "escape" || event.code === "Escape";
  const hasAlt =
    event.altKey ||
    (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) ||
    Boolean(activeModifiers?.altHeld);
  const hasMeta = event.metaKey || Boolean(activeModifiers?.metaHeld);

  if (isTabKey && (hasAlt || hasMeta || event.ctrlKey)) {
    return true;
  }

  if (isEscapeKey && hasAlt) {
    return true;
  }

  return false;
}
