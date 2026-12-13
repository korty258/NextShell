import type { Extension } from "@codemirror/state";
import { StreamLanguage } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { yaml } from "@codemirror/lang-yaml";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { sql } from "@codemirror/lang-sql";
import { xml } from "@codemirror/lang-xml";
import { markdown } from "@codemirror/lang-markdown";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { properties } from "@codemirror/legacy-modes/mode/properties";

export interface DetectedLanguage {
  label: string;
  extension: Extension | null;
}

export function detectLanguageByPath(path: string): DetectedLanguage {
  const fileName = (path.split("/").pop() ?? "").toLowerCase();
  const ext = fileName.includes(".") ? fileName.split(".").pop() ?? "" : "";

  if (fileName === "dockerfile" || fileName.startsWith("dockerfile.")) {
    return { label: "Dockerfile", extension: StreamLanguage.define(dockerFile) };
  }
  if (fileName.includes("nginx") || ext === "nginx") {
    return { label: "Nginx", extension: StreamLanguage.define(nginx) };
  }
  if (
    fileName === ".bashrc" ||
    fileName === ".zshrc" ||
    fileName === ".profile" ||
    ext === "sh" ||
    ext === "bash" ||
    ext === "zsh"
  ) {
    return { label: "Shell", extension: StreamLanguage.define(shell) };
  }

  switch (ext) {
    case "js":
    case "mjs":
    case "cjs":
      return { label: "JavaScript", extension: javascript() };
    case "jsx":
      return { label: "JSX", extension: javascript({ jsx: true }) };
    case "ts":
    case "mts":
      return { label: "TypeScript", extension: javascript({ typescript: true }) };
    case "tsx":
      return { label: "TSX", extension: javascript({ jsx: true, typescript: true }) };
    case "json":
    case "jsonc":
      return { label: "JSON", extension: json() };
    case "py":
      return { label: "Python", extension: python() };
    case "yml":
    case "yaml":
      return { label: "YAML", extension: yaml() };
    case "html":
    case "htm":
      return { label: "HTML", extension: html() };
    case "css":
    case "scss":
      return { label: "CSS", extension: css() };
    case "sql":
      return { label: "SQL", extension: sql() };
    case "xml":
    case "svg":
    case "plist":
      return { label: "XML", extension: xml() };
    case "md":
    case "markdown":
      return { label: "Markdown", extension: markdown() };
    case "toml":
      return { label: "TOML", extension: StreamLanguage.define(toml) };
    case "ini":
    case "conf":
    case "cfg":
    case "env":
    case "properties":
    case "service":
    case "timer":
    case "socket":
      return { label: "Config / INI", extension: StreamLanguage.define(properties) };
    default:
      return { label: "Plain Text", extension: null };
  }
}
