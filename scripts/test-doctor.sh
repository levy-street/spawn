#!/usr/bin/env bash
set -euo pipefail

# `spawnd doctor`, as a person runs it, against a real daemon and the real
# server. On a healthy host it must find nothing wrong; break one thing and it
# must name that thing, and advise nothing that would not fix it. Its unit
# tests cover the wording of every case; this covers what they cannot: that
# what doctor asks the server, the daemon and the disk is still the truth.
#
# Left to the unit tests: the Windows and macOS service managers, and an
# installed service on any platform (this daemon is started by hand).

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

export NO_COLOR=1
unset FORCE_COLOR CLICOLOR CLICOLOR_FORCE 2>/dev/null || true

# shellcheck source=update-test-lib.sh
source "$repo_root/scripts/update-test-lib.sh"

# judge <healthy|broken> <exit status> <report.json> [name=status …]
#
# Every check must be `ok`, except the two a fixture cannot satisfy and, when
# something is broken, the ones listed — which must be exactly as listed.
judge() {
  python3 - "$@" <<'PY'
import json
import sys

mode, code, path, *listed = sys.argv[1:]
report = json.load(open(path, encoding="utf-8"))
expected = dict(item.split("=", 1) for item in listed)

# Why a healthy fixture is allowed anything but `ok`, by name.
EXCEPTIONS = {
    # The daemon was started by hand: there is no service to find running.
    "background service": {"skip"},
    # Asks a public STUN server, which is not part of the fixture.
    "media path": {"ok", "warn", "skip"},
}
# Advice that costs a person their sign-in or their install. Only a refused
# sign-in calls for any of it, and then for `login` alone.
DRASTIC = ("spawnd login", "spawnd logout", "spawnd reset", "spawnd possess", "install.sh")

problems = []
checks = report["checks"]
names = [check["name"] for check in checks]
if len(checks) < 15 or len(set(names)) != len(names):
    problems.append(f"expected one report of at least 15 checks, got {names}")
for name in expected:
    if name not in names:
        problems.append(f"no check is called {name!r}")
for check in checks:
    name, status = check["name"], check["status"]
    allowed = {expected[name]} if name in expected else EXCEPTIONS.get(name, {"ok"})
    shown = f"{name}: {status}: {check['detail']} (fix: {check['fix']})"
    if status not in allowed:
        problems.append(f"{shown}; expected {' or '.join(sorted(allowed))}")
    if status in {"warn", "fail"} and not check["fix"]:
        problems.append(f"{shown}; says what is wrong and not what to do")
    allowed_advice = "spawnd login" if name == "sign-in accepted" and status == "fail" else None
    for advice in DRASTIC:
        if advice != allowed_advice and advice in (check["fix"] or ""):
            problems.append(f"{shown}; advises {advice!r}, which is not the remedy")
failed = any(check["status"] == "fail" for check in checks)
if mode == "healthy" and failed:
    problems.append("a healthy host has a failed check")
if (code != "0") != failed:
    problems.append(f"exit status {code} does not match the report")
if problems:
    print("\n".join(f"test-doctor: {problem}" for problem in problems), file=sys.stderr)
    raise SystemExit(1)
PY
}

