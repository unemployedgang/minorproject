import type { BeforeMount } from "@monaco-editor/react";

export const registerEditorThemes: BeforeMount = (monaco) => {
  for (const dark of [true, false]) {
    const ink = dark ? "E6EFFB" : "152339";
    const accent = dark ? "8DBCFF" : "1556BF";
    monaco.editor.defineTheme(dark ? "room-dark" : "room-light", {
      base: dark ? "vs-dark" : "vs",
      inherit: false,
      rules: [
        { token: "", foreground: ink },
        { token: "keyword", foreground: accent, fontStyle: "bold" },
        { token: "string", foreground: dark ? "FFAA73" : "984219" },
        {
          token: "comment",
          foreground: dark ? "ACBDD4" : "536982",
          fontStyle: "italic",
        },
      ],
      colors: {
        "editor.background": dark ? "#1A2940" : "#FFFBF6",
        "editor.foreground": "#" + ink,
        "editorCursor.foreground": "#" + accent,
        "editorLineNumber.foreground": dark ? "#ACBDD4" : "#546982",
        "editorLineNumber.activeForeground": "#" + accent,
        "editorWidget.background": dark ? "#223651" : "#FFFBF6",
        "editorWidget.border": dark ? "#455974" : "#C8CBD2",
        "editor.lineHighlightBackground": dark ? "#203450" : "#EFF4FC",
        "editor.selectionBackground": dark ? "#344F74" : "#CEDFFF",
      },
    });
  }
};
