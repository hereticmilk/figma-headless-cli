// ESLint flat config of figma-headless-cli: recommended JS rules and typed TypeScript rules.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // figdiff/: ported figdiff engine, own style and own checks (figdiff/package.json: typecheck, test; MIGRATION.md).
  { ignores: ["node_modules/", "dist/", "spec/openapi.yaml", "figdiff/"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
  },
  // node:test idiom: test() returns a promise that the runner awaits; fakes have async methods without await.
  {
    files: ["test/**/*.ts"],
    rules: { "@typescript-eslint/no-floating-promises": "off", "@typescript-eslint/require-await": "off" },
  },
  { files: ["eslint.config.js"], ...tseslint.configs.disableTypeChecked },
);
