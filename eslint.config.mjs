import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["coverage/**", "data/**", "dist/**", "docs/**", "labs/**", "node_modules/**"]
  },
  {
    files: ["**/*.{js,cjs,mjs,ts}"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node, ...globals.vitest }
    }
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Regras em warn para manter um inventário das ocorrências existentes sem editar src/, tests/ ou public/.
    // Contagem inicial em 2026-10-21: @typescript-eslint/no-unused-vars (36), preserve-caught-error (8),
    // no-extra-boolean-cast (4), no-control-regex (2), prefer-const (2),
    // @typescript-eslint/no-require-imports (1), no-unexpected-multiline (1), no-unsafe-finally (1).
    rules: {
      "@typescript-eslint/no-unused-vars": "warn",
      "@typescript-eslint/no-require-imports": "warn",
      "no-control-regex": "warn",
      "no-extra-boolean-cast": "warn",
      "no-unexpected-multiline": "warn",
      "no-unsafe-finally": "warn",
      "prefer-const": "warn",
      "preserve-caught-error": "warn"
    }
  },
  {
    // Mocks de teste (fila, repositórios) usam `any` de propósito; no código de produção a regra segue como erro.
    files: ["tests/**/*.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off" }
  }
);
