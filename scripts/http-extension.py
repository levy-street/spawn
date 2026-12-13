#!/usr/bin/env python3
"""Add the identity-code HTTP surface without restarting the socket broker.

Called by deploy-prod.sh after its normal acceptance and revision checks.
The operator pins all three changed trees in the production checkout.
No ambient variable selects this path, and failure never falls through to
a service restart. See docs/RELEASE.md.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path("/opt/spawn")
SITE = Path("/etc/nginx/sites-enabled/spawnd.dev")
STATE = "spawn.httpActive"
PIN = "spawn.preserveBroker"
PRIMARY = ("spawn-server", "spawn-web")
SECONDARY = ("spawn-http-identity", "spawn-http-web")
PUBLIC = "https://spawnd.dev"
OLD_PROXY = "    location / {\n        proxy_pass http://localhost:3001;"
NEW_PROXY = "    location / {\n        proxy_pass http://127.0.0.1:3002;"
BEGIN = "    # BEGIN spawn-http-extension\n"
END = "    # END spawn-http-extension\n"
IDENTITY = """        proxy_pass http://127.0.0.1:8002;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
"""
ROUTES = (
    BEGIN
    + """    location /ws/ {
        proxy_pass http://localhost:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_buffering off;
    }
"""
    + "    location = /api/release {\n"
    + IDENTITY
    + "    }\n"
    + "    location ^~ /api/identity-codes/ {\n"
    + IDENTITY
    + "    }\n"
    + END
)


def require(ok: bool, message: str) -> None:
    if not ok:
        raise SystemExit("http-extension: " + message)


def run(*args: str, cwd: Path = ROOT, capture: bool = False, **kwargs) -> str:
    result = subprocess.run(
        args, cwd=cwd, check=True, text=True, stdout=subprocess.PIPE if capture else None, **kwargs
    )
    return (result.stdout or "").strip()


def git(*args: str, cwd: Path = ROOT) -> str:
    return run("git", *args, cwd=cwd, capture=True)


def config(key: str) -> str:
    return git("config", "--local", "--default", "", "--get", key)


def system(*args: str) -> str:
    return run("sudo", "-n", "systemctl", *args, capture=True)


def pids() -> list[str]:
    result = [system("show", name, "-p", "MainPID", "--value") for name in PRIMARY]
    require(all(p.isdecimal() and int(p) > 1 for p in result), "primary services unavailable")
    return result


def transform(text: str, enable: bool) -> str:
    """Edit only the managed routes. The rate-limited exact /ws/host stays first."""
    require(text.count("server_name spawnd.dev;") == 2, "unrecognised virtual host")
    require(text.count("location = /ws/host {") == 1, "missing host WebSocket limiter")
    if enable and text.count(ROUTES + NEW_PROXY) == 1:
        return text
    if not enable and BEGIN not in text and END not in text and text.count(OLD_PROXY) == 1:
        return text
    if enable:
        require(
            BEGIN not in text and END not in text and text.count(OLD_PROXY) == 1,
            "unexpected proxy or partial HTTP configuration",
        )
        require(
            text.index(OLD_PROXY) > text.index("location = /ws/host {")
            and "location /ws/ {" not in text
            and "/api/identity-codes" not in text
            and "/api/release" not in text,
            "existing locations would overlap",
        )
        return text.replace(OLD_PROXY, ROUTES + NEW_PROXY)
    require(text.count(ROUTES + NEW_PROXY) == 1, "managed proxy changed, leaving it untouched")
    return text.replace(ROUTES + NEW_PROXY, OLD_PROXY)


def install(path: Path, value: str) -> None:
    """Stage outside nginx's sites-enabled glob, then rename on the same filesystem."""
    with tempfile.NamedTemporaryFile(mode="w") as temp:
        temp.write(value)
        temp.flush()
        staged = path.parent.parent / (".spawn-http-" + path.name)
        run(
            "sudo",
            "-n",
            "install",
            "-o",
            "root",
            "-g",
            "root",
            "-m",
            "0644",
            temp.name,
            str(staged),
        )
        run("sudo", "-n", "mv", "-T", str(staged), str(path))


def switch(enable: bool) -> None:
    require(SITE.is_file() and not SITE.is_symlink(), "expected the production vhost")
    before = SITE.read_text()
    after = transform(before, enable)
    running = run("sudo", "-n", "nginx", "-T", capture=True, stderr=subprocess.DEVNULL)
    require(
        not re.search(r"(?m)^\s*worker_shutdown_timeout\s", running),
        "nginx limits worker drain time",
    )
    require(
        "-s reload" in system("show", "nginx", "-p", "ExecReload", "--value"),
        "nginx does not provide a graceful reload",
    )
    if not enable and before == after:
        return
    if before != after:
        require(before == SITE.read_text(), "nginx site changed during preparation")
        install(SITE, after)
    attempted_reload = False
    try:
        run("sudo", "-n", "nginx", "-t")
        attempted_reload = True
        system("reload", "nginx")
    except BaseException:
        if before != after:
            install(SITE, before)
            run("sudo", "-n", "nginx", "-t")
            if attempted_reload:
                system("reload", "nginx")
        raise


