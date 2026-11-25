import js from "@eslint/js";
import globals from "globals";

export default [
    // Agent git worktrees live here; they are separate checkouts, not project code.
    { ignores: [".claude/**"] },
    js.configs.recommended,
    {
        files: ["**/*.{js,mjs,cjs}"],
        languageOptions: {
            globals: {
                ...globals.browser,
                ...globals.node,
            },
        },
    },
    {
        files: ["**/*.js"],
        languageOptions: {
            sourceType: "commonjs",
        },
    },
    {
        files: ["tests/**/*.js"],
        languageOptions: {
            sourceType: "module",
        },
    },
];
