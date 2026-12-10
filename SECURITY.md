# Security Policy

## Supported versions

Only the latest `main` is supported with security fixes. There are no
backports; fixed versions ship from main via the normal alchemy deploy
pipeline.

## Reporting a vulnerability

Please report suspected vulnerabilities privately via GitHub's
private vulnerability reporting (Security → Advisories → "Report a
vulnerability" on this repository) rather than opening a public issue.

Include: affected service/route, reproduction steps, and impact.
Expect an acknowledgement within a few days; fixes are prioritized by
exploitability (auth bypass / payment integrity first).

Please do not run automated scanners against the deployed workers or
attempt denial-of-service testing.
