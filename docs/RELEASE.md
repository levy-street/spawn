# Releasing SPAWN D

Read this in full before deploying anything. A SPAWN D release has five moving
pieces — the server + web app, the mobile JavaScript, the mobile native app,
the daemon binaries, and the macOS/Windows desktop app. Ship every piece the change
touches, in the same release; a piece left behind leaves production running two
versions of the same feature.

## Versions and compatibility

Each independently shipped piece carries a content identity. These identities
change when that piece's source or built output changes, even when the product
version remains `0.1.0`:

- the server is the full deployed git commit
- the web app is its Next build ID, pinned to that same commit by deploy
- the daemon is `git rev-parse <ref>:daemon`, plus the version printed by
  `spawnd --version`
- the mobile JavaScript is `git rev-parse <ref>:mobile`
- the mobile native runtime is the app version in `mobile/app.json`
- the desktop app is `git rev-parse <ref>:desktop`, plus the app version in
  `desktop/src-tauri/tauri.conf.json`; `/api/release` advertises it only after
  the static desktop root proves the primary Mac image exists, and lists only
  the non-empty platform artifacts present there (see the checklist)

Production publishes all expected identities at the public, uncacheable
`GET /api/release` endpoint. Unknown and dirty development identities are left
unset; clients do not prompt for updates when either side is unknown.

When a piece is behind, the user sees the recovery that fits that piece:

- a daemon downloads the advertised `spawnd` and `spawn-worker`, verifies both
  hashes, swaps them atomically, and restarts itself while workers keep running
- a stale browser tab asks to reload; a hard protocol refusal reloads it
  automatically after a short countdown
- the mobile app downloads a matching EAS update and asks to restart; when its
  native runtime is too old, it sends the user to the App Store instead

The daemon part of `/api/release` exists only when
the selected prebuilt generation's `manifest.json` is valid and every listed
binary is present with the advertised hash. Deploy atomically selects a complete
generation through `daemon/target/prebuilt/current`; a legacy flat prebuilt
directory remains readable until the first selection:

```json
{
  "commit": "40hex",
  "tree": "40hex daemon tree",
  "version": "0.1.0+g<commit12>",
  "release_counter": 1770000000,
  "signing_key_id": "8hex",
  "targets": {
    "darwin-aarch64": {
      "spawnd_sha256": "64hex",
      "spawn_worker_sha256": "64hex"
    }
  },
  "variants": {
    "diagnostics": {
      "version": "0.1.0+g<commit12>.diagnostics",
      "targets": {
        "linux-x86_64": {
          "spawnd_sha256": "64hex",
          "spawn_worker_sha256": "64hex"
        }
      }
    }
  }
}
```

Do not hand-edit this manifest. Its hashes come from the already-verified
`SHA256SUMS` in `prebuilt-latest`, and it includes only target pairs actually
copied to the host. `variants` is always present and lists the alternative
builds of the same release that were published beside the release pairs —
today the diagnostics variant, described under "The diagnostics variant".
Daemons older than that key ignore it.

## The wire protocols

Version numbers decide nothing about whether two deployed pieces can talk. A
named subprotocol does, and there are three:

| between | name | declared in |
| --- | --- | --- |
| daemon and server | `spawn.control.v3` | `daemon/src/ws.rs`, `server/spawn_server/ws/daemon.py` |
| browser and server | `spawn.v3` | `web/src/lib/ws.ts`, `server/spawn_server/ws/browser.py` |
| alerts | `spawn.alerts.v1` | `web/src/lib/alerts.ts`, `mobile/src/data/realtime/alert-socket.ts`, `server/spawn_server/ws/alerts.py` |

All three are published at `GET /api/release` under `protocols`. A 0.1.2 daemon
and a much newer server interoperate for as long as both speak
`spawn.control.v3`; releasing them in lockstep is neither required nor checked.

**Bump one only when a peer speaking the old name would be wrong, not merely
behind.** That means a frame or field removed or renamed that the peer relies
on, changed semantics for a frame that already exists, or a change to the
handshake itself. Additive frames and optional fields never bump it — every
side validates frames field by field and ignores what it does not recognise, so
an old peer misses the new thing and keeps working. A bump is a fleet-wide
cutover, not a changelog entry: every deployed peer offering the old name is
refused at the handshake, and bumping for a change they could have survived
spends that cutover for nothing.

What a bump then does is already built, end to end — do not re-derive it:

- the server refuses any socket that does not offer the name. It accepts,
  sends `{"type": "protocol.required", "protocol": …}`, and closes with
  `WS_CLOSE_PROTOCOL_REQUIRED`, so the peer is told what is required rather
  than left with a dead connection.
- **the daemon heals itself.** A protocol refusal is the one failure that makes
  `run.rs` self-update immediately: it fetches `/api/install/manifest.json`
  over plain HTTP — not the socket that just refused it — verifies the hashes,
  swaps the binaries and re-execs. A daemon that cannot self-update (an
  unwritable install directory, self-update disabled) logs the exact reinstall
  command hourly and retries every five minutes.
- **the browser reloads.** The refusal raises `spawn:client-stale` with
  `hard: true`, which is the release watcher's hard prompt: a full-screen
  overlay with a bar spending the countdown, then a reload.
- **the phone** handles `protocol.required` on its sockets the same way and
  routes it into the update path.

### The forced update, and when you are choosing it

A protocol bump is the *only* thing that forces an update, and you do not
switch it on separately — bumping the name is switching it on. There is no
"mandatory release" flag to remember, deliberately: a flag someone forgets is
a fleet stuck on a build the server refuses, and a flag someone sets by habit
is a person locked out of their work over a release that would have been fine.
The question is always the same one the bump already asks. Would a peer
speaking the old name be *wrong*, not merely behind?

What the bump then buys the person, on top of the machinery above:

- **the browser and the phone take the whole screen.** Not a dialog: a dialog
  implies something behind it you could go back to, and after a refusal there
  isn't — every socket in the app has just been closed. Both show a progress
  bar while the new version is fetched, and neither offers Later, because
  there is no version of "later" in which the app works.
- **the bar is indeterminate on the phone**, because `expo-updates` reports no
  progress; in the browser it spends the reload countdown, which is a real
  quantity. Neither invents a percentage. If you are tempted to add one, the
  number would have to come from somewhere that measures it.
- **an update the app cannot take strands the person gently.** A phone whose
  *native runtime* is too old cannot fix itself with an OTA, so it is sent to
  the store — and while there is no listing, it is told plainly and let out of
  the dialog rather than held in one with no button that works.

So before bumping, check the order below is possible at all; and after
deploying, watch that daemons actually land on the new build rather than
looping. A bump you cannot complete is worse than the drift it was fixing.

So the order of operations for a bump is forced: the daemon prebuilts that
speak the new protocol must be published **before or with** the server that
requires it. The daemon's self-heal pulls from the manifest that server serves,
so if the manifest still holds a build speaking the old name, every daemon in
the field spends its retry loop downloading a build that is refused just the
same.

A browser tab left open across releases also reloads itself, and that is not
a forced update. A page that has known for six hours that the server's web
build is not its own, has been hidden for five minutes and has nothing of its
own in flight (an upload, a download, a preview, a launch waiting to be typed,
an unanswered change, an open dialog or typed text) reloads after a random
wait of up to five minutes and a fresh check (`web/src/lib/quiet-reload.ts`),
so old page code does not outlive its fixes for days. The page that reloads
is never one a person is looking at, and its screen is never taken: shown, it
gets the ordinary dialog instead. Another tab of the same browser can notice
it. When the reloading page owns a host's connection for the browser, the
other tabs lose that connection for one fresh connect, and their terminals
reattach on their own. Two things bound that: such a page counts as busy
while any tab's channel on its connection has carried data in the last 30
seconds, so a transfer that keeps moving is not cut (one that sits silent
for longer than that still can be), and it waits 10 to 15 minutes where
the others wait up to five, so the stale tabs that own nothing reload first
and the connection usually passes to a tab already on the new code or one
a person is looking at: one drop, not one per stale tab. A protocol bump
remains the only forced update.

## Signed daemon releases

Every daemon release has two public metadata files:
`/api/install/manifest.json` and `/api/install/manifest.json.sig`. The second
is a detached Ed25519 signature, encoded as one line of unpadded base64url,
over the exact bytes of the first. There is no JSON reformatting or
canonicalisation between signing and verification. The signed bytes bind the
release commit and daemon tree, the version, the committer-timestamp
`release_counter`, the signing key id, both binary hashes for every
published target, and — under `variants` — the version and both hashes of
every variant build published beside them (see "The diagnostics variant").
`deploy-prod.sh` atomically selects the complete verified snapshot, including
the manifest, signature and all binary pairs. A daemon never installs from an
unsigned or badly signed manifest.

Windows adds a separate, layered publisher proof. CI Authenticode-signs and
RFC 3161 timestamps `spawnd-x86_64-pc-windows-msvc.exe` and
`spawn-worker-x86_64-pc-windows-msvc.exe` before `SHA256SUMS` is created.
Authenticode proves the Windows publisher and PE integrity; it does not
authorize a daemon update. The detached Ed25519 manifest still authorizes the
exact version, targets and post-Authenticode hashes accepted by `spawnd`.

The signer is Dreamhome AI Limited's existing RSA-HSM certificate in Azure Key
Vault, driven by AzureSignTool after a GitHub OIDC login. Microsoft Artifact
Signing was the earlier plan and was dropped: it meant a new signing account, a
new monthly charge, and a portal-only identity validation that sets its own
calendar — to obtain a second certificate for a company that already holds one.
The private key is non-exportable and never leaves the HSM; CI receives only a
short-lived OIDC authorization to request signatures with it. The offline
daemon release key and offline Tauri updater key never enter CI.

Protect the `windows-code-signing` GitHub environment to `master` and scope the
federated credential to that environment. The named secrets are
`AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID`; the variables
are `AZURE_KEY_VAULT_URL`, `AZURE_KEY_VAULT_CERTIFICATE`,
`CODE_SIGN_TIMESTAMP_URL` and `WINDOWS_SIGNING_SUBJECT` (the complete expected
distinguished name). Revoke the federated credential quickly if a permitted CI
run is compromised: it still cannot mint the offline Ed25519 manifest, but
until it is gone it can request publisher-valid PE signatures.

### The Apple signing identity

The same rule as Windows, arrived at later: **a signing identity is reachable
only from `master`, and only through a protected environment.** A GitHub
`environment:` is the sole gate that survives a modified workflow, because an
attacker who pushes a branch can delete an `if:` but cannot grant themselves an
environment's secrets — so the Apple credentials must be *environment* secrets,
not repository secrets. Moving them is a settings change, not a code change, and
the workflows above assume it has been made:

| | |
|---|---|
| `macos-code-signing` | Custom branch policy naming `master` (not `protected_branches` — see the Windows note above, `master` carries no protection rule). Holds `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_PRIVATE_KEY`. |
| `unsigned-builds` | No protection rules, no secrets. Exists only so `prebuilt.yml` has somewhere to run off master. |

`desktop.yml` gates both platform jobs identically — protected environment plus
`if: master` — because both exist only to produce signed artifacts and neither
can do anything useful from a branch. Build the app locally instead. The `if` is
not redundant with the environment: without it a branch dispatch fails at the
environment gate, which reads as a broken pipeline rather than a job with
nothing to do.

The two daemon signing paths in `prebuilt.yml` are deliberately *not* symmetric,
and it is worth knowing which way:

- **macOS daemon binaries publish ad-hoc signed.** The Developer ID path is
  dormant behind the `SIGN_DAEMON_WITH_DEVELOPER_ID` variable, because turning
  it on changes what every existing host is asked, once — read "The macOS
  consent dialogs" before you do. Ad-hoc is not a failure: the binary runs, it
  just re-asks for folder access after each self-update, because TCC keys the
  grant on the signing identity and an ad-hoc identity is the binary's own hash.
- **Windows daemon binaries do not publish at all unless Authenticode-signed**,
  on master. An unsigned PE is not merely unpolished — it trips SmartScreen and
  makes no publisher claim at all.

So the Mac daemon ships today without a Developer ID and the Windows one refuses
to ship without a certificate. That asymmetry is a choice about consent prompts,
not an oversight.

`prebuilt.yml`'s macOS job still runs on any ref, because it also builds the
daemon binaries a dev host pulls. It picks its environment by ref, so off master
it runs in `unsigned-builds`, the certificate resolves empty, and the signing
step falls back to ad-hoc — which is what it did before the Developer ID was
introduced. The step also refuses the Developer ID off master on its own, so the
protection does not rest on the environment alone.

Both workflows pin every third-party action to a commit SHA. A mutable tag like
`@v0` or `@stable` is a standing invitation: whoever controls it runs code
inside a job holding the release identity. Re-pin deliberately when upgrading —
`gh api repos/<owner>/<repo>/commits/<tag> --jq .sha` — and keep the tag in the
trailing comment so the intent stays readable.

