# Decisions

Choices made without asking, newest last. Each entry: what, why.

## Phase 0

- **ESM TypeScript with NodeNext resolution.** Matches current Node LTS defaults; source imports use
  `.js` extensions. Development runs through `tsx`, production runs compiled output from `dist/`.
- **Node engine >= 22.** Developed on Node 24 (LTS). The VPS version is checked in Phase 9 and this
  floor is adjusted if the box runs something older.
- **One CLI entry (`src/cli.ts`) behind the npm scripts.** Keeps batch jobs discoverable and gives
  systemd units one stable command shape.
- **`HOST` is not configurable.** The server always binds 127.0.0.1 (hard rule 5), so a bad env value
  cannot expose it.
- **`loadConfig` rejects the literal placeholder `changeme`.** A copied but unedited `.env` fails fast
  instead of calling Intercom with a junk token.
- **Pre-commit hook never prints matched text.** It reports the pattern name and a count only, so a
  blocked secret does not end up in terminal scrollback or CI logs.
- **Default port 8787.** Provisional. Phase 9 checks for conflicts with the other services on the VPS.
