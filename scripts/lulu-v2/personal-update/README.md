# Guarded personal-service update

The optional owner service can switch its program directory while keeping the existing Node executable, both dependency installations and the private conversation profile. An SSH login credential can deliver an update. A separate signing key authorizes its contents.

## Assembled product

Use the [Lulu workflow](../../../.github/workflows/lulu.yml) for the exact build commands. The Linux job pins Node 24.22.0 and pnpm 11.18.0 and installs the frozen workspace. Build fresh sibling `service` and `client` directories outside the checkout. Assemble the optional Weixin files in the service. Use the service's generated pnpm lock for production and the adapter's own npm lock and settings for `npm ci`. Never ship the workspace or install from the check command.

After provisioning, use a disposable home and temporary directory. From the repository root, run the following inside a Linux x86_64 network namespace containing only an active loopback interface. The CI job drops privileges and removes inherited environment credentials before invoking the script.

```sh
bash scripts/lulu-v2/personal-update/check-layout.sh "$LAYOUT"
```

The driver verifies contained dependency links, built service and host entry points, compiled preload IPC, desktop tests and signed updates. It runs the default manager check, `--continuity` and `--usage` in sequence, then rejects an unknown mode. The continuity scenario uses real device protocol and desktop store code with local synthetic providers. A Mac can run the same driver with an explicit trailing `--synthetic-linux-arch` for local compatibility only. This Mac invocation does not create a network namespace. On eligible Apple Silicon runners the separate Mac job exercises the built main, preload and renderer with Electron. If that job is disabled, record the missing hosted evidence separately. No synthetic result proves a live delivery.

## Signed update checks

Use Python 3.9+, OpenSSH with SSHSIG support at `/usr/bin/ssh-keygen`, and Node 24.22.0. Supply the assembled optional personal-service directory containing `run.mjs`, `weixin/personal/manager.mjs` and both real installed `node_modules` directories. The dependency trees must be self-contained. Provision dependencies from the frozen service pnpm lock and the independent Weixin npm lock before this test.

From this directory, run one command for the test platform.

```sh
# Linux x86_64 CI
python3 -B check.py "$BUILT_SERVICE"

# macOS using its native Node executable and a synthetic architecture field
python3 -B check.py "$BUILT_SERVICE" --synthetic-linux-arch
```

Set `--node` to choose a specific executable. The test creates a private site, independent signing key, SQLite database and profile sentinel under the temporary directory selected by the caller. It copies the binary and dependency trees into the fixture and removes the temporary directory at exit. The input build is read-only. No SSH connection, account, provider or network service is needed. A local socket pair exercises the opaque tunnel while an injected connector checks the exact IPv4 loopback destination. The compatibility probe stubs its TCP and service-manager checks. The macOS architecture substitution applies only to the fixture's local report; the signer itself still requires x86_64.

The fixture pins the SHA-256 digests of the two manifests, the two locks and the SDK's npm configuration. Its synthetic prior program differs in the host entry. It checks these cases:

- An unknown command or arguments to a fixed command receive a generic rejection.
- Modified signed bytes, a different runtime digest, an incompatible prior program, modified manifests, locks or npm settings, a missing dependency tree and missing or extra program files cannot switch the release.
- The staged real service, Weixin transport and manager must import through both linked dependency trees. Broken JavaScript preserves the working release. The fixed control command reaches the built manager and returns its documented unavailable frame without a daemon.
- Exactly one of two competing updates activates. Stale or replayed envelopes fail. A newly signed rollback restores the earlier program. SQLite, profile file contents, permissions and inode identities survive.

The fixture does not launch the managed daemon, authenticate a real device, exercise Linux boot or measure provider delivery. Run the separate manager and Mac integration exercises for those boundaries.

## Owner provisioning and operation

An owner provisions the following layout separately using the project's optional personal-service bootstrap and its supported OS boundary. The gate only operates inside that layout.

```text
OWNER_ROOT/                     owner-only directory, mode 0700
  gate.py                       owner-controlled, non-writable by others
  allowed_signers               mode 0600, one independently trusted signer
  profile/                      mode 0700, private host configuration and service state
  lulu-v4/node/bin/node          existing owner-owned Node 24.22.0
  lulu-v4/lulu-service/          retained base program, notices, manifests and dependencies
  releases/                     owner-only versioned program directories
  current                       symlink to the active version under releases/
```