def get(url: str) -> str:
    return run("curl", "--max-time", "12", "-fsS", url, capture=True)


def ready(url: str, commit: str, daemon_tree: str | None, check_code: bool = True) -> None:
    for _ in range(35):
        try:
            data = json.loads(get(url + "/api/release"))
            if (
                data["server"]["commit"] == commit
                and not data["server"]["dirty"]
                and data["web"]["build_id"] == commit
                and (daemon_tree is None or data["daemon"]["tree"] == daemon_tree)
            ):
                if check_code:
                    status = run(
                        "curl",
                        "--max-time",
                        "10",
                        "-sS",
                        "-w",
                        "%{http_code}",
                        "-o",
                        "/dev/null",
                        "-H",
                        "Content-Type: application/json",
                        "-d",
                        '{"audience":"status.example.org"}',
                        url + "/api/identity-codes/host",
                        capture=True,
                    )
                    if status != "401":
                        time.sleep(1)
                        continue
                return
        except (subprocess.CalledProcessError, ValueError, KeyError, TypeError):
            pass
        time.sleep(1)
    raise SystemExit(f"http-extension: unexpected release or route status at {url}")


def build(target: str) -> Path:
    directory = Path.home() / ".local/share/spawn-http" / target
    if not directory.exists():
        directory.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        git("worktree", "add", "--detach", str(directory), target)
    require(
        git("rev-parse", "HEAD", cwd=directory) == target
        and not git("status", "--porcelain", cwd=directory),
        "release worktree has drifted",
    )
    # The API checks the real signed generation, including later atomic promotions.
    prebuilts = directory / "daemon/target/prebuilt"
    prebuilts.parent.mkdir(parents=True, exist_ok=True)
    if not prebuilts.is_symlink():
        prebuilts.symlink_to(ROOT / "daemon/target/prebuilt", target_is_directory=True)
    require(
        prebuilts.resolve() == (ROOT / "daemon/target/prebuilt").resolve(), "wrong release store"
    )
    web = directory / "web"
    dist = web / ".next"
    # Only a completed build can be reused on --resume.
    if not (dist / ".http-ready").is_file():
        require(not config(STATE), "cannot rebuild a serving directory")
        # Do not let a build compete with the socket owner for the last pages
        # of RAM. The transient scope is gone when the build finishes.
        scope = (
            "systemd-run",
            "--user",
            "--scope",
            "--quiet",
            "-p",
            "CPUWeight=10",
            "-p",
            "MemoryMax=1152M",
            "-p",
            "MemorySwapMax=1536M",
        )
        run(*scope, "bun", "install", "--frozen-lockfile", cwd=web)
        env = dict(
            os.environ,
            NODE_OPTIONS="--max-old-space-size=2048",
            SPAWN_API_PROXY_TARGET="http://127.0.0.1:8001",
            SPAWN_BUILD_ID=target,
            SPAWN_NEXT_DIST_DIR=".next",
            NEXT_TELEMETRY_DISABLED="1",
        )
        run(*scope, "nice", "-n", "10", "bun", "run", "build", cwd=web, env=env)
        # Open tabs may still need lazy chunks from the previous build.
        run("cp", "-an", str(ROOT / "web/.next/static") + "/.", str(dist / "static"))
        (dist / ".http-ready").write_text(target)
    require((dist / "BUILD_ID").read_text().strip() == target, "wrong web build")
    manifest = (dist / "routes-manifest.json").read_text()
    destinations = set(re.findall(r'"destination":\s*"(https?://[^/"]+)', manifest))
    require(destinations == {"http://127.0.0.1:8001"}, "wrong baked proxy target")
    require(not git("status", "--porcelain", cwd=directory), "build modified the checkout")
    return directory