self_test() {
  update_test_lib_self_test
  if update_test_is_local_url "https://spawnd.dev"; then
    printf '%s\n' "test-doctor: production URL guard failed" >&2
    return 1
  fi
  local scratch
  scratch="$(mktemp -d)"
  python3 - "$scratch" <<'PY'
import json
import sys

def report(name, **changed):
    checks = [{"name": f"check {n}", "status": "ok", "detail": "", "fix": None} for n in range(14)]
    checks.append({"name": "sign-in accepted", "status": "ok", "detail": "", "fix": None} | changed)
    json.dump({"checks": checks}, open(f"{sys.argv[1]}/{name}", "w", encoding="utf-8"))

report("healthy")
report("warned", status="warn", fix="look at it")
report("refused", status="fail", fix="spawnd login --no-run")
report("mute", status="fail")
report("drastic", status="fail", fix="spawnd reset")
PY
  judge healthy 0 "$scratch/healthy"
  judge broken 1 "$scratch/refused" "sign-in accepted=fail"
  local case
  for case in "healthy 0 warned" "healthy 1 refused" "healthy 1 healthy" \
    "broken 1 healthy sign-in accepted=fail" "broken 0 refused sign-in accepted=fail" \
    "broken 1 mute sign-in accepted=fail" "broken 1 drastic sign-in accepted=fail"; do
    local mode code name rest
    read -r mode code name rest <<<"$case"
    if judge "$mode" "$code" "$scratch/$name" ${rest:+"$rest"} 2>/dev/null; then
      printf '%s\n' "test-doctor: the gate accepted: $case" >&2
      return 1
    fi
  done
  rm -rf "$scratch"
  printf '%s\n' "test-doctor: self-test ok"
}

if [[ "${1:-}" == "--self-test" ]]; then
  [[ "$#" == "1" ]] || { printf '%s\n' "usage: scripts/test-doctor.sh [--self-test]" >&2; exit 2; }
  self_test
  exit 0
fi
[[ "$#" == "0" ]] || { printf '%s\n' "usage: scripts/test-doctor.sh [--self-test]" >&2; exit 2; }

started_at=$SECONDS
update_test_init doctor
trap 'status=$?; trap - EXIT; update_test_cleanup_all "$status" || status=$?; exit "$status"' EXIT

update_test_build_pair old "$UPDATE_TREE_A" "$UPDATE_COUNTER_A"
UPDATE_VERSION="$("$UPDATE_ARTIFACTS/old/spawnd" --version | awk 'NR == 1 {print $2}')"
update_test_write_manifest "$UPDATE_TREE_A" "$UPDATE_COUNTER_A" \
  "$UPDATE_ARTIFACTS/old/spawnd" "$UPDATE_ARTIFACTS/old/spawn-worker"

update_test_new_fixture doctor
update_test_prepare_database
update_test_start_server 0
update_test_mint_credentials

# Where `possess` keeps an account: a directory of its own under the base. The
# daemon and its command share bin/, and the daemon moves into the release
# store when it starts, so the command is not the build the instance runs.
base="$UPDATE_DAEMON_HOME/.config/spawn"
[[ "$(uname -s)" != "Darwin" ]] || base="$UPDATE_DAEMON_HOME/Library/Application Support/spawn"
account="$base/account-one"
mkdir -p -m 700 "$account"
mv "$base/credentials.json" "$account/credentials.json"
UPDATE_INSTANCE="$UPDATE_STORE/instances/$(update_test_instance_tag "$account")"

start_daemon() {
  update_test_start_daemon "$UPDATE_DAEMON_URL" SPAWN_CONFIG_DIR="$account"
  update_test_wait_online "$UPDATE_TREE_A"
  update_test_wait_file "$account/state.json"
}

# As a person types it: no --config-dir, no --server, nothing in the
# environment that names the instance.
run_spawnd() {
  (
    cd "$UPDATE_FIXTURE" \
      && update_test_exec_daemon_env env -u SPAWN_CONFIG_DIR "$UPDATE_BIN_DIR/spawnd" "$@"
  )
}

report="$UPDATE_FIXTURE/report.json"
doctor() { # healthy|broken [name=status …]
  local mode="$1" code=0
  shift
  run_spawnd doctor --json >"$report" 2>"$report.stderr" || code=$?
  judge "$mode" "$code" "$report" "$@" \
    || update_test_die "doctor is wrong about this host: $(cat "$report" "$report.stderr")"
  python3 - "$report" "$account" <<'PY' || update_test_die "doctor did not say which instance it examined"
import json
import os
import sys

(instance,) = json.load(open(sys.argv[1], encoding="utf-8"))["instances"]
assert instance["instance"] == "account-one", instance
assert os.path.realpath(instance["config_dir"]) == os.path.realpath(sys.argv[2]), instance
PY
}

