# ngram-intercom

Google Books Ngram Viewer, but for Intercom, with discovery first.

- **What's moving** (home): phrases in merchant messages that rose, appeared for the first time, or
  fell in the last complete week, per app and for the whole portfolio, already filtered for noise.
- **Chart view**: type words or phrases and see how often they appear over time, normalized by volume,
  segmentable by app and by Fin outcome, with click-through to the matching conversations in Intercom.

Status: under construction. This file is a stub and is completed in Phase 11.

## Quick start (development)

```
npm install
npm run setup        # installs the pre-commit hook
cp .env.example .env # then fill in real values locally, never commit them
npm run typecheck && npm run lint && npm test
```

See `CLAUDE.md` for the hard rules and `docs/DECISIONS.md` for design choices.
