# Contributing

Thanks for looking. The hub is young and mostly built by one person, so small, focused pull requests are easiest to
take. For anything larger, open an issue first so we can agree on the shape.

## Develop

```bash
npm install
npx tsc --noEmit        # type-check
npx vitest run          # all tests (about 1,400; a few need git, and some are skipped off their platform)
node scripts/publish-gate.mjs   # what CI runs to keep secrets and personal data out of the tree
```

Run a hub against your own repository with `npm run hub -- serve` (see the README's Quick start). The tests use
a fake Claude runner, so you do not need a Claude login to run them.

## Ground rules

- **Add a test** with every fix or feature, next to the existing tests in `tests/`.
- **Keep safety rules intact.** Changes to sandboxing, worker allow-lists (`agents/*.md`), the deny rules in
  `src/claude/args.ts`, secret scanning or what the hub pushes need a clear reason in the pull request.
- **No personal data** in code, tests or docs: use `example.com`, `acme`, and placeholder paths. CI fails otherwise.
- TypeScript strict, ES modules, no new runtime dependencies without discussion (there are two today: `yaml`, `zod`).
- Write docs and UI text in plain, short sentences.

## Report a bug or a security issue

Bugs: open an issue with what you ran, what you expected and what happened (the card's **See the result** log helps).
Security issues: see [SECURITY.md](SECURITY.md), never a public issue.
