"""The routes the daemon calls, held to the routes this server serves.

`proto/daemon-routes.json` is the list `daemon/src/routes.rs` is pinned to, so
renaming or dropping one of these here fails before a daemon or its `spawnd
doctor` meets the 404. An installed daemon outlives a deploy: a route on the
list stays served until no supported daemon calls it.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from starlette.routing import Match

from spawn_server.main import create_app
from spawn_server.routes import support_log

ROUTES = json.loads((Path(__file__).parents[2] / "proto" / "daemon-routes.json").read_text())


def _shape(path: str) -> str:
    """A path template with its parameter names forgotten."""
    return re.sub(r"\{[^}]*\}", "{}", path)


def _served_by(method: str, path: str) -> str | None:
    """The template of the route that answers, the way the app picks it."""
    scope = {
        "type": "websocket" if method == "WEBSOCKET" else "http",
        "method": method,
        "path": re.sub(r"\{[^}]*\}", "sample", path),
        "root_path": "",
        "headers": [],
    }
    # The support log's routes join the app when it starts, if it has storage.
    for route in [*create_app().routes, *support_log.router.routes]:
        if route.matches(scope)[0] is Match.FULL:
            return route.path
    return None


@pytest.mark.parametrize("route", ROUTES, ids=lambda route: f"{route['method']} {route['path']}")
def test_every_route_the_daemon_calls_is_served(route):
    served = _served_by(route["method"], route["path"])
    assert served is not None, "the daemon calls this route and the server does not serve it"
    assert _shape(served) == _shape(route["path"]), f"{served} answers in its place"


def test_the_contract_notices_routes_that_are_not_there():
    # The two `spawnd doctor` once asked for. The second is answered, by the
    # route for a host whose id is "self".
    assert _served_by("GET", "/api/health") is None
    assert _served_by("GET", "/api/hosts/self") == "/api/hosts/{host_id}"
