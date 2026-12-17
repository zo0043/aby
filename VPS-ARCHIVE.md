# VPS source snapshot — 2026-12-17

This branch archives the local source changes as one commit on top of the public repository. It intentionally excludes local research notes, market-data snapshots, run artifacts, forecast outputs, and the original local commit metadata. Those are not part of this public source archive.

Install dependencies with `npm ci` (Node 24.9 or later). The archive passed `npm run typecheck`. In a clean checkout without local market snapshots, the full test run had 644 passing, 7 skipped, and 17 failing tests in the host panel suite; that suite expects local data under `data/snapshots`. The run also reported a Vitest worker timeout. Restore data from a separately authorized backup before using this snapshot for local research. This is not a deployment or production release.
