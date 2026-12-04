# ADR 0020: Structural Verification Over Cryptographic Provenance

- **Status:** Accepted (1.0.0)
- **Date:** 2026-12-04
- **Scope:** `plugins/opencode-teamwork/`, `lib/`, `scripts/`,
  `bin/opencode-teamwork.mjs`, `signer/` (removed),
  `docs/ARTIFACTS.md`, `docs/GUARDRAILS.md`
- **Supersedes:** the provenance half of ADR 0005, ADR 0006, ADR 0007, ADR
  0008, ADR 0011, ADR 0014, ADR 0015, ADR 0016 and ADR 0018 for the `1.0.0`
  line
- **Related:** [ADR 0009](0009-claim-protocol-and-crash-recovery.md) (the claim
  protocol, kept as an operational, non-cryptographic mechanism),
  [ADR 0021](0021-two-level-prompt-orchestration-and-minimal-gap-bridge.md)
  (the prompt-led orchestration this verification model serves)

## 1. Context

The `0.21.x` line accumulated a cryptographic control plane: HMAC/Ed25519
signed run manifests, `_auth` envelopes on artifacts, a non-oracle Rust signer
(`signer/`), approval files, witnesses, OIDC-fetching CI attestations,
re-executable verification, and a verifier that re-hashed every artifact. Each
layer was defensible on its own, but together they dominated the repository
(roughly 46k LOC), required operator key management, and produced trust claims
the tooling could not honestly make:

- A signature proves a key holder wrote bytes; it does not prove a human read
  the artifact, that the work is correct, or that a witness observed anything.
- A local signer shares a UID with the writer, so it cannot stop a same-UID
  attacker from re-signing.
- A verifier that trusts the same store as the writer cannot detect a
  store-level compromise.

Meanwhile the product goal is parity with `agy 1.5.24` `/teamwork`: a prompt-led
multi-agent workflow in which correctness comes from isolated workers, a real
build/test gate, independent review and an adversarial auditor. That goal does
not need a signing PKI; it needs fresh-context review and reproducible commands.

## 2. Decision

### 2.1 Verification is structural and reproducible

The `1.0.0` release verifies a run by evidence that can be re-derived from the
delivered tree and the recorded commands:

1. **Gate 1** — the canonical build/test commands run against the delivered
   tree, with argv, exit code and captured output in `GATE_RESULT.md`.
2. **Gate 2** — reviewers and challengers inspect the diff in fresh
   conversations (no implementation transcript) against `ORIGINAL_REQUEST.md`
   and `SPEC.md`.
3. **Victory audit** — where a route requires it, an independent auditor
   re-runs the tests and compares the artifacts against the recorded
   requirements.

Verification answers "does it build, do the tests pass, and does an independent
reader agree it matches the request?" It does not claim authorship, custody or
tamper-evidence.

### 2.2 Remove the cryptographic control plane

`1.0.0` deletes rather than deprecates:

- `plugins/opencode-teamwork/{auth.ts,attestation.mjs,approval-format.mjs,authorize.ts,strict.ts,victory.ts}`
  and `lib/{approve.mjs,oidc-fetch.mjs,verify.mjs,security.mjs}`;
- the `signer/` Rust workspace;
- the legacy approval, attestation, verification, timeline, export and security
  scripts.

Artifacts keep a plain `_auth` display label only where a reader already shows
authenticity status; absence of a signature is normal, not an error. Run state
uses an XDG store with a project key plus realpath containment, not signatures,
to keep one project's runs from resolving another's files.

### 2.3 Keep the operational guards that are not provenance

The claim protocol (lease, heartbeat, fence, cross-host refusal) stays: it
coordinates concurrent workers and prevents two dispatches from corrupting the
same worktree. It is explicitly an operational lock, not a security boundary.
The bounded no-follow reader and the trusted-absolute-executable resolver also
stay, moved into `lib/safe-read.mjs` and `lib/exec-path.mjs`, because they
prevent concrete local file and `PATH` attacks.

## 3. Consequences

- The shipped package drops its signer, key-management and attestation surface
  and returns to zero runtime dependencies.
- The trust boundary is now explicit: the host, the operator and the filesystem
  are trusted; the tool does not pretend otherwise. A local same-UID attacker,
  a malicious host or a compromised run store can alter evidence, and the docs
  say so instead of implying otherwise.
- Verification cost moves from cryptographic bookkeeping to running commands
  and reading diffs, which is what a reviewer can independently reproduce.
- Residual risks: Gate 2 depends on reviewer quality and fresh contexts; Gate 1
  only proves the commands that were run; structural evidence can be edited
  after the fact. These are documented in `SECURITY.md` and
  `docs/GUARDRAILS.md`.
- Historical `docs/adr/0005`–`0018` documents remain as the record of the
  retired model. They describe the `0.21.x` line and do not apply to `1.0.0`
  except where this ADR explicitly keeps a named mechanism: ADR 0004
  (bounded-read fd containment, preserved in `lib/safe-read.mjs`) and ADR 0009
  (the claim protocol, preserved through `lib/claim-state.mjs`). The pinned-fd
  writer of ADR 0010 is retired with the old plugin writer; the `1.0.0` run
  store uses a simple atomic temp-and-rename.