### The Windows signing identity

Provisioned on 2026-08-28; this is the record, not a to-do. Nothing below is a
credential — every value is an identifier, and the one secret involved never
leaves Azure.

| | |
|---|---|
| Certificate | `dreamhomeai-code-signing` in `kv-dreamhome-prod` (`rg-dreamhome-codesign-prod`) |
| Key | RSA-HSM 4096, non-exportable, code-signing EKU `1.3.6.1.5.5.7.3.3` |
| Thumbprint | `982B6765F17F6EDF4395E96AE5ED6F89345AC101` |
| Expires | 2027-07-16 |
| Subject | `E=hello@levystreet.com, CN=Dreamhome AI Limited, O=Dreamhome AI Limited, L=Wellington, S=Wellington, C=NZ` |
| Entra app | `spawn-windows-signing`, client id `cb2a7373-57b7-4b84-98e2-8105dfe754fc` |
| Federated subject | `repo:levy-street/spawn:environment:windows-code-signing` |

The service principal holds `Key Vault Certificate User` on that certificate
and `Key Vault Crypto User` on its key, and nothing else — no subscription,
resource-group or vault-wide scope, and no access to any other repository's
signing. The same certificate signed the World of ClaudeCraft 0.40.1 Windows
installers on 2026-08-26 and Windows reported both signatures `Valid`, so the
mechanism is proven; what is unproven for SPAWN D is only this repository's
wiring to it.

Three things about this arrangement that will cost an afternoon if forgotten.

`master` carries no branch protection rule, so an environment restricted to
`protected_branches` would match nothing and block every Windows job. What is
configured, and what actually works, is a custom branch policy naming `master`.
Revisit the day `master` gains a protection rule.

That restriction also means **the signing path cannot be exercised from a
branch**. A Windows job on any other ref never reaches `azure/login`, so the
merge to `master` is the first run that can prove it end to end. Plan to watch
that run rather than assume it.

`WINDOWS_SIGNING_SUBJECT` is compared for exact equality by both workflows, so
take it from a signature rather than typing it: sign anything once, read
`(Get-AuthenticodeSignature <file>).SignerCertificate.Subject`, and store that
string verbatim. Both workflows pass it through a step `env:` rather than
interpolating it into the PowerShell body — a distinguished name is full of
punctuation, and a value containing a quote should not be able to end the
string it sits in.

To provision this from nothing — a new tenant, or a rotated certificate — see
[AZURE_SIGNING_SETUP.md](AZURE_SIGNING_SETUP.md).

The Windows prebuilt job deliberately remains buildable while signing is
being provisioned: when all three Azure secrets are absent it still builds and,
**off master**, uploads an unsigned Actions artifact, while a partial signing
configuration is a hard failure. On `master` an unsigned pair is not uploaded at
all. That is the fail-closed half, and it matters: `prebuilt-latest` is the prod
install channel, so an absent Azure identity must leave Windows *missing* from
the rolling release — the same graceful degradation `linux-aarch64` already has,
loud at deploy (`publish_prebuilts`) and verify (`SKIP`) time — rather than
quietly publishing unsigned `.exe`s to users. An unsigned Windows pair must not
be treated as release-ready or promoted in Windows-facing UI. Once credentials
exist, signing, exact subject, timestamp and SignTool verification are hard
gates before artifact upload.

`desktop.yml` is deliberately not tolerant that way — a release build of the app
either signs or fails. The buildability it gives up is covered instead by the
`windows-package` job in `.github/workflows/windows.yml`, which does everything
`desktop.yml` does on Windows except sign: icons check, wizard build, desktop
crate tests, the unbundled release build and the NSIS bundle. It asserts its own
output is `NotSigned`, names it `...-setup.UNSIGNED.exe`, and uploads it for
seven days. That installer exists so the Windows handoff matrix can be run
before the signing identity does, and it is never a release artifact:
`publish-desktop.sh` refuses any Windows setup EXE with no Authenticode
certificate table, whatever it is called. Packaging is a full release build,
so it is requested explicitly: dispatch the existing Windows workflow with
`--ref <branch>`, or put `[package]` in a master push commit subject.

The private key is a 32-byte Ed25519 seed stored as one line of unpadded
base64url at
`${SPAWN_RELEASE_SIGNING_KEY:-$HOME/.config/spawn/release-signing.key}` on the
operator Mac. Its mode is `0600`. Custody is deliberately narrow:

- keep the working seed on that one operator Mac;
- keep one backup of the seed in the password manager;
- never put it in this repository, CI, EAS, the production server, a deploy
  log, or a shell command line.

The production public key is
`8nE_rD4eVv8QFuNMbBQ3023vuU7V-OWxRl70ni4WOf0`, key id `e65c013f`. Public keys
are compiled into the daemon as a list so rotation can overlap. To rotate,
add the new public key beside the old one and ship that daemon release in a
manifest signed by the old key. After it is deployed and the fleet has
updated, retire the old key from the list in the following daemon release.
Never remove the old key in the release that first introduces the new one.
If the private seed is lost and the password-manager backup is also gone,
there is no signed recovery path for installed daemons: rotate the key and do
one fleet reinstall wave with the install one-liner.

The native Windows emergency reinstall is:

```powershell
irm https://spawnd.dev/install.ps1 | iex
```

The pipeline form cannot pass switches. The PowerShell equivalent of
`sh -s -- --new-account` is:

```powershell
& ([scriptblock]::Create((irm https://spawnd.dev/install.ps1))) -NewAccount
```

For `cmd.exe`, use a process-scoped execution-policy override:

```bat
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "Invoke-RestMethod 'https://spawnd.dev/install.ps1' | Invoke-Expression"
```

That override applies only to the new PowerShell process. It does not bypass
MachinePolicy/UserPolicy Group Policy, WDAC/AppLocker, or Constrained Language
Mode; use `Invoke-Expression` only with the fixed HTTPS SPAWN D origin.

For an inspect-then-run recovery, download the fixed HTTPS origin, read the
file, then run it under the user's policy:

```powershell
Invoke-WebRequest https://spawnd.dev/install.ps1 -OutFile .\install.ps1
Get-Content .\install.ps1
& .\install.ps1
```

Keep the Unix recovery unchanged:

```bash
curl -fsSL https://spawnd.dev/install.sh | sh
```

`scripts/verify-release.sh https://spawnd.dev` fetches the manifest and
signature through the public origin, verifies them against the public-key list
compiled into the expected daemon source, and proves `release_counter` equals
`git show -s --format=%ct` for the commit the daemon release was built at —
the expected commit, unless the manifest names a commit with the same
`daemon/` tree, the case where a deploy kept the release it already had. It also continues to prove
the server/web identity, daemon tree and served binary hashes, and mobile
identity. A failed signature or counter row is a failed release.

The counter is also the downgrade boundary, and it takes two keys to cross it.
Automatic daemon updates never downgrade. A deliberate operator retry asks
through `POST /api/hosts/{id}/update` with `{"allow_downgrade": true}` — but
asking is not consent. The daemon honours it only when someone with a shell on
that host has also armed the rollback:

```
touch "$SPAWN_CONFIG_DIR/allow-downgrade"     # or ~/.config/spawn/allow-downgrade
```

The arming expires 30 minutes after that file's mtime, so a forgotten one does
not become a standing permission, and re-arming is another `touch`. The reason
for the second key is `docs/TRUST.md`: the control plane is untrusted, and a
server-side boolean would let a compromised one replay an older validly-signed
manifest and roll the fleet back to a known-vulnerable release. The signature
root of trust would still hold — nothing unsigned can be pushed — but rollback
protection is the one guarantee the counter exists to give, so it is not the
server's to waive. Use the override only when the older signed release is the
intended recovery; it does not permit unsigned updates.

**How a daemon hears of a release.** The server offers the active daemon
release in two ways. A daemon that registers is offered it straight away. A
daemon that is already connected is offered a release within about 15 seconds
of that release becoming active, longer when the first read of a new release
hashes its binaries, and then in turn: about two seconds for each host offered
before it, and up to about five seconds for each host before it that is due but
does not answer (the gap and the ping). The server reads the active manifest
every 15 seconds, and when the release changes it pings each connected daemon
that is behind and makes the same offer to each one that answers within two
seconds, one host at a time with two seconds between offers. A daemon that does
not answer is offered nothing, nothing is recorded for it, and its next
registration offers the release. The second way exists because a deploy
restarts the server before it activates the new prebuilt snapshot, so every
daemon registers again while the previous release is still active. Both ways
skip a host that is already on the release, cannot update itself, or failed to
update to this release. The second way also skips a host that is updating.
Registration does not: when a host the server marked updating registers again
on its old build, registration records that update as failed, "restarted on the
previous binary", whether or not any update result arrived. That is how an
update ends when the machine sleeps or loses its network during the download;
the ping covers only an offer sent into a connection that is already dead. The
second way tries such an interrupted update again (issue #170): once the
daemon's connection has stayed registered for sixteen minutes and the host's
last offer is at least an hour old, it pings the daemon and, if the host's row
is still exactly as it read it, clears that failure and makes the same offer.
An earlier attempt on the machine can take about fifteen and a half minutes of
the daemon's awake time (two manifest fetches of up to five minutes each, the
downloads capped at five, two fifteen-second version checks); sixteen minutes
is longer than that. Registration leaves a failed row's update fields alone, so
the failure may have been recorded on any earlier connection, and the first
deploy of this retry also retries every host already stored with that failure
for the active release, once its connection has been up for sixteen minutes
and its last offer is an hour old. The second way retries a host once per
connection, at most once an hour (the hour is read from the host's row, so a
server restart does not shorten it), at most three times per host and daemon
tree while the server runs, one host at a time, and never during a release
pass. Until then the owner's SPAWN D apps show the update as failed; then as
updating, and as current once the new build registers. A retry that still
finds the daemon busy with an earlier attempt leaves "precondition: busy"
stored, which the second way never retries: unless that earlier attempt brings
the new build up, the owner's Try again or the next release clears it. Any
other failure for a release, such as a verify error or a health revert that the
daemon reported in its own words, and an interrupted update that has used its
three retries, are not offered to the host again until its owner chooses Try
again or a newer release is published. Registration's repair of a mismatched
worker pair is the exception to the skips: it is offered whatever the host's
update state. The second way also leaves a host with a mismatched worker pair
to registration, which repairs it, and never retries one. It offers nothing
while the manifest is unreadable, and makes no pass for a release it has
already seen or one with a lower counter than one it has seen; a retry only
repeats, for the active release, an offer already made to that host.
`SPAWN_DAEMON_AUTO_UPDATE=false` stops both ways, except that repair.
`SPAWN_DAEMON_RELEASE_OFFERS=false` stops only the second, its retries
included. `server/CLAUDE.md` ("Daemon release offers") has the details.

### Proving the updater

The repeatable local updater proof has three CI scripts, all run by
`scripts/test-all.sh` after the daemon tests:

- `scripts/test-update-e2e.sh` builds two signed throwaway daemon identities
  and proves automatic and manual update, same-PID exec, worker-backed PTY
  survival, release cleanup, idempotence, request throttling, update
  preconditions, and the downgrade override. Every cell installs the old pair
  the legacy way — a bare pair in `bin/` — and proves the first start adopts
  it into the release store and re-executes from there, that an update
  publishes a new release and repoints only this instance while the legacy
  pair in `bin/` is untouched, and that the release moved off is collected
  only after the new daemon registers. It builds the diagnostics
  variant of both identities too, publishes every manifest with the variant
  beside the release pair, and proves that a release daemon installs the
  release pair, that a diagnostics daemon installs the diagnostics pair and
  refuses a release that lacks one, and that `SPAWND_RELEASE_VARIANT`
  switches either way while an unknown value blocks self-update.
- `scripts/test-update-faults.sh` puts the daemon's complete localhost origin
  behind the standard-library `scripts/fault-proxy.py` and pins download,
  signature, hash, truncation, throttling, and candidate-version failures to
  their reported update stages without corrupting the installed pair.
- `scripts/test-update-probation.sh` runs the daemon under a launchd/systemd-
  shaped supervisor loop, installs a candidate that fails real startup, and
  proves the instance is pointed back at its previous release, the failed
  release is collected, and the failed tree is not pushed again.
- `scripts/test-instance-releases.sh` is the 2026-09-09 incident as a test:
  two account instances under one OS user and one release store. It publishes
  the diagnostics variant as a second account while the first has a live
  session and proves the first daemon's release, executable, pair, and
  session are untouched; that the installer leaves `bin/` alone while a unit
  still names it; that a standard and a diagnostics daemon run side by side;
  that `status` and `doctor` run from the release build describe the
  diagnostics instance as what it is; and that each instance updates on its
  own with the other's release and sessions intact.

Before every release that changes `daemon/`, run the previous/new compatibility
matrix with the commit currently deployed to production supplied explicitly:

```bash
SPAWN_OLD_REF=<deployed-commit> scripts/test-version-skew.sh
```