Create the profile from an empty private directory for a new owner only. Use a matching, current private TLS key and certificate for IP 127.0.0.1 in `tls.key` and `tls.crt`. Supply the explicit loopback port, model mode and finite limits in `host.json`. The six-part pilot requires a separate `pilot.json` containing only `{"maxSends":6}`. Keep these files at mode 0600. See [private management](../../../apps/agentherd/docs/spec/10-personal-service.md#private-owner-management). Keep the entire profile and its backups out of the program tree. Never initialize a new database over an existing profile.

Give only the dedicated SSH credential access to the forced, isolated Python entry. Disable interactive login, PTY, forwarding and agent forwarding for that credential. The owner configures this once, outside the remote command set. Configure the allowed signers file for principal `lulu-update` and an independently verified public signing key. Keep the private signing key on the signing machine. After the first signed activation, configure the owner-controlled supervisor to run one process with the fixed paths below. Preserve a restrictive umask and restart only after the previous listener has settled. No OS unit is supplied by this update.

```sh
"$OWNER_ROOT/lulu-v4/node/bin/node" "$OWNER_ROOT/current/weixin/personal/manager.mjs" daemon "$OWNER_ROOT/profile"
```

The manager opens a private control socket before chat is configured. Use the opt-in Mac client to configure and verify the owner login. A recorded pause survives a supervisor restart. The local service API stays on loopback.

The four exact command names are `lulu-check`, `lulu-update`, `lulu-control` and `lulu-tunnel`. The gate has no remote shell, file-path parameter, installer, generic process control or key-management command. The private check reports base file hashes, runtime hash, installed revision, local port and coarse status. Match these to a trusted inventory and expected predecessor before signing. Keep this report private. Retrieve that report over the already trusted owner connection, then sign a clean distributable build locally.

```sh
python3 -B prepare.py "$BUILT_SERVICE" "$CHECK_JSON" "$SIGNING_KEY_PATH" "$NEW_ENVELOPE"
```

The output file must be new. Supply its bytes on standard input to the authorized `lulu-update` command. The default output identifies the SHA-256 revision of the signed payload. Before admitting the staged program, the gate checks the signature, the current predecessor, the previous runtime and eight base file digests. The five dependency configuration files in the new package must match the base byte-for-byte. The new program shares the two existing dependency trees through fixed symlinks. Validate that the reported installed revision matches the expected revision. A running daemon adopts the new code at its next owner-controlled restart. The atomic symlink switch alone does not restart a process.

To roll back a code-only update, use the retained clean, compatible earlier build, obtain a new check report and sign that build against the current revision. Submit it through the same update operation, verify the installed revision and perform the normal supervised restart. Returning to the original pre-manager bootstrap or downgrading an incompatible profile schema requires independent owner recovery. Do not delete profile files as a rollback step.

## Switch the managed usage policy

Only the trusted local profile operator can make this change. The default pilot
uses `{"maxSends":6}` and the positive numeric `maxRequests` in `host.json`.
Ongoing use requires the owner's explicit acceptance of provider costs. It removes
both trial ceilings. Output, provider, identity and per-part checks still apply.

1. Verify the target profile, running revision and sole listener. Record both
   counts from `{"op":"status"}`. Request `{"op":"stop"}`, wait for success and
   confirm `stopped`. A lost response or failed pause is inconclusive. Do not edit
   a running profile or use a supervisor restart as a pause.
2. Check the existing database read-only. Inspect `personal_inbox` rows in
   `pending`, `processing` or `held` and `personal_actions` and `personal_delivery`
   rows in `ready` or `submitting`. Check split replies left behind at exhaustion.
   Stop on outstanding work, an uncertain owner or inconsistent counts. Resolve
   outstanding work with the owner first. Preserve unknown outcomes without replay.
3. Verify the current file and directory owner and permissions. In the same private
   0700 profile, create a new regular file exclusively at 0600. Write only
   `{"maxSends":"ongoing","maxRequests":"ongoing"}` or the pilot object. Sync the
   file, rename it over `pilot.json` atomically and sync the directory. Never change
   the host settings, sealed state, credentials or database to grant more uses.
4. Read status while stopped. Confirm `usagePolicy`, `attempts` and `submissions`.
   Start with `{"op":"start"}`, then read status again. Verify the original
   binding, counts and single listener. No scan or model probe is required.
   A changed live file blocks new reservations. A crash cannot admit a different
   mode. Recheck the profile and explicitly pause before retrying.

The two cumulative counts include failed and uncertain attempts. Resuming pilot
use after six or more parts leaves zero remaining. An old daemon that rejects
counts above six is no longer a compatible rollback target. Original Mac clients
can read pilot status but show no send readiness in ongoing mode. Upgrade the Mac
to see ongoing availability. The signed program update never provisions this file.

## Compatibility with the bootstrap

The wire format is the deployed format 1. The envelope contains Base64 `payload` and `signature`. The payload contains `format`, `base`, `runtime`, `previous` and Base64 `files`. Verification uses OpenSSH's existing `lulu-update` identity and namespace. Both tools and the local fixture use SHA-256 for revisions and file identity. No dependency installation, profile content or private rollout value travels in the package.

The gate uses a single-writer lock around predecessor verification and activation, cleans incomplete attempts, and can rebuild a complete orphan left before the pointer switch. It requires the expected program entries, pins Node 24.22.0 at apply time, uses a minimal subprocess environment and imports every signed program module, including the manager, without running a command. Linux power-loss durability, the owner's live supervisor configuration and compatibility of historical databases remain separate acceptance checks.
