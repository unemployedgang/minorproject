"use client";

import { Moon, Sun } from "lucide-react";
import { useSyncExternalStore } from "react";

function subscribe(update: () => void) {
  window.addEventListener("themechange", update);
  return () => window.removeEventListener("themechange", update);
}

export function useDarkMode() {
  return useSyncExternalStore(
    subscribe,
    () =>
      typeof document !== "undefined" &&
      document.documentElement.dataset.theme === "dark",
    () => false,
  );
}

export default function ThemeSwitch() {
  const dark = useDarkMode();

  function toggle() {
    const theme = dark ? "light" : "dark";
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("room-theme", theme);
    } catch {}
    window.dispatchEvent(new Event("themechange"));
  }

  return (
    <button
      type="button"
      aria-label={dark ? "Use light theme" : "Use dark theme"}
      onClick={toggle}
      className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-edge bg-panel text-secondary shadow-2xs transition hover:border-edge hover:bg-tint hover:text-copy focus-visible:ring-2 focus-visible:ring-blue-600/25 focus-visible:outline-none"
    >
      {dark ? (
        <Sun size={15} className="text-alert" />
      ) : (
        <Moon size={15} className="text-link" />
      )}
    </button>
  );
}