That ritual creates and removes a detached temporary worktree and prints all
four `{old,new daemon} × {old,new server}` cells after registration and PTY
smoke. The browser half lives in `web/tests/e2e/version-skew.spec.ts`: the
old-web/new-server 4003 cell must show the hard reload countdown without a
reconnect loop, while a soft build mismatch remains snooze-able.

After connection, signalling, keepalive, worker-adoption, ICE, or TURN changes,
run `SPAWN_ALLOW_SUDO=1 scripts/chaos-drills.sh`. The safe SIGSTOP and local
uvicorn-loss cases are scripted; pfctl, Network Link Conditioner, sleep/wake,
and network-interface steps print `MANUAL` markers and their expected
observations. The script never prompts for sudo (`sudo -n` only) and refuses
privileged steps without the explicit environment gate. Toxiproxy and
mitmproxy remain useful optional manual comparators, but neither is a test
dependency: the committed fault proxy uses Python's standard library.

## What a release needs, and what does it

Work out what a release owes before doing any of it. Every rule below is a
question about **which tree changed**, because that is what the identities at
`/api/release` are derived from — not what the change felt like.

| changed | the release owes | who does it |
| --- | --- | --- |
| `daemon/` | signed prebuilts for every target | `prebuilt.yml` builds on a master push; **you** sign the manifest, via `deploy-prod.sh` |
| `desktop/` | a signed, notarized app per platform | `desktop.yml` builds on a master push; **you** sign the payloads and write `latest.json` |
| `mobile/` | an EAS OTA on the matching channel, when the native shell still fits; otherwise a store build for each platform that no longer fits | `deploy-prod.sh`, during the deploy; a store build only ever by a person, via `mobile-store-recovery.yml` |
| `server/`, `web/` | a deploy | `deploy-prod.sh` |
| a protocol name | all of the above, in the order below | see "The wire protocols" |

`scripts/release-plan.sh` is that table executed. Given two commits it reports
which rows are owed, so a pipeline can decide instead of a person remembering:

```bash
scripts/release-plan.sh --from <deployed commit> --to <commit being released>
scripts/release-plan.sh --json          # for a workflow to branch on
scripts/release-plan.sh --no-fingerprint  # offline; mobile_native becomes "unknown"
```

It compares **subtree hashes**, not paths, because a subtree hash is exactly
the identity `/api/release` publishes for that piece — no path glob to get
subtly wrong.

The mobile row is the one worth understanding, because "did `mobile/` change"
is the wrong question. An OTA carries JavaScript and assets, never native code,
and it only reaches installs whose `runtimeVersion` matches — which under this
project's `appVersion` policy means the version in `mobile/app.json`. So the
real question is whether the tree still fits the native shell already on
people's phones, and Expo answers it exactly: `eas fingerprint:compare` against
the last finished production build. Matching fingerprints mean an OTA is
enough. Differing ones mean a store build is owed — and shipping the OTA alone
would either be refused by every install or, worse, hand them JavaScript that
calls native code their shell does not have. Most releases do not need one;
this is how a release knows it is one of the ones that does.

It is asked **per platform**, each against that platform's last finished
production build, because a store build is per platform. The two fingerprints
differ only in platform-specific native inputs: each native module's code and
autolinking for that platform, and that platform's own icon, splash and
service files. Everything else goes into both: the whole app config (its `ios`
and `android` sections alike), config plugin code, `mobile/package.json`
scripts, `mobile/.gitignore`, all of `eas.json` and `patches/`. So only a
native module or asset change can owe one platform alone; a config, `eas.json`
or patch change reads yes on both, and building only one leaves the other at
yes, stopping every later release that changes `mobile/` until it is built.
The plan reports `mobile_native_ios` and `mobile_native_android`
(yes/no/unknown, each with a reason naming the build and, for a yes, the
fingerprint sources that differ); `mobile_native_build` is yes if either is,
else unknown if either is.

It also reports `mobile_runtime`, the runtime version an update of this tree
would carry (from `mobile/app.json`), and `mobile_native_ios_runtime` /
`mobile_native_android_runtime`, the runtime of each platform's last build.
`runtimeVersion` uses the `appVersion` policy, so a runtime is the `expo.version`
in `mobile/app.json` of the commit an update was published from or a build was
made from; read the current value there. Nothing bumps it automatically, so
every build made since the last bump shares one runtime, and every installed
app on a runtime receives every update published for it. See the runtime
warning in "The phone" before building.