def units(directory: Path) -> None:
    common = """[Unit]
After=network.target spawn-server.service
[Service]
Type=simple
User=ubuntu
Restart=on-failure
RestartSec=3
NoNewPrivileges=yes
UMask=0077
"""
    wanted = "[Install]\nWantedBy=multi-user.target\n"
    # Relative database paths must still resolve inside the primary server directory.
    identity = (
        common
        + f"""WorkingDirectory={ROOT}/server
EnvironmentFile={ROOT}/server/.env
ExecStart={ROOT}/server/.venv/bin/uvicorn --app-dir {directory}/server spawn_server.identity_app:app --host 127.0.0.1 --port 8002 --ws none --workers 1 --no-access-log
"""
        + wanted
    )
    frontend = (
        common
        + f"""WorkingDirectory={directory}/web
Environment=SPAWN_API_PROXY_TARGET=http://127.0.0.1:8001
Environment=PATH=/home/ubuntu/.bun/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/home/ubuntu/.bun/bin/bun run start -H 127.0.0.1 -p 3002
"""
        + wanted
    )
    for name, text in zip(SECONDARY, (identity, frontend), strict=True):
        path = Path("/etc/systemd/system") / (name + ".service")
        if path.exists():
            require(path.read_text() == text, f"unit {name} already belongs to another release")
        else:
            install(path, text)
    system("daemon-reload")
    system("enable", "--now", *SECONDARY)
    for name in SECONDARY:
        system("is-active", name)


def validate(baseline: str, target: str) -> None:
    require(re.fullmatch("[0-9a-f]{40}", baseline) is not None, "invalid baseline")
    require(target == git("rev-parse", "HEAD"), "candidate drift")
    require(
        git("rev-parse", baseline + ":daemon") == git("rev-parse", target + ":daemon"),
        "this rollout cannot update daemons",
    )
    changed = set(git("diff", "--name-only", baseline, target, "--", "server").splitlines())
    allowed = {
        "server/CLAUDE.md",
        "server/tests/test_identity_codes.py",
        "server/tests/test_http_extension.py",
        "server/spawn_server/identity_app.py",
        "server/spawn_server/routes/identity_codes.py",
        "server/spawn_server/main.py",
        "server/spawn_server/rate_limit.py",
        "server/spawn_server/schemas.py",
    }
    require(changed <= allowed, "this rollout cannot carry other server or migration changes")
    for name in ("main.py", "rate_limit.py", "schemas.py"):
        path = "server/spawn_server/" + name
        diff = git("diff", "--unified=0", baseline, target, "--", path)
        require(
            not any(
                line.startswith("-") and not line.startswith("--- ") for line in diff.splitlines()
            ),
            f"non-additive change in {path}",
        )
    expected = ":".join(
        [baseline] + [git("rev-parse", f"{target}:{part}") for part in ("server", "web", "mobile")]
    )
    require(
        config(PIN) == expected or (not config(PIN) and config(STATE) == target),
        "operator pin does not match this rollout",
    )
    require(config(STATE) in ("", target), "another HTTP release is still active")
    require(
        git("rev-parse", baseline + ":web/bun.lock") == git("rev-parse", target + ":web/bun.lock"),
        "unexpected frontend dependency changes",
    )


def enable(baseline: str, target: str) -> None:
    validate(baseline, target)
    ids = pids()
    tree = git("rev-parse", target + ":daemon")
    if config(STATE) != target:
        ready(PUBLIC, baseline, tree, False)
        require(
            shutil.disk_usage(ROOT).free > 4 * 1024**3, "insufficient disk for another web build"
        )
        transform(SITE.read_text(), True)
    directory = build(target)
    units(directory)
    ready("http://127.0.0.1:8002", target, tree)
    require(json.loads(get("http://127.0.0.1:3002/healthz"))["status"] == "ok", "bad API rewrite")
    require(get("http://127.0.0.1:3002/"), "new UI did not respond")
    require(git("rev-parse", "HEAD") == target, "deployment checkout changed mid-build")
    require(pids() == ids, "primary services changed during build")
    try:
        switch(True)
        ready(PUBLIC, target, tree)
        require(pids() == ids, "primary services changed during activation")
        run("bash", "scripts/health-check.sh", "--probe-websocket", PUBLIC)
    except BaseException:
        if config(STATE) != target:
            switch(False)
        raise
    git("config", "--local", STATE, target)
    if config(PIN):
        git("config", "--local", "--unset", PIN)
    print(f"http-extension: {target} active, primary service PIDs unchanged")


def retire(target: str) -> None:
    # Only a later, full release can supersede the HTTP extension.
    ready("http://127.0.0.1:3001", target, None, False)
    switch(False)
    git("config", "--local", "--unset", STATE)
    # No WebSockets use these ports. Let the services drain outstanding HTTP.
    system("disable", "--now", *SECONDARY)


if __name__ == "__main__":
    require(
        Path.cwd() == ROOT and Path.home() == Path("/home/ubuntu"),
        "unexpected deployment host layout",
    )
    require(len(sys.argv) == 4, "expected operation, baseline and target")
    operation, base, candidate = sys.argv[1:]
    require(candidate == git("rev-parse", "HEAD"), "unexpected deployment commit")
    if operation == "activate":
        enable(base, candidate)
    elif operation == "retire" and config(STATE) and config(STATE) != candidate:
        retire(candidate)
    else:
        raise SystemExit("unexpected HTTP extension operation")
