# Changelog

All notable changes to this project are documented here. The format follows
Keep a Changelog; versions use Semantic Versioning.

## [Unreleased]

### Added

- M0 scaffold: DSH bundle patch, ESM host entry, DSH Web client entry.
- Target compatibility: DSH `0.3.0-rc.2+`, Node `^24.22.3 || >=26.13.1`.
- TypeScript strict configuration, esbuild host/client build and Vitest smoke tests.
- MIT license, third-party NOTICE, English README and development commands.
- GitHub CI (Node 24.x) and tag-based npm release workflow.

### Notes

- No user-facing UI yet. `/iui`, `ui_render`, inline/tail artifacts, the 14
  native components and the Widget channel (off by default) land in
  **v0.1 Preview (M0+M1)**; v0.1 also ships the security baseline.
