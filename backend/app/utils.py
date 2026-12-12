"""Small helpers shared by the backend modules."""

from __future__ import annotations

import secrets


def new_id() -> str:
    """Unguessable URL-safe id (72 bits); room links rely on it being secret."""
    return secrets.token_urlsafe(9)


def new_token() -> str:
    return secrets.token_urlsafe(24)
