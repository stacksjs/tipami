# Contributing to Tipami

Tipami is a [Stacks](https://github.com/stacksjs/stacks) application: Bun and
TypeScript on the server, [stx](https://github.com/stacksjs/stx) templates and
Crosswind utility classes in the browser, and native iOS and Android shells
built with [Craft](https://github.com/craft-native/craft). `AGENTS.md` at the
repository root is the map of the code and its rules; read it first.

## Getting started

```bash
bun install --frozen-lockfile
cp .env.example .env
./buddy key:generate
./buddy migrate
./buddy seed:demo
./buddy dev
```

`./buddy seed:demo` loads the invented demo merchants, couriers and accounts
the screens and the acceptance suites expect. Pick one on the Account page to
try the kitchen, courier or operations flows.

## Making a change

- **Data.** Change the model in `app/Models/`, then `./buddy generate:migrations`
  and review the migration it writes. Never edit a migration that has shipped.
- **Money** is integer cents. **Times** in SQLite are UTC `YYYY-MM-DD HH:MM:SS`.
- **Templates.** stx `<script>` blocks use signals and composables, never
  `var`, `document` or `window`. Icons are `i-hugeicons-*` classes.
- **Words.** Every string a person reads comes from `locales/en.yml`, with real
  German and Dutch in `de.yml` and `nl.yml`. Never write an em dash.
- **Framework defects** are fixed in stx, Stacks or Craft, not worked around here.

## Before you open a pull request

```bash
./buddy lint            # pickier; ./buddy lint:fix fixes what it can
./buddy typecheck       # app, config, resources and routes
./buddy test            # unit and feature tests
```

A change to a screen should also pass the browser acceptance suite that covers
it (`tests/acceptance/`); the README's Testing section says how CI runs them.

## Commits

Use conventional commits (`fix(checkout): ...`, `feat(courier): ...`,
`chore(deps): ...`), one logical change per commit, with its tests. The
changelog is generated from them. Dependency updates come from buddy-bot.

## Security

Report vulnerabilities privately as described in [SECURITY.md](./SECURITY.md),
not in a public issue.
