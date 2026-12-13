"""HTTP-only mount for a rolling introduction of identity codes.

The one session broker keeps every live socket. This mount only serves the
new routes and this build's release metadata. It cannot accept a WebSocket,
own a host, run background jobs or issue daemon updates.
"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from .db import dispose_engine, init_engine
from .redis import lifespan_shutdown, lifespan_startup
from .routes import identity_codes, release


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    init_engine()
    await lifespan_startup()
    try:
        yield
    finally:
        await lifespan_shutdown()
        await dispose_engine()


app = FastAPI(lifespan=lifespan, openapi_url=None)
app.include_router(identity_codes.router)
app.include_router(release.router)
