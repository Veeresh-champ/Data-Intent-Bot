"""OAuth 2.1 for the MCP endpoint: this API is the *resource server*.

The authorization server is the Better Auth service (``auth-service/``, the
official ``@better-auth/mcp`` plugin). This module only verifies what it issues.
It is turned on by ``MCP_RESOURCE_URL``, the public address of the MCP endpoint,
set to the same value in both services.

How an MCP client (Claude, ChatGPT, Cursor, VS Code ...) gets in, per the MCP
authorization spec:

1. It calls ``/api/mcp`` without a token and gets ``401`` with
   ``WWW-Authenticate: Bearer resource_metadata="<this API>/.well-known/oauth-protected-resource/api/mcp"``.
2. That document (RFC 9728) names the authorization server, whose metadata
   (RFC 8414) lists the register, authorize and token endpoints.
3. The client registers itself (RFC 7591), the person signs in and approves it,
   and the client exchanges the code with PKCE for an access token bound to
   ``MCP_RESOURCE_URL`` (RFC 8707).

Each access token is checked here, every request:

* signature against the auth service's published keys (JWKS, cached 5 minutes),
* ``typ`` = ``at+jwt`` and an ``azp`` claim, so a session or ID token signed
  with the same key is refused,
* issuer, audience (= ``MCP_RESOURCE_URL``), expiry (15 minutes by default),
* the person behind ``sub`` is looked up in the auth service (cached
  ``AUTH_SESSION_CACHE_SECONDS``), so a suspension or role change applies at once.

Personal API keys (``qc-...``) keep working next to OAuth for scripts and CI.
"""

import os
import threading
import time
from urllib.parse import urlsplit

import jwt

from backend import better_auth
from backend.config import settings
from backend.observability import logger

# Algorithms Better Auth's jwt() plugin can sign with; "none" and HMAC are never accepted.
ALGORITHMS = ["EdDSA", "ES256", "ES512", "RS256", "PS256"]
SCOPES = ["openid", "profile", "email", "offline_access"]
LEEWAY_SECONDS = 30

_jwks = {}
_jwks_lock = threading.Lock()
_people = {}
_people_lock = threading.Lock()


class InvalidToken(Exception):
    """The bearer token is not a valid access token for this resource."""


def resource_url():
    """The canonical MCP resource identifier, or '' when OAuth is off."""

    return os.getenv("MCP_RESOURCE_URL", "").strip().rstrip("/")


def enabled():
    return bool(resource_url())


def issuer():
    """Better Auth's issuer: the public site's /api/auth (MCP_OAUTH_ISSUER overrides)."""

    return (os.getenv("MCP_OAUTH_ISSUER", "").strip() or f"{settings.frontend_url.rstrip('/')}/api/auth").rstrip("/")


def jwks_url():
    """Keys are read from the auth service directly (no trip through the public site)."""

    return os.getenv("MCP_OAUTH_JWKS_URL", "").strip() or f"{settings.auth_service_url}/api/auth/jwks"


def metadata_path():
    """Where this API serves the protected resource metadata (RFC 9728 §3.1)."""

    path = urlsplit(resource_url()).path.rstrip("/")
    return f"/.well-known/oauth-protected-resource{path}"


def metadata_url():
    parts = urlsplit(resource_url())
    return f"{parts.scheme}://{parts.netloc}{metadata_path()}"


def protected_resource_metadata():
    """RFC 9728 document for the MCP endpoint."""

    return {
        "resource": resource_url(),
        "authorization_servers": [issuer()],
        "bearer_methods_supported": ["header"],
        "scopes_supported": SCOPES,
        "resource_name": "Queryable data (MCP)",
        "resource_documentation": f"{settings.frontend_url.rstrip('/')}/settings",
    }


def challenge(error=None, description=None):
    """``WWW-Authenticate`` value for a 401 from the MCP endpoint."""

    parts = ['Bearer realm="queryable-data"']
    if enabled():
        parts.append(f'resource_metadata="{metadata_url()}"')
        parts.append(f'scope="{" ".join(SCOPES)}"')
    if error:
        parts.append(f'error="{error}"')
    if description:
        parts.append(f'error_description="{description}"')
    return ", ".join(parts)


def _client():
    url = jwks_url()
    with _jwks_lock:
        client = _jwks.get(url)
        if client is None:
            client = jwt.PyJWKClient(url, cache_keys=True, lifespan=300, timeout=5)
            _jwks[url] = client
        return client


def looks_like_jwt(token):
    return token.count(".") == 2 and token.startswith("ey")


def verify(token):
    """Claims of a valid access token for this resource. Raises InvalidToken."""

    if not enabled():
        raise InvalidToken("OAuth is not enabled for this endpoint")
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as error:
        raise InvalidToken("malformed token") from error
    if str(header.get("typ", "")).lower() not in {"at+jwt", "application/at+jwt"}:
        raise InvalidToken("not an access token")
    if header.get("alg") not in ALGORITHMS:
        raise InvalidToken("unsupported signing algorithm")
    try:
        key = _client().get_signing_key_from_jwt(token)
    except jwt.PyJWKClientConnectionError as error:
        logger.warning("MCP OAuth: cannot read the signing keys: %s", error)
        raise InvalidToken("signing keys unavailable") from error
    except jwt.PyJWTError as error:
        raise InvalidToken("unknown signing key") from error
    try:
        claims = jwt.decode(
            token, key=key, algorithms=ALGORITHMS, audience=resource_url(), issuer=issuer(),
            leeway=LEEWAY_SECONDS, options={"require": ["exp", "iat", "iss", "aud", "sub"]},
        )
    except jwt.ExpiredSignatureError as error:
        raise InvalidToken("token expired") from error
    except jwt.PyJWTError as error:
        raise InvalidToken("token rejected") from error
    if not claims.get("azp"):
        raise InvalidToken("not an access token")
    return claims


def _person(user_id):
    """The Better Auth user behind ``sub`` (cached briefly), or None."""

    now = time.monotonic()
    with _people_lock:
        cached = _people.get(user_id)
        if cached and cached[0] > now:
            return cached[1]
    status, body = better_auth.call("GET", f"/internal/user?id={user_id}")
    if status == 404:
        person = None
    elif status != 200 or not (body.get("user") or {}).get("email"):
        logger.warning("auth service answered %s for an MCP token's user", status)
        raise InvalidToken("user lookup unavailable")
    else:
        person = body["user"]
    ttl = settings.auth_session_cache_seconds
    if ttl > 0:
        with _people_lock:
            if len(_people) > 5000:
                _people.clear()
            _people[user_id] = (now + ttl, person)
    return person


def forget(user_id=None):
    with _people_lock:
        if user_id is None:
            _people.clear()
        else:
            _people.pop(user_id, None)


def user_for(claims, users_collection):
    """The app user (same shape as a browser session) for verified claims, or None."""

    person = _person(str(claims["sub"]))
    if not person or person.get("banned"):
        return None
    record = better_auth._mirror(person, users_collection)  # noqa: SLF001 - same mirror as sessions
    if record.get("disabled"):
        return None
    return better_auth.build_user(record, "oauth", oauth_client=claims.get("azp"),
                                  scopes=str(claims.get("scope", "")).split())
