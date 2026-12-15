# Contributing

This is a one-person, AI-assisted project, but issues and focused PRs are welcome.

## Before a PR

```sh
npm ci
npm run check          # typecheck + tests + build
npm run pack:check     # verify the published file whitelist
```

- Keep the DSH Web target and the 15-component budget in mind; new components need
  a profile/tag and a test.
- Do not add `prepare`/`postinstall` scripts. The package ships prebuilt `lib/`.
- Do not weaken sandbox/CSP/confirmation rules for convenience.
- Update `CHANGELOG.md` and the relevant `internal-docs/` decision record when
  behaviour or scope changes.
- English documentation is the source of truth until the feature-freeze
  translation; keep Quick start/usage user-facing.

## Commit style

Use a short imperative subject, e.g. `feat(host): register ui_render`,
`fix(client): preserve widget state on rerender`, `docs: update M0 scope`.