connected_since() {
  python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["connected_at"])' "$account/state.json"
}

start_daemon
since="$(connected_since)"
doctor healthy
# The daemon's own environment decides, never the shell doctor runs in.
SPAWND_NO_SELF_UPDATE=1 doctor healthy
[[ "$(connected_since)" == "$since" ]] || update_test_die "doctor's sign-in check cost the daemon its connection"
run_spawnd doctor >"$UPDATE_FIXTURE/report.txt"
grep -qF "account-one" "$UPDATE_FIXTURE/report.txt" || update_test_die "the text report does not name the instance"
printf '%s\n' "test-doctor: PASS a healthy host has nothing wrong with it"

mkdir -m 700 "$base/account-two"
cp "$account/credentials.json" "$base/account-two/credentials.json"
run_spawnd doctor --json >"$report" 2>/dev/null || true
python3 - "$report" <<'PY' || update_test_die "doctor did not cover both accounts"
import json
import sys

report = json.load(open(sys.argv[1], encoding="utf-8"))
assert [item["instance"] for item in report["instances"]] == ["account-one", "account-two"], report["instances"]
assert {check["instance"] for check in report["checks"]} == {"account-one", "account-two"}
PY
rm -r "$base/account-two"
run_spawnd --config-dir "$UPDATE_FIXTURE/nowhere" doctor --json >"$report" 2>/dev/null \
  && update_test_die "doctor found nothing wrong with an instance that is not there"
[[ ! -e "$UPDATE_FIXTURE/nowhere" ]] || update_test_die "doctor created the directory it was asked to examine"
python3 - "$report" "$UPDATE_FIXTURE/nowhere" <<'PY' || update_test_die "doctor did not examine the --config-dir it was given"
import json
import os
import sys

(instance,) = json.load(open(sys.argv[1], encoding="utf-8"))["instances"]
assert os.path.realpath(instance["config_dir"]) == os.path.realpath(sys.argv[2]), instance
PY
printf '%s\n' "test-doctor: PASS it examines the instances it says it does"

update_test_stop_daemon
# With no daemon and no service to start one, that is what there is to fix, and
# the checks that read the daemon have nothing to read. Without a user systemd
# bus (a container, `sudo`) the service can't be asked about, so the missing
# heartbeat is what there is to report.
if [[ "$(uname -s)" != "Linux" ]] || systemctl --user show --property=Version >/dev/null 2>&1; then
  doctor broken "background service=fail" "daemon heartbeat=skip" "self-update ready=skip"
else
  doctor broken "background service=skip" "daemon heartbeat=fail" "self-update ready=skip"
fi
start_daemon
doctor healthy
printf '%s\n' "test-doctor: PASS a stopped daemon is the only thing reported"

update_test_stop_server
doctor broken "server reachable=fail" "server is SPAWN D=skip" "sign-in accepted=skip" \
  "live connection=skip" "clock=skip" "version=skip"
update_test_start_server 0
update_test_wait_online "$UPDATE_TREE_A"
doctor healthy
printf '%s\n' "test-doctor: PASS a server that is down is not a sign-in problem"

curl -fsS --max-time 10 -X DELETE -H "Authorization: Bearer $UPDATE_TOKEN" \
  "$UPDATE_SERVER_URL/api/hosts/$UPDATE_HOST_ID" >/dev/null
doctor broken "sign-in accepted=fail" "live connection=skip"
grep -q -- "--config-dir" "$report" || update_test_die "the sign-in advice does not name the instance"
printf '%s\n' "test-doctor: PASS a refused sign-in is reported as one"

update_test_cleanup_fixture
printf 'test-doctor: passed in %ss\n' "$((SECONDS - started_at))"
