import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

export default tseslint.config(
  { ignores: ["dist", "app", "logs", "node_modules", "src-tauri", "speech-worker", "design", "scripts"] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
    plugins: { "react-hooks": reactHooks },
    // "refs" bans the common "latest value in a ref" pattern that Face.tsx and Variants.tsx use on purpose.
    rules: { ...reactHooks.configs.recommended.rules, "react-hooks/refs": "off" },
  },
  {
    files: ["src-orchestrator/**/*.ts", "vite.config.ts"],
    languageOptions: { globals: globals.node },
  },
);
