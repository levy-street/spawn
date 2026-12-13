"""Contract for the optional HTTP-only transition, independent of the live web sockets."""

import importlib.util
from pathlib import Path

import pytest
from fastapi.routing import APIWebSocketRoute

from spawn_server import identity_app

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("http_extension", ROOT / "scripts/http-extension.py")
assert spec and spec.loader
ext = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ext)


def test_isolated_app_has_no_host_or_session_control():
    assert not any(isinstance(r, APIWebSocketRoute) for r in identity_app.app.routes)
    assert {r.path for r in identity_app.app.routes} == {
        "/api/release",
        "/api/identity-codes/account",
        "/api/identity-codes/host",
        "/api/identity-codes/redeem",
    }


@pytest.fixture
def site():
    return """server {
    listen 80;
    server_name spawnd.dev;
    location / {
        return 301 https://$host$request_uri;
    }
}
server {
    listen 443 ssl http2;
    server_name spawnd.dev;
    location = /ws/host {
        limit_req zone=wshost burst=30 nodelay;
        proxy_pass http://localhost:3001;
    }
    location / {
        proxy_pass http://localhost:3001;
        proxy_set_header Upgrade $http_upgrade;
    }
}
"""


def test_existing_upgrades_keep_their_target_and_limiter(site):
    swapped = ext.transform(site, True)
    assert ext.transform(swapped, True) == swapped
    assert ext.transform(swapped, False) == site
    assert ext.transform(site, False) == site
    assert swapped.count("proxy_pass http://localhost:3001;") == 2
    assert swapped.count("proxy_pass http://127.0.0.1:3002;") == 1
    assert swapped.count("proxy_pass http://127.0.0.1:8002;") == 2
    assert swapped.index("limit_req zone=wshost") < swapped.index("location /ws/ {")
    assert "location = /api/release {" in swapped
    assert "location ^~ /api/identity-codes/ {" in swapped
    assert (
        "proxy_set_header Upgrade $http_upgrade;"
        in swapped.split("location /ws/ {")[1].split("}")[0]
    )
    for invalid in (
        site.replace("localhost:3001", "elsewhere:3000"),
        site + site,
        site.replace("/ws/host", "/ws/"),
        site + "location /api/release {}",
    ):
        with pytest.raises(SystemExit):
            ext.transform(invalid, True)
    with pytest.raises(SystemExit):
        ext.transform(swapped.replace("8002", "8099"), False)


def test_bad_nginx_test_restores_the_site_without_reloading(site, tmp_path, monkeypatch):
    target = tmp_path / "site.conf"
    target.write_text(site)
    monkeypatch.setattr(ext, "SITE", target)
    monkeypatch.setattr(ext, "install", lambda p, value: p.write_text(value))
    commands = []

    def system(*args):
        commands.append(args)
        return "/usr/sbin/nginx -s reload"

    def run(*args, **kwargs):
        if "-t" in args and target.read_text() != site:
            raise RuntimeError("test failure")
        return ""

    monkeypatch.setattr(ext, "system", system)
    monkeypatch.setattr(ext, "run", run)
    with pytest.raises(RuntimeError):
        ext.switch(True)
    assert target.read_text() == site
    assert ("reload", "nginx") not in commands


def test_no_rollout_with_a_worker_shutdown_deadline(site, tmp_path, monkeypatch):
    target = tmp_path / "site.conf"
    target.write_text(site)
    monkeypatch.setattr(ext, "SITE", target)
    monkeypatch.setattr(ext, "run", lambda *a, **k: "worker_shutdown_timeout 5s;")
    with pytest.raises(SystemExit, match="drain time"):
        ext.switch(True)
    assert target.read_text() == site


def test_activation_keeps_primary_services_and_checks_the_deployed_revision(
    monkeypatch, site, tmp_path
):
    target = tmp_path / "site.conf"
    target.write_text(site)
    monkeypatch.setattr(ext, "SITE", target)
    monkeypatch.setattr(ext, "ROOT", tmp_path)
    monkeypatch.setattr(ext, "validate", lambda *a: None)
    monkeypatch.setattr(ext, "config", lambda k: "")
    monkeypatch.setattr(ext, "git", lambda *a: "candidate")
    monkeypatch.setattr(ext, "get", lambda u: '{"status":"ok"}')
    monkeypatch.setattr(ext, "build", lambda *a: tmp_path)
    monkeypatch.setattr(ext, "units", lambda *a: None)
    monkeypatch.setattr(ext, "run", lambda *a: None)
    monkeypatch.setattr(
        ext.shutil, "disk_usage", lambda *_: type("Usage", (), {"free": 12 * 1024**3})
    )
    observed = []
    monkeypatch.setattr(ext, "ready", lambda url, rev, *rest: observed.append((url, rev)))
    transitions = []
    monkeypatch.setattr(ext, "switch", transitions.append)
    calls = iter([[1, 2], [1, 2], [1, 2]])
    monkeypatch.setattr(ext, "pids", lambda: next(calls))
    ext.enable("base", "candidate")
    assert observed[0] == (ext.PUBLIC, "base")
    assert observed[-1] == (ext.PUBLIC, "candidate")
    assert transitions == [True]
    calls = iter([[1, 2], [1, 2], [2, 3]])
    with pytest.raises(SystemExit, match="primary services"):
        ext.enable("base", "candidate")
    assert transitions == [True, True, False]


def test_pin_and_unchanged_daemon_are_required(monkeypatch):
    base, target = "a" * 40, "b" * 40
    changed = set()
    pin = ":".join([base, "c" * 40, "d" * 40, "e" * 40])
    trees = {
        "server": "c" * 40,
        "web": "d" * 40,
        "mobile": "e" * 40,
        "daemon": "f" * 40,
        "web/bun.lock": "1" * 40,
    }

    def git(*args):
        if args[0] == "diff":
            return "\n".join(changed) if "--name-only" in args else ""
        if args[1] == "HEAD":
            return target
        return trees[args[1].split(":")[1]]

    monkeypatch.setattr(ext, "git", git)
    monkeypatch.setattr(ext, "config", lambda k: "")
    with pytest.raises(SystemExit, match="pin"):
        ext.validate(base, target)
    monkeypatch.setattr(ext, "config", lambda k: pin if k == ext.PIN else "")
    ext.validate(base, target)
    changed.add("server/spawn_server/ws/daemon.py")
    with pytest.raises(SystemExit, match="other server"):
        ext.validate(base, target)
    changed.clear()
    monkeypatch.setattr(ext, "git", lambda *a: "new" if a[-1] == target + ":daemon" else git(*a))
    with pytest.raises(SystemExit, match="update daemons"):
        ext.validate(base, target)
