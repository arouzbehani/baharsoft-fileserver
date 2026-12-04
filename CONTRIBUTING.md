# Contributing

Thank you for helping improve Baharsoft File Server.

## Development setup

Use Node.js 22 or newer. Fork or clone the repository, then install and verify
the API and administrator console:

```powershell
npm ci
npm --prefix admin-ui ci
npm run verify
npm run admin:build
```

Copy `.env.example` to `.env` only for local runtime testing. Never commit that
file, uploaded documents, SQLite databases, secrets, tokens, logs, or data from
a real customer or project.

## SQLite installation dependencies

The security overrides in `package.json` pin patched `glob`, `minimatch`,
and `tar` releases because the upstream installation dependency ranges still
select vulnerable majors. These overrides require Node.js 22, matching the
application minimum. Keep the audit gate enabled. When updating them, verify a
clean Linux container build and the full test suite; remove the overrides once
upstream dependency ranges select secure versions without them.

## Pull requests

- Keep a pull request focused on one change.
- Add or update automated tests for behavior changes.
- Use generic Baharsoft demo values in tests, documentation, and screenshots.
- Run `npm run verify:full` and `npm run admin:build` before requesting review.
- Describe database migrations, security implications, and deployment changes
  explicitly.

Bug reports and feature proposals are welcome in GitHub Issues. Security
reports must follow [SECURITY.md](SECURITY.md) instead.
