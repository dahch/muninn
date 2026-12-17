# Distinguish environment failures from contract breaks

`muninn check` / `muninn_verify_contract` currently reports a wall of diagnostics when the environment is missing `@types` or `node_modules`, and a monorepo target can be checked with the wrong `tsconfig`. Make environment noise actionable and keep real contract errors.

## Required behavior

- Select the nearest `tsconfig` that includes each target. Prefer `tsconfig.test.json` or `tsconfig.spec.json` for test files when those configs include the file. Honor an explicit `configFile` or `tsconfig` override; resolve it against the project root, reject missing paths and paths outside the root with `TS6054`.
- Include ambient `.d.ts` files from the selected config when checking a single target.
- Classify missing-types / missing-node_modules diagnostics as environment signals. Collapse the cascade across up to 40 files into one diagnostic with:
  - `code: "ENV"`, `category: "error"`, `environment: true`, `filePath` set to the selected config file (for example `tsconfig.json`);
  - `summary: { ENV: 1 }`, `truncated: false`, `errorsCount: 1`;
  - `environment: { degraded: true, missingTypes: [...], missingNodeModules: true }` (sorted missing type names);
  - a message containing each missing `@types` package, an install hint and `--tsconfig`.
- Keep a real `TS2307` for a project import when `node_modules` is healthy as a normal contract error, not an environment diagnostic.
- Cap reported diagnostics at 25 while keeping the full `summary` counts and `truncated: true`.
- Return the selected `configFiles` on the result and the `environment` summary when degraded. Keep the existing result fields and the `formatDiagnosticsReport` environment/truncation markers.
- Keep the options compatible with the current callers; add `tsconfig` beside `configFile`.
- Keep `npm test` and `npm run typecheck` green.
