# Acceptance
- [x] Verify invalid claims make zero requests and valid examples keep their structure.
- [x] Exercise board lookup, detail, posting, refusal and settlement against the server in memory.
- [x] Run the package checks and inspect the packaged stdio catalog.

## Cross-checks

The local client and the in-memory service agreed across 46 operator and node-boundary checks, including 48 versus 49 nodes. Fifteen malformed inputs produced zero requests. The test identities exercised old-style discovery, board and detail, posting, hidden witness, author self-refutation denial, settlement by a different player, and unsolved expiry. The 0.36.43 npm tarball installed into an isolated directory and reported 37 stdio tools and seven actions. Publication dry-run passed all 13 checks.

Full verification passed version and documentation checks, TypeScript, 1,087 Bun tests and 76 Node tests.
