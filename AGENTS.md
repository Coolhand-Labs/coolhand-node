# coolhand-node

## Setup

```bash
corepack enable && pnpm install --frozen-lockfile
```

This is the only setup command needed. `corepack enable` is once per machine; the pnpm version is pinned by `packageManager` in `package.json` (pnpm 11 needs Node 22.13 or newer). In CI contexts, always use `pnpm install --frozen-lockfile` — it installs from `pnpm-lock.yaml` and will error if the lock file is out of date. Use plain `pnpm install` (or `pnpm add`) only when you intend to change dependencies, and commit the updated lock file. Settings such as `overrides` live in `pnpm-workspace.yaml`, not `package.json`. `engines.node` in `package.json` is the runtime floor for consumers of the package; pnpm is a development tool only.

## Verify before committing

```bash
pnpm run lint && pnpm run typecheck && pnpm test
```

This mirrors what CI runs (`.github/workflows/ci.yml` runs lint, typecheck, and tests as separate jobs). A green run of all three means a green CI run. Do not substitute individual checks — run all three as the single gate.

## Pull requests

If a PR addresses one or more GitHub issues, prefix the PR title with a `[closes #N]` tag per issue, e.g. `[closes #111] [closes #505] fix for headers`. This lets GitHub auto-close the referenced issues when the PR merges.

## Changelog and versioning

Do not add `CHANGELOG.md` entries or bump `package.json`'s `version` field on feature/fix branches or in PRs. The `/prep-release` skill is the sole owner of both — it writes changelog entries for the PRs actually shipping in a release and bumps the version once, at release time.

Per-PR changelog edits create merge conflicts across concurrent branches for no benefit, since the entries get rewritten from the final, user-approved set of merged PRs anyway. Leave `CHANGELOG.md` and `package.json`'s `version` alone in your PR.

## Running individual tools

```bash
pnpm run lint              # ESLint on src/ and test/
pnpm run typecheck         # TypeScript type check (tsc --noEmit)
pnpm test                  # Full Jest test suite
pnpm test path/to/test     # Run a single test file
pnpm run build             # Build dist/ (sync-version + tsup + fix-cjs-imports)
pnpm run test:cjs          # Smoke test CommonJS build
pnpm run test:esm          # Smoke test ESM build
```

## Other package scripts

| Script | What it does |
|--------|-------------|
| `pnpm run lint:fix` | ESLint with auto-fix |
| `pnpm run test:coverage` | Jest with coverage report |
| `pnpm run test:watch` | Jest in watch mode |
| `pnpm run build` | Build dist/ (sync-version + tsup + CJS import fix + copy patterns) |
| `pnpm run clean` | Remove dist/ and coverage/ |

## Code conventions

**TypeScript best practices:**
- Prefer precise, named interfaces (`BaseServiceConfig`, `LLMRequestLogFeedbackResponse`, etc.) over `any`. Use `any`/loose index signatures only where the wire format is genuinely open-ended (e.g. `SearchFeedbackParams`'s Ransack predicate bag), and say why in a comment.
- Avoid non-null assertions (`!`) and unnecessary type casts — narrow with a real check instead. `tsc --noEmit` (part of the verify gate) catches type errors but not sloppy typing; don't rely on it as the only signal.
- Let inference do its job for local variables; reserve explicit annotations for function signatures and exported types, where callers need the contract spelled out.

**DRY:**
- Before writing a new service method, check `BaseService` and the sibling services (`FeedbackService`, `LoggingService`, `McpService`, `ClientFileService`, `ExperimentService`) for an existing helper (request building, JSON writes via `sendJson`, response parsing via `parseJsonObject`, error shape, URL/query construction) rather than re-implementing it.
- When the same logic is needed twice within a class (e.g. two read methods both doing fetch + error handling), factor it into a private helper in that class — or, once a second service needs the same helper, promote it to `BaseService`, as with `getJson`/`getJsonWithHeaders`, shared by `FeedbackService`'s and `LoggingService`'s read methods.
- Don't extract a shared abstraction across services for something that's only ever needed once — duplication of a few lines beats a premature abstraction.

## README and docs philosophy

The README is a landing page — install, quick start, what it supports, where to go next. Keep it scannable. When in doubt, link rather than expand.

**Three rules:**

- **Config**: env vars table and the basic `Coolhand({ apiKey })` snippet belong in the README. Anything requiring more than one code block (exclude patterns, self-hosted endpoints, custom intercept addresses) goes in `docs/`.
- **Feedback**: the two basic `createFeedback()` examples belong in the README. The full field table, matching strategies, and sentiment conversion details go in `docs/`.
- **Supported libraries**: a flat bulleted list belongs in the README. The interception mechanism breakdown (https vs fetch vs streaming behavior) goes in `docs/`.

**Integrations** each get their own `docs/frameworks/<name>.md` file. The README links to them from both the Integrations table and the Documentation section at the bottom.

**Align with coolhand-python.** When adding a section that exists in the Python README, match its structure and tone. The two READMEs should feel like siblings.

## Cross-SDK alignment

coolhand-node is the reference implementation for the Coolhand SDK family. When making structural changes here — new README sections, new `docs/` patterns, new configuration options — open a corresponding issue or PR on [coolhand-python](https://github.com/Coolhand-Labs/coolhand-python) to keep the two in sync.

## Discoverability (SEO / AEO)

The README is indexed by search engines and consumed by AI agents doing package research. Write headings, the package description, and the supported-libraries list with this in mind: use the full names of supported providers and frameworks — "OpenAI", "Anthropic", "LangChain", "Google AI", "Vertex AI", "Cloudflare AI Gateway" — rather than abbreviations, and make the one-line description accurate and keyword-rich. The goal is that both humans and AI agents searching for "Node.js LLM monitoring", "OpenAI request logging", or "Anthropic observability" land here.