The fingerprint hashes the whole evaluated app config, `extra` included, and
`app.config.ts` stamps two values there that are not native: `extra.mobileTree`
(the commit's mobile tree hash, which every change under `mobile/` moves) and
`extra.apiUrl` (from the build profile's `env`). A build hashed both as they
were for its own commit and profile, so the plan evaluates the candidate with
that build's tree stamp and its production profile `env`, and ignores any
`EXPO_PUBLIC_*` inherited from the shell. Comparing with any other values makes
a test or doc change read as a new native shell — which is how, until
2026-11-15, every release touching `mobile/` built and submitted both stores.
A build made from the candidate's own mobile tree matches without asking EAS.
An EAS environment variable added for `production` builds would need the same
treatment, or every comparison reads yes.

What the release does with the answer:

| `mobile_native_build` | the phone OTA | store builds | the release |
| --- | --- | --- | --- |
| `no` | published by `deploy-prod.sh` | none | succeeds |
| `yes` | withheld (`SPAWN_DEPLOY_MOBILE=0`) | none started; the platforms that no longer fit are named | deploys server/web/daemon, then fails at **require the owed store builds** |
| `unknown` | withheld | none | deploys server/web/daemon, then fails at **require the owed store builds** |

A store build is never started by a push. Each one costs EAS build credit and
half an hour per platform, and whether a native change should ship to the
stores at all is a decision, so a person starts it: see "Recover native store
builds after deployment" below. Unknown is never read as either answer: the
update is held back because nothing proved it fits, and no build is started
because nothing proved one is owed. The failing job's summary names the next
step for both cases, with commands pinned to that run's commit and baseline.

After a withheld update, `scripts/verify-release.sh` reports `mobile.tree` as
not matching: u.expo.dev still serves the previous update. That is expected
until an update for this tree is published; a store build alone does not change
what it serves. Hand it off with `--skip-mobile` meanwhile.

Three of those rows say "you", and that is not an omission to be automated
away later. **The offline keys never enter CI** — the Ed25519 daemon release
key and the Tauri updater key both live on the operator Mac, and CI holds only
platform code-signing credentials (Apple notarization, Azure Authenticode).
That split is what stops one compromised CI run from shipping a daemon or an
app to every machine in the fleet. So the automation stops exactly where a
signature starts: CI produces artifacts and evidence, a person with the key
promotes them.

The mobile OTA is the one piece with no offline key, and it is still not a
workflow. It runs inside `deploy-prod.sh` because that is the only place the
*order* can be promised: the server is already up when the bundle is
published, so phones never fetch JavaScript newer than the API it talks to. A
workflow firing on a push to master could not make that promise. It used to be
a printed reminder, which is a step that gets skipped on exactly the release
where it mattered, and fails silently — the two frontends drift while
everything looks fine.

### The master pipeline, and the one decision it puts in front of you

`.github/workflows/release.yml` runs on every push to `master`. It calls
`release-plan.sh` first and gates every job on the answer, so a docs-only push
finishes in seconds and a daemon-only push deploys without touching the phone.
Before any deployment, `acceptance.yml` requires passing iOS simulator, Android
emulator and isolated-canary reports for the exact candidate commit and the
currently published baseline from `/api/release`. It also waits for successful
Linux tests and, when relevant sources changed, Windows checks on that master
commit. Missing, skipped, failed or stale evidence prevents deployment.
Windows runs on every master push, because even a web-only push can include
undeployed daemon changes relative to production. Windows checks for pull
requests remain path-filtered; manual dispatch still enables unsigned packaging.
PR acceptance supplies review evidence; master acceptance runs again for the
commit that will actually ship.

The native jobs build disposable locally signed Release apps containing a test-only
driver around the real app transport and WebViews. A private UDP TURN path
proves actual packet loss and outage. The canary runs baseline holdback,
candidate soak, live update/recovery and failed-start rollback with real
worker-owned sessions. See `docs/DEVICE_CONNECTIONS.md` and
`docs/CONNECTION_CANARY.md` for the assertions and limitations. This gate uses
isolated hosts and simulator/emulator evidence; it does not claim a physical
radio handover test or a selective rollout to production users.

The `release-acceptance` artifact contains `acceptance.json`, the validated
reports used by deployment. Direct deploys require the same artifact through
`--acceptance-evidence FILE` (or `SPAWN_RELEASE_ACCEPTANCE`). Deployment validates
the target commit and the current public baseline before the first SSH call,
then rechecks immediately before executing the staged remote script. A baseline
change to an unrelated release during preparation stops deployment.
`--allow-branch` does not waive acceptance.

If deployment fails after updating services, retry the **same candidate with
the original acceptance.json** and `--resume`. This also accepts the candidate's
clean server identity with either its baseline daemon tree or its candidate
daemon tree. It still rejects any third server commit, unknown daemon tree,
dirty server or incomplete acceptance evidence. Both preflight checks use a
snapshot of the same evidence. The original baseline remains the comparison for
the mobile OTA, even if the remote checkout already advanced, so a failed OTA
is still owed on retry. The public server/daemon identities verify how far that
transition reached; the retry repeats deployment and publication for the same
candidate rather than inferring that all release steps completed.

```bash
scripts/deploy-prod.sh <ssh-host> --resume --acceptance-evidence /path/to/original/acceptance.json
```

A deploy run by hand, this retry included, publishes **no** mobile OTA: the
update goes out only with `SPAWN_DEPLOY_MOBILE=1`. Set it only if the original
release plan for this candidate said `mobile_native_build=no`; the workflow
sets it from that plan. Otherwise the deploy prints the publish command and
that condition, and publishes nothing.

The release workflow passes `--resume` with its own acceptance artifact. Use
**Re-run failed jobs** to retain that run's original plan and evidence. Never
use **Re-run all jobs** on a release that has deployed: it plans again from
production, where its candidate is now the baseline, so it reads the mobile
tree as unchanged, turns green without the withheld update, and leaves nothing
for store recovery to bind to. Starting a fresh workflow recalculates the plan
from production and cannot reconstruct an earlier unfinished mobile release;
use the explicit retry above when the original workflow is unavailable. Resume does not authorize a newer commit:
if master has advanced, select and push an exact-candidate recovery branch and
use the existing explicit `--allow-branch` procedure.

#### Recover native store builds after deployment

This is the only way a store build starts from CI. `release.yml` has no store
build job: when its plan says `mobile_native_build=yes`, the deploy withholds
the OTA and the release fails at **require the owed store builds**, whose
summary names the platforms whose fingerprint no longer matches and the exact
commands below. That job uses an explicit `!cancelled()` condition, so it
reports even when an optional ancestor was skipped or the deploy failed. Build
only the platforms it names, and only if the native change is meant to ship on
the runtime shown there (see the runtime warning in "The phone": a build that
keeps the installed apps' runtime lets the next JavaScript-only release reach
every one of them). A platform left unbuilt stays at yes and stops every later
release that changes `mobile/`.

Dispatch one operation at a time, each after the previous run has finished,
and only while no release run is queued. Recovery shares the `release`
concurrency group, and a newly queued run cancels any run already waiting in
it — a pending master release included.

Once the server/web deployment of that run has succeeded, start from the
original release run, not a freshly calculated release plan:

```bash
gh workflow run mobile-store-recovery.yml --ref master \
  -f release_run=<original-release-run-id> -f operation=inspect
```

The protected workflow checks the completed original master release, its
authenticated plan's `mobile_native_build=yes`, successful deployment and
exact-source CI, and the original native/canary acceptance artifact. Production
must still serve that candidate's clean server and daemon identities, and the
candidate must be an ancestor of the reviewed recovery tools. It checks out the
original app separately. Newer master tooling does not change the app being
built. It shares the `release` concurrency group, so it cannot overlap another
release or recovery operation.

Original plan logs may contain coloured command output. The prerequisite helper
detects GitHub CLI's `--allow-escape-sequences` option and enables it only for
the captured log download; it never prints the raw log or CLI error response.
Only the uncoloured plan JSON is parsed, with the same candidate and native-build
requirements. Older GitHub CLI versions remain supported.

`inspect` reports candidate build and submission IDs and statuses without
credentials, signed download URLs or private logs. Inspect first: an earlier
all-platform command can create an Android build before iOS credential setup
fails, leaving no printed Android URL and no automatic submission. Then choose
one operation per dispatch:

| Operation | Effect |
| --- | --- |
| `inspect-ios-signing` | Validate the app's current certificate/profile against Apple, without mutation |
| `repair-ios-signing` | Repair only the confirmed missing-certificate incident described below |
| `build-ios`, `build-android` | Build the missing platform with frozen credentials and schedule its store submission |
| `submit-ios`, `submit-android` | Submit the explicit `build_id` of an already finished candidate build |

Builds refuse an existing finished or active candidate build. Submissions refuse
an existing successful or active submission. Failed/cancelled attempts remain
visible and can be retried without resetting remote build numbers. Unknown
states fail closed. Scheduling returns before EAS finishes: run `inspect` until
both platform builds **and their store submissions** are `FINISHED`. A finished
submission means delivery to TestFlight or Play internal testing, not approval
for public store release. Inspect failures by their IDs in the Expo dashboard.

The iOS repair is deliberately scoped to SPAWN D's existing Expo project,
`dev.spawnd`, Apple team `9RT4S4TGA3`, profile `2D3KV7W353` and missing
certificate serial `7A832823DD0BC96E0EC0DD073BBB0BB`. It authenticates with the
stored App Store Connect key, prefers a valid existing team certificate, and
creates one only when none is reusable. It creates a separately named profile,
reassigns this app, preserves the original profile, and verifies the resulting
association against Apple. It never revokes a certificate or deletes a profile.
Other incidents, concurrent changes, capacity limits and failed verification
stop the operation. A partial credential assignment requires inspection; it is
not automatically retried. EAS CLI `24.7.0` and Apple SDK `2.2.1` are pinned for
this private API path; changing either requires source review and regression
validation. The non-mutating store inspection remains available if Apple
credential inspection fails.

The script verifies prebuilts before changing services, restarts server/web,
then publishes and verifies the signed daemon manifest. The OTA goes last.
The interval between service restart and manifest publication is one of the
partial states the scoped retry handles.

Prebuilt uploads land in a unique `daemon/target/prebuilt/releases/.staging-*`
directory, including every binary, variant, manifest and detached signature.
`scripts/activate-prebuilt.py` checks the transferred manifest/signature against
the locally signed bytes and verifies every binary through the server's manifest
validator. It then renames the completed directory and atomically replaces the
`daemon/target/prebuilt/current` symlink. The server resolves that pointer once
per request. A failed upload or activation leaves either the complete previous
release or the complete candidate visible, so `--resume` needs no exception for
a missing or corrupt daemon identity. The first publication preserves the old
flat directory as the fallback until the pointer is installed. Previous
generations and abandoned stages are retained for recovery; this script does
not garbage-collect them. Rollback must select a complete compatible generation,
not copy individual binaries across generations.

Connected daemons are offered a release within about 15 seconds of it becoming
active ("How a daemon hears of a release"), which can be before the deploy has
finished checking the public manifest. So if that check fails, connected hosts
may already have tried the update and recorded a failure for that release, and
the server does not offer it to them again by itself. After the fault is
fixed, their owners can retry with Try again in the host's update dialog;
other hosts get the release at their next registration. Restoring an older release makes the
server offer connected daemons nothing, because its counter is lower.

It is **armed**, as of 2026-08-31. What that means, precisely, is worth stating
once rather than rediscovering during an incident.

Everything above says the offline keys never enter CI: the Ed25519 daemon
release key and the Tauri updater key live on the operator's Mac, and that split
is what stops one compromised CI run from shipping a daemon to every machine in
the fleet. A fully automatic master release cannot honour that split, because
publishing prebuilts *means* signing a manifest. So the daemon release key is
now a secret in the `production` environment, and the consequence is exact:

**anything that can run a workflow on `master` can sign a daemon build that
every host installs and runs as a service.** That is a deliberate trade for a
zero-human-step release, not an oversight. Treat the key as CI-exposed: rotate
it on any suspicion, keep the environment's branch policy at `master`, and
remember that the daemon's pinned key list in `release_key.rs` is what makes
rotation possible at all.

The Tauri updater key is **not** in CI, and desktop publication stays with a
person, because `latest.json` is assembled from artifacts someone has looked at.
That job prints exactly what to run.

What is configured, so it can be audited rather than guessed:

| `production` environment | branch policy `master` (custom policy — `protected_branches` matches nothing here) |
| --- | --- |
| `EXPO_TOKEN` | Expo access token, note "github-actions release.yml (spawn) verified". Local runs need none because `~/.expo/state.json` holds a session; CI has no session. |
| `SPAWN_DEPLOY_SSH_KEY` | A dedicated ed25519 deploy key, `github-actions-release@spawn` in the prod `authorized_keys`. Revoke by deleting that line. |
| `SPAWN_DEPLOY_KNOWN_HOSTS` | The pinned prod host key. The workflow never runs `ssh-keyscan`: trusting a host key on first connection is the one thing a production deploy must not do. |
| `SPAWN_RELEASE_SIGNING_KEY` | The offline daemon release key, per the trade above. |
| vars `SPAWN_DEPLOY_HOSTNAME`, `SPAWN_DEPLOY_USER` | The prod host and account. |

The master pipeline has completed production releases. New acceptance stages
must establish their own candidate evidence; earlier successful releases do
not validate a changed workflow or native build.

### Things that will bite you off master

`workflow_dispatch` only sees workflows that exist on the **default branch**.
New branch-only workflows therefore need a pull-request trigger for their first
rehearsal. Dispatch `windows.yml` with `--ref <branch>` for unsigned packaging
evidence from a branch; `[package]` in a master push also requests packaging.

Windows signing is restricted to `master` by the `windows-code-signing`
environment's branch policy, so **a branch build can never be Authenticode
signed**. Anything built from a branch is a rehearsal artifact: fine for a dev
deployment, never a release. `publish-desktop.sh` enforces this independently
by refusing a Windows setup EXE with no certificate table.

`prebuilt.yml` will build on a dispatch from any ref, but its publish job is
master-only on purpose — the rolling `prebuilt-latest` release is the
production install channel. Branch binaries come out as run artifacts, which is
the supported way to stage a dev host.

## The server and the web app go out together

Deployment is over SSH, from a coding agent, using the script in this repo:

```bash
scripts/deploy-prod.sh <ssh-host> --acceptance-evidence /path/to/acceptance.json
```

The script refuses to run when the release would not be what it looks like:

- a dirty checkout or unpushed commits
- a branch other than master (`--allow-branch` to deploy one on purpose)
- absent or invalid connection acceptance evidence, including evidence for a
  different candidate or a baseline that is no longer deployed (except the
  exact candidate's partial deployment explicitly selected with `--resume`)
- an inherited `SPAWN_API_PROXY_TARGET` — the target is baked into the web
  build at build time, and an inherited value is indistinguishable from an
  intended one. Pass `--api-proxy-target URL` when you mean a non-default
  target; the default is prod's `http://127.0.0.1:8001`.
- a `prebuilt-latest` release whose `COMMIT`/`TREE` does not describe the
  daemon tree being deployed (see "The daemon prebuilts" below)
- a daemon tree change when verified prebuilts cannot be published because the
  release is missing, incomplete, stale, or fails checksum verification

And it checks its own work:

- the web build lands in `web/.next.staged` and is swapped into `web/.next` by
  two renames immediately before the restart, so the previous build serves
  untouched through the whole build (including the daemon compile) and the
  visible switch is milliseconds. The displaced build stays at
  `web/.next.prev`; rolling back is one swap back plus a restart.
- the remote script is delivered to a file on the host and executed from it,
  never streamed over ssh stdin — a dropped connection now fails the deploy
  loudly instead of silently ending the script mid-run — and every ssh/scp
  connection carries keepalives so a NAT cannot wedge a quiet phase.
- after the web build and **before any restart**, the proxy target actually
  baked into `.next.staged/routes-manifest.json` is compared against the
  requested one; a mismatch aborts with the previous build still serving
- after the restart, `/healthz` is fetched **through the web app's rewrite**,
  then an anonymous `spawn.alerts.v1` WebSocket must upgrade through the public
  origin and close with the expected 1008 auth policy code. Together they
  exercise the HTTP and WebSocket chains a browser uses. A failure prints the
  rollback command. (`scripts/health-check.sh` on the host's timer walks the
  same paths between deploys.)
- after prebuilt publication, `/api/release` must report the new full server
  commit and the new daemon tree; this proves the manifest became live. The
  daemons that registered again after the restart, while the previous release
  was still active, are offered the new one within about 15 seconds of it
  becoming active (longer while its binaries are first hashed), then about two
  seconds per host offered and up to about five per host that is due but does
  not answer ("How a daemon hears of a release")

The daemon gate compares the target tree to the manifest currently on the host
before any production mutation. `SPAWN_DEPLOY_PREBUILTS=0` is the explicit
emergency override. It prints a loud warning and allows the deploy, but daemons
cannot auto-update to the new tree; affected users must reinstall with:

```bash
curl -fsSL https://spawnd.dev/install.sh | sh
```

Do not use the override merely because CI is slow. Wait for `prebuilt-latest`
whenever possible. If `mobile/` changed between the old production commit and
the new one, deploy also prints the matching `update-mobile-prod.sh` reminder.

The deploy carries code, not secrets. Server configuration lives in the host's
`server/.env` and is set once, by hand: see [EMAIL.md](EMAIL.md) for outbound
mail and [PUSH.md](PUSH.md) for the VAPID key pair that gives browsers
notifications while they are closed. Rotating the VAPID key invalidates every
existing browser subscription, so it is a deliberate act, never a side effect
of a release.

Two of those values are checked rather than trusted. When `SPAWN_PUBLIC_URL`
names anything the internet can reach, `spawn-server` refuses to start while
`SPAWN_JWT_SECRET` is still the default published in this repository, or while
`SPAWN_EMAIL_BACKEND` is `console` (which records mail and sends none, leaving
signup unable to verify an address). It names the variable to fix and exits. A
truncated env file used to boot happily and sign session tokens with a public
secret. Loopback, private and link-local addresses are exempt, so local
development and LAN testing against a phone keep every default they have.

One more value is read rather than set: `SPAWN_DESKTOP_DIR`, the static root
nginx serves at `/desktop/`. It defaults to `/var/www/spawnd/desktop` — the
same directory `scripts/publish-desktop.sh` uploads to under the same variable
name — and the server looks in it before advertising a desktop version. The
primary Apple-silicon DMG gates the block, and its platform list is narrowed to
the non-empty Apple DMGs and Windows setup EXE actually present. A deploy that
lands before the publish therefore keeps advertising the previously published
build — the version the directory's own `latest.json` names, with a null tree
since the old build's tree is unknowable from disk — rather than pointing the
download button at a 404. Only with no readable `latest.json`, or one whose
images are also gone, does it say nothing about the desktop app. If the directory does not exist at
all the server cannot check, so it fails open with all expected platforms and
logs an error naming this variable; a download that vanishes silently would be
the harder failure to notice.

## The phone

The installed app keeps running whatever JavaScript it was built with, so a
release that stops at the deploy leaves the two frontends on different versions
of the same feature. `deploy-prod.sh` therefore publishes the matching update
itself, last, when `mobile/` changed, through the script below — but only with
`SPAWN_DEPLOY_MOBILE=1`, which the release workflow sets when its plan proved
the native shell still fits (`mobile_native_build=no`). Unset, as in any
deploy run by hand, it prints the command and that condition instead. Run it
by hand only after that question has been answered no for the commit you
publish, as in release checklist step 7: in a clean clone or worktree,
`git fetch origin && git checkout -B master <deployed commit>`, `npm ci` in
`mobile/` (the fingerprint finds native modules through `node_modules`), the
plan, then the script from that same checkout. The script publishes the
checked-out master's tree and passes its unpushed-commit check because that
commit is on `origin/master`, so this publishes exactly the deployed commit
even when `origin/master` has moved on. Never publish from another master,
stale or newer:

```bash
scripts/update-mobile-prod.sh -m "<same summary as the deploy>"
```

For a bad OTA, the operator kill switches are:

```bash
eas update:rollback
eas update:revert-update-rollout
```

The first publishes a rollback directive; the second backs out an in-progress
percentage rollout. Use the one matching how the update was published, then
verify the production manifest again. Separately, `expo-updates` has client
error recovery: an update that crashes during startup can fall back through an
emergency launch (`isEmergencyLaunch` / `emergencyLaunchReason`). That safety
net is not a substitute for issuing the rollback promptly.

Never run `eas update` by hand for production. The `env` blocks in
`eas.json` apply to `eas build` profiles only — `eas update` re-evaluates
`app.config.ts` with the caller's shell environment, so a bare invocation
from a shell without `EXPO_PUBLIC_API_URL` publishes a bundle with no API URL
baked in, and every installed app falls back to `http://localhost:3000` and
breaks at sign-in. (This happened on 2026-08-24.) The script bakes the URL and
`EXPO_PUBLIC_SPAWN_MOBILE_TREE="$(git rev-parse HEAD:mobile)"`, refuses a
disagreeing inherited API URL, and proves the evaluated config carries both
`extra.apiUrl` and `extra.mobileTree` before publishing. It then fetches the
manifest served by `u.expo.dev` with the same headers the app uses and proves
`extra.expoClient.extra.mobileTree` and the API URL survived publication. Its
guards are pinned by `server/tests/test_update_mobile_script.py`.

Over-the-air updates carry JavaScript and assets, and they reach installed
builds within a launch or two. They cannot carry native changes. Anything that
alters the native layer needs a real build instead:

- a new dependency with native code, or a config plugin
- entitlements, capabilities, permissions, or `Info.plist` keys
- app icons, the splash screen, the bundle identifier, the display name
- bumping `version` in `app.json` — `runtimeVersion` follows `appVersion`, so a
  version bump orphans every install from further updates until they rebuild

A real build is always started by a person, one platform at a time, and only
for a platform whose fingerprint no longer matches its last production build:
`release.yml` never starts one (see "The master pipeline" above). After a
release that stopped at **require the owed store builds**, use
`mobile-store-recovery.yml` with that run. Without such a run (for example
after an `unknown` that you answered yes by hand), build from a clean checkout
of the commit the release deployed:

```bash
cd mobile && EXPO_NO_CAPABILITY_SYNC=1 \
  eas build -p ios -e production --non-interactive --auto-submit
```

**The runtime warning.** `runtimeVersion` uses the `appVersion` policy: a
build's runtime is the `expo.version` in `mobile/app.json` at the commit it was
built from, and nothing bumps it automatically, so every build made since the
last bump shares one runtime. Read the current value in `mobile/app.json`; the
plan prints it as `mobile_runtime` and each last build's as
`mobile_native_ios_runtime` / `mobile_native_android_runtime`. Every installed
app on a runtime receives every update published for it. Store builds go to
TestFlight and Play internal testing, not to the public, and the plan compares
only against the newest production build of each platform. So: a native module
is added along with JavaScript that uses it; the release says yes; both
platforms are built without a version bump, on the runtime the installed apps
already have. The next release that changes only JavaScript matches those new
builds, reads no, and publishes an update to every app on that runtime — the
public ones without the module included — and they crash at launch. If the new
JavaScript cannot run on the app people already have, do not build from that
release: bump `expo.version` in `mobile/app.json` first and build from the
release of that commit, which gives the new shell its own runtime. The plan
reports `mobile_runtime` and each build's runtime, and the stop summary says
which case applies.

Credentials live on EAS — distribution certificate, provisioning profile, APNs
key, and the App Store Connect key for submissions — so this needs no Apple
login and runs unattended.

`EXPO_NO_CAPABILITY_SYNC=1` is required until Associated Domains is either used
in the entitlements or removed from the App ID: Apple's API rejects EAS's
attempt to switch it off, and it should stay on for universal links.

## The desktop app

The desktop companion is piece five of a SPAWN D release. It ships independently
from the daemon it supervises: the app follows the vendor-owned Tauri updater
channel, while the daemon continues to update from the server the user chose.
Stable builds read `https://spawnd.dev/desktop/latest.json`; builds made with the
beta configuration read `https://spawnd.dev/desktop/beta/latest.json`. A
self-hosted server never becomes an app-update authority.

`.github/workflows/desktop.yml` is manual-only. It builds, Developer ID signs and
notarizes the Apple-silicon and Intel apps and DMGs, and builds and Authenticode
signs the x86-64 Windows app and NSIS installer. The Mac artifacts are the
notarized DMGs plus `.app.tar.gz` updater payloads. The Windows artifact is the
canonical `SPAWN-D_<version>_windows-x86_64-setup.exe`; the same EXE is both the
public download and updater payload. The workflow produces no MSI.

A release build leaves `SPAWN_DESKTOP_SERVER_ORIGIN` unset, which is what makes
it point at `https://spawnd.dev` and what keeps it on the vendor's signed app
channel. A build that sets it — one made for a dev deployment — defaults to
that server instead **and takes its updates from that server too**, never from
production, so it can never quietly replace itself with the production app.
Setting it during a release is therefore a way to ship an app that talks to the
wrong fleet and updates from it; leave it alone unless that is the point
(`desktop/CLAUDE.md`).

### Serving a deployment's own app channel

A deployment that hands out desktop apps should serve the channel those apps
read, or they never hear about a fix. The layout is the vendor's, under that
deployment's `/desktop/`:

- `SPAWN-D_<version>_<platform>.app.tar.gz` — the macOS updater payload, made
  with `COPYFILE_DISABLE=1 tar -czf … -C bundle/macos "SPAWN D.app"`. The DMG
  is the *download*; the tarball is the *update*, and both must be published.
- `SPAWN-D_<version>_windows-x86_64-setup.exe` — on Windows one file is both.
- `latest.json` — `{version, notes, pub_date, platforms{<platform>{signature,
  url}}}`, where `signature` is the contents of the payload's `.sig` and `url`
  is absolute, on that deployment's origin.

Every payload is signed with the offline updater key
(`npx tauri signer sign -f ~/.tauri/spawn-desktop.key <payload>`, password in
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, never on argv). The app verifies against
the pubkey compiled into `tauri.conf.json`, which is the same on every channel,
so a dev channel is a different audience rather than a lower bar: an
unsigned or wrongly-signed payload is refused there exactly as in production.

Write `latest.json` last. A payload with no manifest entry is invisible, which
is safe; a manifest naming a payload that is not there yet is an update every
app will try and fail to take.

The Apple credentials are
`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`,
`APPLE_API_PRIVATE_KEY`, `APPLE_API_KEY`, and `APPLE_API_ISSUER`. The workflow
uses GitHub OIDC for Azure Key Vault with secrets `AZURE_CLIENT_ID`,
`AZURE_TENANT_ID`, and `AZURE_SUBSCRIPTION_ID`, plus environment variables
`AZURE_KEY_VAULT_URL`, `AZURE_KEY_VAULT_CERTIFICATE`, and
`CODE_SIGN_TIMESTAMP_URL`, plus the complete expected certificate subject
`WINDOWS_SIGNING_SUBJECT`. It signs and RFC 3161 timestamps the inner
`spawn-desktop.exe`, bundles that exact file with per-user NSIS, then signs and
timestamps the final setup EXE. The workflow does not publish a release and it
never receives `SPAWN_DESKTOP_UPDATER_KEY`.

`workflow_dispatch` only lists workflows that exist on the default branch, so
until `desktop.yml` has been merged the run has to be made locally with the
same inputs: a clean worktree at the release commit, the six credentials in
the environment (`APPLE_API_KEY_PATH` pointing at the `.p8` on disk, the
rustup toolchain's `bin` first on `PATH` where Homebrew's Rust shadows it),
then in `desktop/`, for `aarch64-apple-darwin` and `x86_64-apple-darwin`:
`npx tauri build --config src-tauri/tauri.ci.conf.json --target <triple>`,
`xcrun notarytool submit --wait` and `xcrun stapler staple` on the DMG (Tauri
signs it but does not notarize it), and
`COPYFILE_DISABLE=1 tar -czf SPAWN-D_<version>_<platform>.app.tar.gz -C <bundle>/macos "SPAWN D.app"`.
Windows release artifacts must come from the `windows-latest` workflow job so
both Authenticode signatures and their timestamps are proved on Windows. Then
continue from step 1 below. Note that `spctl --assess` reports a
notarized, stapled build as "rejected" on some Macs; `syspolicy_check
distribution` and `xcrun stapler validate` are the checks to trust.

Updater promotion is deliberately local and offline:

1. Download every workflow artifact this release has — the two Mac ones
   always, the Windows one once Windows has launched — and verify their
   checksums, versions, both Mac code signatures/notarization tickets, and,
   when present, the Windows Authenticode evidence for both the inner app and
   outer setup EXE. On Windows,
   `Get-AuthenticodeSignature` must report `Valid` and a timestamp certificate
   for each signed file. Never alter or Authenticode-sign the setup EXE after
   this point.
2. With the updater private key exposed only through
   `SPAWN_DESKTOP_UPDATER_KEY`, create the three detached Tauri signatures:

   ```bash
   cargo tauri signer sign -f "$SPAWN_DESKTOP_UPDATER_KEY" SPAWN-D_<version>_darwin-aarch64.app.tar.gz
   cargo tauri signer sign -f "$SPAWN_DESKTOP_UPDATER_KEY" SPAWN-D_<version>_darwin-x86_64.app.tar.gz
   cargo tauri signer sign -f "$SPAWN_DESKTOP_UPDATER_KEY" SPAWN-D_<version>_windows-x86_64-setup.exe
   ```

   The resulting `.sig` files stay local; their text is embedded in the
   manifest. The Windows Tauri signature must cover the already Authenticode-
   signed, canonically named EXE.
3. Assemble `latest.json` locally with the exact app version, release notes,
   publication time and exactly `darwin-aarch64`, `darwin-x86_64`, and
   `windows-x86_64` URL-and-signature entries. Mac updater URLs end in
   `.app.tar.gz`; the Windows updater URL is the canonical `-setup.exe`. Do the
   same under `desktop/beta/` for a beta.
4. Publish with `scripts/publish-desktop.sh <ssh-host> <artifact-dir>`. It
   refuses the set unless `latest.json` names the committed version and both
   Mac platforms plus Windows, every URL points at the payload beside it under
   this origin's `/desktop/` tree, and every signature verifies against
   `desktop/updater.pubkey`; then it uploads the payloads and DMGs first and
   the manifest last, through a rename, and reads every URL back. Set
   `SPAWN_DESKTOP_CHANNEL=beta` to publish under `desktop/beta/`. Never
   assemble or sign this manifest in CI.

The static origin behind those URLs is nginx, not the server or Next: the
`location /desktop/` block in `infra/nginx-spawnd.conf.example` serves
`/var/www/spawnd/desktop/` directly (`SPAWN_DESKTOP_DIR` for the script), so
the updater and the download page never depend on the app being up. It holds
the DMGs the download page links to (`SPAWN-D_<version>_<platform>.dmg`), the
`.app.tar.gz` updater payloads, the one Windows setup EXE, and `latest.json`.
Detached `.sig` files are not public objects.

Publish before deploying a commit whose `desktop/` tree is new. `GET
/api/release` checks `/var/www/spawnd/desktop/` on every request: it withholds
the whole desktop block until the non-empty Apple-silicon DMG exists, and then
lists only the non-empty Intel DMG and canonical Windows setup EXE that are
also present. When the directory itself is absent it deliberately fails open
with all expected platforms and logs loudly, because a silently vanished
download surface would hide the broken mount. Publish every platform this
release claims before deploying, so each advertised link resolves immediately.

Until Windows launches, a release is the Mac pair alone, and that is a complete
release rather than a degraded one: `publish-desktop.sh` requires the two Mac
platforms and treats Windows as optional, `/api/release` advertises only what is
mounted, and both frontends read that and say Windows is coming soon. What is
still refused is a half-published platform — name one of a platform's files and
all of them must be present, signed, and in the manifest. The day Windows
launches it moves into `REQUIRED_PLATFORMS` in that script and into
`PREBUILT_REQUIRED_TARGETS` in `scripts/release-lib.sh`, and its absence becomes
a release blocker again.

The updater public key is committed in `desktop/updater.pubkey` and baked into
`desktop/src-tauri/tauri.conf.json`. The private key stays on the release
operator's Mac, outside this repository, with one protected password-manager
backup. Never place it in GitHub Actions, the production server, a deploy log or
a shell command line. Losing the private key and its backup strands every
installed desktop app on its current trust root; there is no in-band recovery,
so those users must install a newly signed app manually.

The desktop content identity is the version in
`desktop/src-tauri/tauri.conf.json` plus `git rev-parse <ref>:desktop`.
Production exposes it from `GET /api/release` only when known and clean:

```json
{
  "desktop": {
    "version": "0.1.0",
    "tree": "40hex desktop tree",
    "platforms": ["darwin-aarch64", "darwin-x86_64"]
  }
}
```

Unknown or dirty desktop identities are `null`, as for the other release
pieces. `scripts/verify-release.sh` compares this block, the served
`/desktop/latest.json`, every served updater artifact the release claims and
their Tauri signatures against the public key committed at the selected ref. It
requires the Mac pair and reports an unclaimed Windows as a skip rather than a
failure. Authenticode
chain/SmartScreen validation remains a Windows CI and release-QA check; the
Unix verifier proves byte identity and the offline updater trust root. Use
`--skip-desktop` only
when intentionally verifying a release that predates the app or an environment
where the static desktop origin is unavailable.

## The macOS consent dialogs

People judge SPAWN D by the permission dialogs it causes, so it is worth being
exact about which of them a release removes and which are simply what the
daemon is. Two different systems produce them and they have nothing to do with
each other.

**Gatekeeper — the two trips to Privacy & Security are a local-build artifact.**
An unnotarized app is refused on first launch with no button but "Move to Bin",
and clearing it means System Settings → Privacy & Security → Open Anyway. It
happens *twice* for a locally built DMG because Gatekeeper judges the disk image
and the app separately: once when the image is opened, once for the copy dragged
to `/Applications`, which inherits `com.apple.quarantine` from the browser that
downloaded it. Neither survives a real release — `desktop.yml` Developer ID
signs and notarizes the app *and* staples the DMG, and a stapled DMG opens with
no dialog at all while the app gets the ordinary one-click "downloaded from the
Internet" confirmation every Mac app gets. To confirm a build is clean, use
`syspolicy_check distribution "<app>"` and `xcrun stapler validate`, not
`spctl --assess`, which reports "rejected" for good builds on some Macs. Nothing
in the product can remove these locally: a browser quarantines what it
downloads, and a local build has no notarization to answer with.

**Keychain — gone, and it was most of the noise.** The app used to keep its
session token and device seed in the macOS keychain, and a keychain item's ACL
names the code signature that created it. When that signature stops matching —
a development rebuild, or a build signed differently from the one that first
stored the item — macOS asks on *every read*, and the app read the token on
every authenticated request: six dialogs in fourteen seconds during one
possession, all for the same two items. Those secrets now live in a mode-0600
`credentials.json` in the app's Application Support directory
(`desktop/src-tauri/src/storage.rs`), handled by `spawnd::secret_file`, and the
app never asks for the keychain again. The trade-off is argued in that module's
comment; the short version is that the daemon's more powerful credentials
already live in such a file, so the keychain was a stronger door on the lesser
prize, and the dialog cost more trust than it bought.

Two things a release needs to know. **The migration runs once** and its cost
depends on the signature: notarized app reading items a notarized app wrote is
silent, so an ordinary upgrade asks nothing; a signature that changed since the
item was written gets up to two dialogs, once, and never again.

That an ordinary upgrade is silent is a property of the ACL, not an assumption.
macOS records the requirement as `identifier "dev.spawnd.desktop" and anchor
apple generic and certificate leaf[subject.OU] = "9RT4S4TGA3"` — scoped to the
**team**, not to one certificate, so renewing or replacing the Developer ID cert
within team `9RT4S4TGA3` (Dreamhome AI Limited, the identity
`APPLE_SIGNING_IDENTITY` names) keeps satisfying it. The one change that would
put an unexplained keychain dialog in front of every existing user is signing a
release under a **different Apple team**; if that is ever on the table, expect
it and say so in the release notes. **Items for
origins and accounts an install no longer uses stay behind** — `keyring`
addresses an item by name and cannot enumerate — and they are inert because
nothing reads the keychain any more. `security delete-generic-password -s spawn`
(repeat until it reports nothing) clears them if you want a clean machine.

**TCC — inherent, but it should be asked once and in our own words.** The daemon
reads the home directory, so macOS gates Desktop, Documents and Downloads, and
it attributes the request to the *responsible* process. That is `spawnd`, even
when the thing reading the folder was an agent the person started in a session:
in the field every consent dialog on the machine named `spawnd`, including ones
for the photo and music libraries that nothing in the daemon ever sets out to
read. No release removes these. What a release controls is what they say:

- `daemon/Info.plist` is linked into both binaries' `__TEXT,__info_plist`
  section by `build.rs`, and carries `CFBundleName` plus one
  `NS*UsageDescription` per gated location. Those strings are the second line of
  the dialog, printed verbatim.
- **They only take effect if the binary is re-signed.** The signature the linker
  applies by itself seals nothing it did not write, and `codesign -dv` on such a
  binary reports `Info.plist=not bound`. `prebuilt.yml` therefore re-signs all
  four darwin binaries and fails the build unless `codesign -dv` afterwards
  reports both `Identifier=dev.spawnd.daemon` and `Info.plist entries=`.
- On first registration after possession the daemon asks for Desktop, Documents
  and Downloads in that order and records the answers, so it never asks twice.
  It asks only behind the desktop app's consent screen: the app leaves a request
  marker, the daemon waits up to two minutes for the answer, and with no marker
  it primes nothing — an `install.sh` or SSH possession keeps ordinary lazy
  prompts and is never auto-refused. The markers and the report share one
  `<config>/spawn/` directory because TCC grants the binary once, whoever it is
  running for. `SPAWND_NO_PERMISSION_PRIME=1` turns it off. See
  `daemon/src/permissions.rs`.

**Making a grant survive a self-update** needs a Developer ID. TCC keys a grant
on the signing identity, and an ad-hoc identity is a hash of the binary, so it
changes with every release and every folder is asked for again. Setting the
repository variable `SIGN_DAEMON_WITH_DEVELOPER_ID` to `true` makes
`prebuilt.yml` sign with the certificate `desktop.yml` already holds. Turning it
on is a one-time cost paid by every existing host — their ad-hoc-keyed grants do
not transfer, so each is asked once more — and it should be done deliberately,
with a release, rather than discovered. Verify afterwards with `codesign -dv
--verbose=4` on a downloaded binary: `Authority=Developer ID Application: …`
and `TeamIdentifier` set rather than `adhoc`.

## The daemon prebuilts

Installers download daemon binaries from the production server, and the server
hands out whatever `deploy-prod.sh` last published to it from the rolling
`prebuilt-latest` GitHub release. Normally CI
(`.github/workflows/prebuilt.yml`) rebuilds that release on every daemon
change to master, the deploy verifies the release's `COMMIT` still matches the
daemon tree being deployed and its `TREE` is exactly
`git rev-parse <deployed-ref>:daemon`, and nothing more is needed.

The release has five public targets:

| Public target | Rust triple |
| --- | --- |
| `darwin-aarch64` | `aarch64-apple-darwin` |
| `darwin-x86_64` | `x86_64-apple-darwin` |
| `linux-aarch64` | `aarch64-unknown-linux-gnu` |
| `linux-x86_64` | `x86_64-unknown-linux-gnu` |
| `windows-x86_64` | `x86_64-pc-windows-msvc` |

Unix filenames remain extensionless. The Windows release assets and
`SHA256SUMS` entries are exactly
`spawnd-x86_64-pc-windows-msvc.exe` and
`spawn-worker-x86_64-pc-windows-msvc.exe`; their canonical server files are
`prebuilt/windows-x86_64/spawnd.exe` and `spawn-worker.exe`. The HTTP API paths
remain logical and extensionless at `/api/install/spawnd/windows-x86_64` and
`/api/install/spawn-worker/windows-x86_64`, with `.exe` in each response's
download filename. Windows will be required once it launches; unlike the
existing best-effort Linux
ARM target, a missing half of its pair blocks release preparation.

Signing and hashing order is immutable: stage both Windows PEs, Authenticode-
sign and timestamp both, verify the exact publisher and timestamp with
`Get-AuthenticodeSignature` and SignTool, then construct `SHA256SUMS`. Only
after all five pairs are staged does the operator render and sign the offline
Ed25519 manifest. Never modify a PE after Authenticode signing or construct the
manifest from pre-signing hashes.

When GitHub-hosted CI cannot run (unavailable capacity or a broken runner), the release goes stale and
the deploy will refuse — correctly. Refresh it by hand from the **pushed**
master commit. Build Darwin and Linux as before:

```bash
cd daemon
# darwin, on an Apple-silicon Mac (x86_64 target via rustup)
cargo build --release --locked --bin spawnd --bin spawn-worker
cargo build --release --locked --target x86_64-apple-darwin --bin spawnd --bin spawn-worker
# linux, via Docker. ubuntu:22.04 because that is what CI builds on, and the
# floor has to be the same either way — see "The Linux compatibility floor".
linux_build='apt-get update -qq && apt-get install -y -qq curl build-essential git >/dev/null \
  && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable \
  && . "$HOME/.cargo/env" && git config --global --add safe.directory /src \
  && cd /src/daemon && cargo build --release --locked --bin spawnd --bin spawn-worker'
docker run --rm --platform linux/arm64 -v "$(git rev-parse --show-toplevel)":/src \
  -e CARGO_TARGET_DIR=/src/daemon/target-jammy/arm64 ubuntu:22.04 \
  bash -c "$linux_build"
docker run --rm --platform linux/amd64 -v "$(git rev-parse --show-toplevel)":/src \
  -e CARGO_TARGET_DIR=/src/daemon/target-jammy/amd64 ubuntu:22.04 \
  bash -c "$linux_build"
```

### Where a host keeps its releases

Installing used to mean two files, `~/.local/bin/spawnd` and `spawn-worker`
(`%LOCALAPPDATA%\spawn\bin` on Windows), and every instance's service unit
named them. Every path that put a pair there — `install.sh`, `install.ps1`,
`cargo install`, the self-updater's swap — replaced them under every daemon
on the machine, and a daemon resolves its worker beside its own executable
on every session it opens. On 2026-09-09 a second account's install replaced
dream's diagnostics pair with the standard one: the running daemon kept its
image, its next worker came from the new files, and it refused every new
session as `worker_mismatch`. The self-updater's `.prev` backups and
`spawnd.updating` marker sat beside the shared pair too, so one instance's
update could block another's and another instance's restart counted as a
failed attempt against it.

A host now keeps releases the way a package manager would:

```text
<root>/                          ~/.local on Unix; %LOCALAPPDATA%\spawn on Windows
  bin/spawnd                     the command on PATH: a link into the store
  lib/spawn/releases/<version>-<hash>/     one pair, written once, never modified
  lib/spawn/instances/<tag>/current        each instance's pointer (Unix symlink)
  lib/spawn/instances/<tag>/spawnd.updating  the instance's update on trial
```

- **Installers publish.** `install.sh` downloads the pair into scratch,
  verifies it against the manifest pins as before, and runs
  `spawnd __publish-release --install-root <root>` from there; the daemon
  probes both `--version`s, refuses a pair that disagrees, and renames a
  staging directory into `releases/`. The shell never writes into `bin/`.
  `bin/spawnd` becomes a link to the release — unless a daemon on the machine
  still starts from a regular-file pair there, in which case it is left as it
  is and follows when that daemon restarts. `install.ps1` does the same and
  no longer stops every instance's daemon to free a file for renaming.
- **`possess` and `update` select.** A fresh instance is pointed at the
  release the possessing command runs; its unit's `ExecStart` is the constant
  path `instances/<tag>/current/spawnd`, so the unit is written once. An
  existing instance keeps its variant when possession activates a newer
  installer: a standard installer fetches the signed diagnostics pair for a
  diagnostics instance. The old live daemon is never published into the store.
  A newer selected release is retained when possession runs from an older CLI.
  An update publishes the signed pair as a new release and repoints one
  instance; the daemon re-executes from the new release with the same PID.
  Two instances updating to the same release publish it once between them.
- **A failed update is undone by pointing back.** The previous release stays
  on disk through probation. Two failed starts or five minutes without
  registration repoint the instance at it and report the health failure.
- **Migration starts with a store-aware build.** `possess` selects and starts
  the new installer build, preserving credentials and the instance's variant.
  Publishing leaves a live legacy pair untouched even when its heartbeat
  predates executable-path metadata. A store-aware daemon launched from a shared
  pair can adopt that exact pair into the store as a release, point its
  instance at it, rewrite its unit for the constant path, and on Unix
  re-execute from the store before it connects. Sessions, credentials, the
  host identity, and browser trust are untouched: workers live outside the
  daemon and are re-adopted, and everything else is in the config directory,
  which gains one record (`install.json`) naming the install root. A macOS
  plist is rewritten but launchd keeps its loaded definition until the next
  `possess` boots the agent in and out; the daemon it launches meanwhile
  redirects itself. On Windows, where a symlink needs a privilege, an
  instance's pointer is a hard-linked pair under `instances\<tag>\` swapped
  only by its own update; a daemon still registered on `bin\spawnd.exe`
  records its selection at startup and is re-registered by the next
  `possess` or `update` from a shell, and blocks its own self-update with
  `legacy_launch` until then.
- **Collection.** Releases nothing points at — no instance, no probation
  marker, not the command on PATH, no live heartbeat, not the running
  process — are removed after a healthy registration and after `spawnd
  update`, `exorcise`, and `reset`, never within fifteen minutes of being
  published.
- **What `status` and `doctor` say.** Both describe the instance: the
  version and executable its live daemon recorded, whether that daemon's
  worker matches (its own verdict, and on Linux whether `/proc/<pid>/exe`
  says the file was replaced under it), the release it is pointed at, and
  what the service manager will actually start. The command's own build is
  shown once, as `cli_version`. The 2026-09-09 state — a diagnostics daemon
  refusing sessions while a standard `spawnd status` said "up to date" — now
  reads `pair MISMATCH — new sessions are refused; restart: spawnd reconnect`
  and `doctor` fails the `worker binary` check with the same remedy.

Two variants under one OS user are two instances with two pointers; see "The
diagnostics variant".

### The Linux compatibility floor

**glibc 2.35 — Ubuntu 22.04.** Hosts older than that get no prebuilt and fall
back to a source install. `.github/workflows/prebuilt.yml` uses the standard
`ubuntu-22.04` and `ubuntu-22.04-arm` runners for native builds on that base.
The manual recipe uses the same base when hosted capacity is unavailable.

Do not build the Linux binaries on an older base to "support more hosts". It
works, and that is the problem: the hand-built release quietly admits hosts
CI does not, they install and update happily, and the next ordinary CI build
takes their prebuilt away again with nothing in the failure to explain why.
Changing the floor requires updating the workflow runner labels, manual recipe
and this section together.

Build Windows on a real x86_64 Windows 11 or Server machine with Visual Studio
Build Tools' “Desktop development with C++” workload and stable Rust MSVC:

```powershell
rustup target add x86_64-pc-windows-msvc
Set-Location daemon
cargo check --locked --target x86_64-pc-windows-msvc --bin spawnd --bin spawn-worker
cargo clippy --locked --target x86_64-pc-windows-msvc --all-targets -- -D warnings
cargo test --locked --target x86_64-pc-windows-msvc
cargo build --release --locked --target x86_64-pc-windows-msvc --bin spawnd --bin spawn-worker
```

Stage the two exact `.exe` asset names, sign them with the Key Vault
certificate, and run the same subject, timestamp, SignTool,
hash, and `scripts/smoke-install-prebuilt.ps1` gates as CI. There is no
project-supported Docker or Wine substitute for native Windows runtime,
locking, service and installer validation. `cargo-xwin` is an emergency
compilation aid only; its output must still pass through a real Windows signing
and validation host before publication.

When only GitHub runner capacity is unavailable and Key Vault itself is
healthy, sign on that Windows host with the same tool CI uses:

```powershell
winget install -e --id Microsoft.AzureCLI
dotnet tool install --global AzureSignTool --version 7.0.1

# An identity holding Key Vault Certificate User on the certificate and
# Key Vault Crypto User on its key. AzureSignTool's -kvm resolves the ambient
# Azure credential, which after this is the signed-in CLI account.
az login

foreach ($file in @(
  '.\spawnd-x86_64-pc-windows-msvc.exe',
  '.\spawn-worker-x86_64-pc-windows-msvc.exe'
)) {
  azuresigntool sign `
    -kvu https://kv-dreamhome-prod.vault.azure.net/ `
    -kvm `
    -kvc dreamhomeai-code-signing `
    -fd sha256 `
    -tr http://timestamp.digicert.com `
    -td sha256 `
    $file
  if ($LASTEXITCODE -ne 0) { throw "AzureSignTool failed for $file" }
}
```

Then run the configured-subject/timestamp verifier and the smoke before
uploading. If Key Vault itself is unavailable, wait for it — never an ad-hoc or
self-signed production certificate, and never a second certificate obtained in
a hurry.

The diagnostics variant is part of the same release: the same container
image, the same checkout and the same target directory as the amd64 release
pair, one more build. The pair lands beside the release profile's, and is
staged into `out/` with the other binaries under the variant asset names:

```bash
diagnostics_build="${linux_build/cargo build --release --locked/cargo build --profile diagnostics --features diagnostics --locked}"
docker run --rm --platform linux/amd64 -v "$(git rev-parse --show-toplevel)":/src \
  -e CARGO_TARGET_DIR=/src/daemon/target-jammy/amd64 ubuntu:22.04 \
  bash -c "$diagnostics_build"
cp daemon/target-jammy/amd64/diagnostics/spawnd       out/spawnd-x86_64-unknown-linux-gnu.diagnostics
cp daemon/target-jammy/amd64/diagnostics/spawn-worker out/spawn-worker-x86_64-unknown-linux-gnu.diagnostics
```

Then assemble the assets the way the workflow's single publish job does — the
five `spawnd-<triple>[.exe]` plus five `spawn-worker-<triple>[.exe]` binaries,
the `.diagnostics` pair for `linux-x86_64`,
`SHA256SUMS`, `COMMIT`, `TREE`, and `VERSION`. From the repository root, after
placing the already-signed binaries in `out/`:

```bash
(cd out && sha256sum $(ls spawnd-* spawn-worker-* | sort) > SHA256SUMS)
git rev-parse HEAD > out/COMMIT
git rev-parse HEAD:daemon > out/TREE
# Run any staged binary compatible with this machine; on Apple silicon:
chmod +x out/spawnd-aarch64-apple-darwin
out/spawnd-aarch64-apple-darwin --version | awk '{print $2}' > out/VERSION
```

Inspect all four identity files, then recreate the rolling release:

```bash
gh release delete prebuilt-latest --repo levy-street/spawn --yes --cleanup-tag
gh release create prebuilt-latest out/* --repo levy-street/spawn \
  --target "<master sha>" --title "Prebuilt daemon (rolling)" \
  --notes "Built from <master sha>. Consumed by deploy-prod.sh; not for manual download." \
  --prerelease
```

`spawnd --version` prints `0.1.0+g<commit>`, so a running daemon can always be
matched to its source. `deploy-prod.sh` converts these release files into the
host manifest, installs Windows payloads on the Linux API host as mode `0644`,
signs the manifest locally, and refuses to publish a partial required Windows
pair, a release missing the required diagnostics pair for `linux-x86_64`, or
anything at all without the readable release-signing key. For a focused
diagnostic, compare the served signature and bytes with the rolling release:

```bash
scripts/verify-prebuilts.sh https://spawnd.dev
```

### The diagnostics variant

**What it is.** The same daemon tree, built with `--features diagnostics`
under the `diagnostics` cargo profile: release codegen with symbols kept, so
a panic carries a readable backtrace; debug logging on by default
(`spawnd=debug`, nothing to set); every attach failure attributed at warning
level; a watchdog that names who holds a session's control transaction and
for how long; the attach and bootstrap exchange logged at debug; and, only
when `SPAWND_DIAG_REPLAY_DUMP_DIR` is set, the exact replay bytes each viewer
was sent written to that directory. Its version is the release version plus
`.diagnostics` — `0.1.0+g<commit>.diagnostics` — so `spawnd status`, the
register frame and the host list never leave it ambiguous which build is
running. It exists because the 2026-09-05 chunk-framing bug was found within
an hour of running it, from a log that already held the answer; the release
build's info-level log could only have reconstructed it afterwards.

**How it is built.** By `.github/workflows/prebuilt.yml`, in the same
`linux-x86_64` job and from the same checkout as the release pair, so it can
never be a different tree from the pair next to it. The workflow proves the
built binary reports `<release version>.diagnostics` before staging it as
`spawnd-x86_64-unknown-linux-gnu.diagnostics` and
`spawn-worker-x86_64-unknown-linux-gnu.diagnostics` in `prebuilt-latest`, and
the publish job refuses a release that lacks the pair. `deploy-prod.sh` copies
the pair to `prebuilt/linux-x86_64/diagnostics/` on the host and lists it in
the signed manifest under `variants.diagnostics`, with its version and both
hashes, beside the untouched release pair. The server proves the variant's
bytes on disk exactly as it proves the release's before it advertises the
manifest at all, serves them from `/api/install/{spawnd,spawn-worker}/linux-x86_64/diagnostics`
under the plain download names, and lists them in `/api/release` under
`daemon.variants`. `scripts/verify-release.sh` and `scripts/verify-prebuilts.sh`
verify the served variant bytes against the signed hashes like the release
ones and fail when the required pair is missing. The other targets can follow
when a host on them needs it: add the build to their job and the asset names
take care of the rest.

**How a host opts in.** By already running it. The daemon follows the variant
it was built as: a diagnostics daemon updates to the next release's
diagnostics pair with nothing configured, and a release daemon updates to the
release pair and never picks the variant up by accident. To move a host
across on the tree it already runs, run the switch from a shell on the host:

```bash
SPAWND_RELEASE_VARIANT=diagnostics spawnd update   # or =release, to go back
```

`spawnd update` reads the variable from its own environment, not from the
service's, so a systemd drop-in alone does nothing on the current tree — the
server has nothing to push for a host already on the release's tree, and the
daemon only checks for an update on its own when a protocol bump has refused
it at the handshake (that check would honour the drop-in). The CLI installs the
other pair from the same signed manifest and restarts the service onto it;
from then on the running build's own variant is what the daemon follows, and
no override is needed anywhere. Setting the variable in the daemon's
environment does apply at the next release: a release daemon with
`SPAWND_RELEASE_VARIANT=diagnostics` in its unit installs the diagnostics pair
of the next tree. An unknown value blocks self-update with `invalid_variant`,
which the host list shows. The server has no say in any of this: it pushes
the release pair, and the daemon substitutes the variant's paths and hashes
from the same signed bytes after holding the server's claim to the release
hashes and tree. Everything else is unchanged — the signature, the monotonic
counter and the local downgrade consent, the probation window and the health
revert all apply to a variant update exactly as to a release one. One
difference in what you see: a same-tree switch that fails probation is
reverted like any other, but the host list reads "current" throughout,
because the tree never changed — `spawnd status` and the daemon log are
where a failed switch shows.

**A diagnostics daemon built before this section existed** — a hand-built
one copied into `~/.local/bin` behind `SPAWND_NO_SELF_UPDATE=1`, which is how
dream ran until the variant shipped — has an updater that knows nothing about
variants and installs whatever pair the server names. Lifting its drop-in is
therefore not enough: its first update lands it on the release pair, quietly,
and nothing brings it back on its own. Either install the CI-built
`.diagnostics` pair by hand once, verified against the signed manifest, or
lift the drop-in, let the first update land the release pair (a variant-aware
build), and then run the `spawnd update` switch above. Only from a build that
carries the variant-aware updater is the choice sticky.

**Two variants on one machine** is a supported state, not an accident waiting
to happen: each instance points at its own release in the store ("Where a host
keeps its releases"), so a standard account and a diagnostics account under
one OS user update independently and never replace each other's pair. A
diagnostics daemon that still launches from a hand-placed pair — dream's
`instances/0fc1d50c/bin/` recovery, with a systemd drop-in overriding
`ExecStart` — adopts that pair into the store on its first start with this
build and rewrites the unit file, but the drop-in keeps winning until it is
removed; `spawnd doctor` names the drop-in and the fix (remove it, `systemctl
--user daemon-reload`, `spawnd reconnect`). Until then the instance restarts
onto whatever the drop-in's path holds, not the release it is pointed at.

**What happens without it.** A diagnostics daemon whose release carries no
diagnostics pair for its target refuses the update with
`verify: variant unavailable` and keeps running what it has. It never falls
back to the release pair, because that would silently turn a diagnostics host
back into a release host. The refusal is visible on the host, and the
`linux-x86_64` pair is required at publish, deploy and verify time precisely
so it does not happen.

**What it costs.** Symbols: the diagnostics `spawnd` is about 100 MB against
about 15 MB stripped, downloaded on every update. Log volume: debug level from
the start, so the journal grows faster on a busy host; `RUST_LOG` still
narrows it. The replay dump, when enabled, is terminal plaintext on the host's
own disk under the host user, so enable it only for the reproduction it is
for and remove the directory afterwards. Nothing user-facing changes.

## Pre-release version skew and canaries

Before a release that changes the daemon/server contract, exercise the four
cells that can coexist during one release-and-rollback window: previous server
with previous daemon, previous server with the new daemon, new server with the
previous daemon, and new server with the new daemon. Build the previous side
from the last deployed tag in a temporary worktree. For each cross-version
cell, prove registration and a PTY smoke; for old daemon/new server also prove
the auto-update path, and for new daemon/old server prove that the downgrade
guard fires without an update loop. Do the equivalent old-web/new-server
protocol-refusal check when the browser contract changes. This is a weekly or
pre-release ritual, not a per-commit test matrix.

Here “A/B” means **interleaved canary cohorts**, not a statistical experiment:
hold one host back with `settings.daemon_auto_update` off while another host
updates, compare update stages, time-to-register and reconnect log classes,
then advance the held-back host. A small EAS percentage rollout across the
operator's own devices, with `eas update:revert-update-rollout` ready, is the
mobile equivalent.

## Order of operations

Migrations run before the new server starts, so a release is safe only when the
old code tolerates the new schema. Add columns and backfill in one release,
then start depending on them in the next.

The support log storage migration (0072) adds two tables and the
default-false `hosts.support_log_capable` column. Old server code tolerates all
three additions. Leave `SPAWN_SUPPORT_LOG_DIR` unset to keep support logs off.
To switch them on, create an empty private directory (mode 0700) on local
disk outside the checkout and database backups. Set `SPAWN_SUPPORT_LOG_DIR` to
its absolute path, add `--ws websockets-sansio` to the server launch command
(the steps are under "The websocket implementation" in "Production network"),
and restart the server. This backend can answer a daemon Ping while an
application write is paused without closing the connection.
Startup checks the launch flag before a worker checks the directory's locking
and writing. A failure logs one error and keeps storage
off for that lifespan. The apps still need to sign the owner's statement before
collection is possible. Read the support log section of `docs/TRUST.md` before
enabling this storage.

With the server's settings, run `python -m spawn_server.support_log_cli accounts`
from the server directory to see accounts with sharing on. Use `collect` with
the account, host, reason and operator label to queue one request. Use `status`
to read its outcome and `show` to read a collected bundle on the server.
The command works through the database. The server process handles delivery.
`server/CLAUDE.md` lists the flags, pacing limits and exit codes.

For a Windows launch or any release that changes the native Windows handoff,
ship in this order:

0. Close [WINDOWS_VALIDATION.md](WINDOWS_VALIDATION.md) — the 61-row gate that
   proves the port on a real Windows 11 machine, since a runner can only prove
   it compiles. Most of it needs no signing identity: the `windows-package` job
   produces an unsigned installer for exactly that purpose.
1. Observe a successful native `windows-check` lane. Build the Windows daemon
   pair and desktop app on `windows-latest`; Authenticode-sign and timestamp
   every PE, including the final NSIS setup EXE, and verify the configured
   publisher before upload.
2. Download the already-signed daemon assets, verify their release identity,
   construct `SHA256SUMS`, render the five-target daemon manifest, and sign its
   exact bytes with the offline Ed25519 key.
3. Publish the desktop payloads and updater manifest, then deploy the server
   and all five daemon prebuilt pairs. Manifests are published last through an
   atomic rename.
4. Verify the public manifest signature, public binary bytes/hashes and Windows
   `.exe` response filenames. On Windows, independently verify Authenticode and
   run the public PowerShell installer.
5. Only then deploy web/mobile copy or controls that hand users
   `irm https://spawnd.dev/install.ps1 | iex`. A native Windows handoff must
   never point at an unsigned/missing daemon pair or a missing signed desktop
   installer.

Server config lives in the environment on the production host, not in this repo
and not in EAS. EAS environment variables are build inputs for the app;
`EXPO_PUBLIC_API_URL` is committed in `eas.json` for **builds**, while the
mobile tree is computed by `app.config.ts`. Over-the-air updates do not read
`eas.json`, which is why `scripts/update-mobile-prod.sh` sets both values itself
(see "The phone"). A server secret placed in EAS is both ineffective and
exposed.

## Production network

Read [NETWORK.md](NETWORK.md) before changing nginx, firewall rules, WebSocket
timeouts, ICE/TURN settings, coturn, the `spawn-server` worker count, or its
websocket implementation. It
records the verified production topology and the checked-in nginx/coturn
examples. Two constraints are release blockers:

- keep an ordinary UDP `turn:` endpoint; the daemon's current WebRTC stack
  cannot use TURN over TCP or TLS;
- run exactly one uvicorn worker until terminal session signalling resolves
  daemon ownership through Redis like the host-control path does.

`turns:` on 443 is recommended for browser/phone fallback after it has its own
IP or an SNI/TURN-aware router; it is not enabled in current production.

On Windows, `spawnd.exe` is the program that binds UDP 50000–50999. The
per-user installer does not elevate or silently create a firewall exception.
Windows Firewall, Defender/SmartScreen, and Smart App Control are independent
validation surfaces; Authenticode does not remove the firewall prompt. If
inbound ICE is blocked, ordinary outbound UDP TURN remains the fallback.

An administrator who explicitly wants direct candidates on a Private network
may add a program-scoped rule for the installed binary. A rule created under
the earlier 50000–50100 guidance admits about one socket in ten of the current
range; remove it and create it again for 50000–50999:

```powershell
$spawnd = Join-Path $env:LOCALAPPDATA 'spawn\bin\spawnd.exe'
New-NetFirewallRule -DisplayName 'SPAWN D direct WebRTC (Private)' `
  -Direction Inbound -Action Allow -Profile Private -Program $spawnd `
  -Protocol UDP -LocalPort 50000-50999

# Uninstall or rollback:
Remove-NetFirewallRule -DisplayName 'SPAWN D direct WebRTC (Private)'
```

Do not broaden this to any program or the Public profile. Test both direct ICE
and TURN fallback, and inspect the actual allow/block rules created when the
first-listen prompt is accepted, declined, or dismissed by administrator and
standard-user accounts.

### The websocket implementation

Production starts the server from the `spawn-server` systemd unit on the
production host. That unit is edited by hand there and this repository does
not manage it. A deploy restarts it with whatever `ExecStart` it already has,
so merging or deploying a change here never changes how production starts the
server.

Production currently runs uvicorn's default websocket implementation, which is
the legacy one. Every launcher in this repository runs the sans-I/O one
instead, and `scripts/check-ws-sansio-launch.sh` keeps it that way. So the
smokes, updater tests, canary cohorts, native acceptance runs and the Windows
smoke all exercise it. [NETWORK.md](NETWORK.md) ("The websocket implementation") says
what differs and what to watch. Moving production is one change to the unit,
made by a person with sudo on the production host:

1. Do it when the commit production runs has passed `test.yml`,
   `acceptance.yml` and `windows.yml` with the launchers on the sans-I/O
   implementation, and at a quiet hour. Every connection drops and reconnects,
   as on any deploy.
2. Run `systemctl cat spawn-server` to see the unit file's path. Copy that file
   somewhere outside systemd's directories, for example your home directory,
   so the old line can be put back exactly.
3. Run `systemctl show -p ExecStart spawn-server` and confirm the command has
   no `--ws` option yet. `--ws-max-size` is a different option.
4. Edit the unit file (`sudoedit <path>`). Add ` --ws websockets-sansio` to the
   end of the `ExecStart=` line, so the command ends like this, and change
   nothing else:

   ```
   uv run uvicorn spawn_server.main:app --host 127.0.0.1 --port 8001 --ws-max-size 67108864 --ws websockets-sansio
   ```

5. Run `sudo systemctl daemon-reload`.
6. Run `sudo systemctl restart spawn-server`.

Then check, in this order:

- `systemctl is-active spawn-server` says `active`, and
  `pgrep -af -- '--ws websockets-sansio'` shows the running server with the
  option.
- `curl -fsS http://127.0.0.1:8001/healthz` on the host answers.
- `SPAWN_HEALTH_PUBLIC_ORIGIN=https://spawnd.dev scripts/health-check.sh --probe-websocket https://spawnd.dev`
  passes. It needs HTTP 101 and then close 1008 through nginx and Next, which
  is the new implementation's close path. `scripts/health-check.sh` on the
  host passes too.
- `journalctl -u spawn-server --since "-15 min"` shows a burst of
  `"WebSocket /ws/daemon…" [accepted]` lines as the hosts reconnect, then
  quiet. A count of those lines that keeps rising afterwards means hosts are
  flapping. There is no `Exception in ASGI application`. The `connection
  closed` lines stop appearing, which is expected: only the legacy
  implementation logs them.
- The Hosts page shows each host online. Open a terminal on one host from a
  browser and from the phone, and type in it.
- `scripts/verify-release.sh https://spawnd.dev`, from a checkout at the
  deployed commit, still passes. The identities do not change; this proves
  the API still serves them.
- Over the next day, the memory line of `systemctl status spawn-server` stays
  near where it was before. The next deploy's restart takes seconds, not
  minutes.

A bad outcome looks like one of these:

- The unit does not start, and the journal shows uvicorn refusing `--ws`.
  The lock pins uvicorn 0.46.0, which knows the option, so the host's
  environment is older than the lock.
- Hosts flap: the same host reconnects again and again, hosts go offline and
  online on the Hosts page, terminals fail to open or drop.
- Browsers and phones keep reconnecting, or the WebSocket probe fails.
- The server's memory climbs and does not come back down.
- A restart hangs at `Waiting for connections to close` until the unit's stop
  timeout kills it. NETWORK.md explains why a stalled connection can do that
  on this implementation.

To roll back, edit the unit again and remove ` --ws websockets-sansio` from
`ExecStart`, or put the copied file back. Then run
`sudo systemctl daemon-reload` and `sudo systemctl restart spawn-server`, and
run the same checks. Support log storage needs the option. If
`SPAWN_SUPPORT_LOG_DIR` is set, a rollback turns storage off again with one
logged error, `SPAWN D support logs require --ws websockets-sansio`. Nothing
else depends on it.

## Release checklist

1. Confirm the checkout is clean and pushed. When daemon or Windows code
   changed, require the native `windows-check` check/clippy/test and PowerShell
   smoke to pass, plus the existing Unix suite. `windows-check` triggers on
   pushes touching `daemon/**`, `desktop/**` or its own workflow, so a release
   whose last commit changed neither will show no run — that is the filter
   working, not a missing gate; dispatch it if you want one anyway. For a first Windows launch,
   [WINDOWS_VALIDATION.md](WINDOWS_VALIDATION.md) must be closed first. When prebuilts will be
   published, confirm the local offline daemon release-signing key is present
   and readable.
2. Confirm the rolling release contains every target pair it claims — four
   until Windows launches, five after — and the `linux-x86_64` diagnostics
   pair beside them, whose `--version` must be the release version plus
   `.diagnostics`. When the Windows pair is present, verify
   for both files that `Get-AuthenticodeSignature` is `Valid`, its subject is
   exactly `WINDOWS_SIGNING_SUBJECT`, an RFC 3161 timestamp is present, and
   `signtool verify /pa /all /v` exits zero; then confirm their post-signing
   hashes are the `.exe` lines in `SHA256SUMS` and in the offline-signed
   manifest. An unsigned Windows pair is never promoted: publish without it
   instead, which is a Mac and Linux release rather than a broken one.
3. If `desktop/` changed, publish the desktop app **before** the server deploy,
   following "The desktop app" above through `scripts/publish-desktop.sh` and
   publishing every platform entry this release claims. When Windows is one of
   them, its row must contain the canonical
   `SPAWN-D_<version>_windows-x86_64-setup.exe` and its checksum; prove the
   configured publisher and RFC 3161 timestamp on both the inner desktop EXE
   and outer setup EXE; create the offline
   `SPAWN-D_<version>_windows-x86_64-setup.exe.sig`; and require the exact
   `windows-x86_64` URL-and-signature entry in `latest.json`. Complete the
   Mac signing/notarization and offline Tauri publish procedure in “The desktop
   app” either way. Confirm the two non-empty DMGs — and the non-empty setup EXE
   when Windows is included — are in `SPAWN_DESKTOP_DIR`, and
   `/desktop/latest.json` names the checkout's version.
   Publishing first ensures `/api/release` can prove every platform rather than
   withholding missing artifacts; an absent desktop directory fails open only
   to make a broken production mount loud.
4. On a clean Windows 11 x64 VM, test the public installer from Windows
   PowerShell 5.1 and PowerShell 7 as a standard user. Complete possession in
   the attached console, prove `%LOCALAPPDATA%\spawn\bin\{spawnd,spawn-worker}.exe`,
   User PATH persistence and Scheduled Task health, then re-run and prove the
   pair's hashes/timestamps are unchanged. Exercise the documented switches.
5. Test Windows failure and policy surfaces: corrupt hash/download, locked
   worker rollback, clean recovery, expected enterprise-policy failure,
   SmartScreen/Defender/Smart App Control behavior, first-listen firewall
   choices, direct WebRTC, the optional Private program rule, and TURN fallback.
6. Run `scripts/deploy-prod.sh <ssh-host>`. Do not continue past a hard gate by
   habit; fix the release or record why the emergency prebuilt override is safe.
   It publishes no mobile OTA unless `SPAWN_DEPLOY_MOBILE=1`; leave that unset
   and let step 7 decide.
7. If `mobile/` changed, ask whether the native shell still fits, for exactly
   the commit you deployed. In a clean clone or worktree (`-B` moves its local
   master), run `git fetch origin && git checkout -B master <that commit>`, then
   `npm ci` in `mobile/` (the fingerprint finds native modules through
   `node_modules`), then
   `scripts/release-plan.sh --from <previous production commit> --to <that commit>`.
   Only when its mobile store build is `no`, publish from that same checkout
   with `scripts/update-mobile-prod.sh -m "<same summary as the deploy>"`; it
   publishes exactly that commit's tree even when `origin/master` has moved on.
   Never publish from another master, stale or newer. When it is `yes`, publish
   nothing for this tree; read the runtime warning in "The phone", then start a
   real store build for each platform it names. When it is `unknown`, find out
   before doing either.
8. Exercise the changed user flow. For network or signalling changes, also run
   `scripts/health-check.sh` with the production `SPAWN_TURN_URLS`; this checks
   the public WebSocket upgrade and the configured UDP TURN listener. Keep the
   migration compatibility rule above in mind while the previous processes are
   still draining.
9. Last, prove the independently shipped identities and all five served daemon
   target pairs:

   ```bash
   scripts/verify-release.sh https://spawnd.dev
   ```

   The verifier expects `origin/master` by default. Use `--ref <git-ref>` for
   an intentional branch deploy and `--skip-mobile` only when this environment
   cannot reach Expo. It prints `PIECE / EXPECTED / ACTUAL / RESULT` and exits
   non-zero on any mismatch. A release is not finished until this final proof
   passes or the skipped external dependency is explicitly handed off. After a
   withheld mobile update, `mobile.tree` cannot match until an update for that
   tree is published (a store build alone does not change it); hand it off with
   `--skip-mobile` and the reason.
