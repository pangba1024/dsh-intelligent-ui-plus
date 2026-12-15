# Security policy

This plugin renders model-generated UI, so security reports are important.

Please **do not open a public issue with exploit details or secrets**. Use GitHub's
private vulnerability reporting / Security Advisory for this repository if enabled.
If it is unavailable, open a minimal issue asking for a private channel.

Include:

- DSH version, Node version, OS and browser.
- Whether the artifact was inline, turn-tail or a sandboxed widget.
- A minimal reproducer (program/DSL, tool call or widget HTML) without credentials.

Scope highlights:

- widget sandbox escape, host-page access, CSP bypass
- forged postMessage / token replay / bridge rate-limit bypass
- prompt/action execution without a native confirmation
- cross-session dataRef or state leakage
- template/prompt-injection leading to privileged actions

Out of scope: model output quality, visual design preferences, issues in third-party
CDNs or in DSH itself.
