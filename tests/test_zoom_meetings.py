"""Zoom OAuth and meeting creation (backend/zoom_meetings.py).

Every call to Zoom is replaced by a fake: these tests check our side of the
flow (state, token storage, refresh, errors), not Zoom itself. A live check
needs real Zoom app credentials.
"""

from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from backend import zoom_meetings

TOKENS = {"access_token": "access-1", "refresh_token": "refresh-1", "expires_in": 3600, "scope": "meeting:write:meeting"}


class FakeZoom:
    def __init__(self):
        self.calls = []
        self.api_responses = []
        self.token_response = httpx.Response(200, json=TOKENS)

    def post(self, url, **kwargs):
        self.calls.append(("POST", url, kwargs))
        if url == zoom_meetings.TOKEN_URL:
            return self.token_response
        return httpx.Response(200, json={"status": "success"})

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        return self.api_responses.pop(0)


@pytest.fixture()
def zoom(monkeypatch, logged_in):
    fake = FakeZoom()
    monkeypatch.setattr(zoom_meetings.httpx, "post", fake.post)
    monkeypatch.setattr(zoom_meetings.httpx, "request", fake.request)
    monkeypatch.setenv("ZOOM_CLIENT_ID", "client-id")
    monkeypatch.setenv("ZOOM_CLIENT_SECRET", "client-secret")
    monkeypatch.setenv("ZOOM_REDIRECT_URI", "https://app.example/api/integrations/zoom/callback")
    zoom_meetings.connections.delete_many({})
    zoom_meetings.states.delete_many({})
    yield fake
    zoom_meetings.connections.delete_many({})
    zoom_meetings.states.delete_many({})


def _connect(client):
    url = client.get("/api/integrations/zoom/connect").json()["url"]
    state = parse_qs(urlparse(url).query)["state"][0]
    return client.get("/api/integrations/zoom/callback", params={"code": "code-1", "state": state}, follow_redirects=False)


def test_not_configured_shows_setup_state(logged_in, monkeypatch):
    for name in ("ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_REDIRECT_URI"):
        monkeypatch.delenv(name, raising=False)
    body = logged_in.get("/api/integrations/zoom/status").json()
    assert body["configured"] is False and body["connected"] is False
    assert "not configured" in body["message"]
    assert body["scheduler_url"] is None  # no booking page unless ZOOM_SCHEDULER_URL is set
    assert logged_in.get("/api/integrations/zoom/connect").status_code == 503
    assert logged_in.post("/api/integrations/zoom/meetings", json={
        "topic": "x", "start_time": "2030-01-01T10:00"}).status_code == 503


def test_connect_uses_documented_authorize_url_and_one_time_state(zoom, logged_in):
    url = logged_in.get("/api/integrations/zoom/connect").json()["url"]
    parsed = urlparse(url)
    query = parse_qs(parsed.query)
    assert f"{parsed.scheme}://{parsed.netloc}{parsed.path}" == zoom_meetings.AUTHORIZE_URL
    assert query["response_type"] == ["code"] and query["client_id"] == ["client-id"]
    assert len(query["state"][0]) >= 32

    done = logged_in.get("/api/integrations/zoom/callback", params={"code": "c", "state": query["state"][0]},
                         follow_redirects=False)
    assert done.status_code == 302 and done.headers["location"].endswith("?zoom=connected")
    token_call = next(c for c in zoom.calls if c[1] == zoom_meetings.TOKEN_URL)
    assert token_call[2]["data"]["grant_type"] == "authorization_code"
    assert token_call[2]["headers"]["Authorization"].startswith("Basic ")
    # The state works once only.
    again = logged_in.get("/api/integrations/zoom/callback", params={"code": "c", "state": query["state"][0]},
                          follow_redirects=False)
    assert again.headers["location"].endswith("?zoom=invalid_state")


def test_tokens_are_encrypted_and_never_returned(zoom, logged_in):
    _connect(logged_in)
    stored = zoom_meetings.connections.find_one({"username": "tester"})
    assert stored["access_token"] != "access-1" and stored["refresh_token"] != "refresh-1"
    status = logged_in.get("/api/integrations/zoom/status")
    assert status.json()["connected"] is True
    assert "access-1" not in status.text and "refresh-1" not in status.text


def test_forged_or_expired_state_is_refused(zoom, logged_in):
    assert logged_in.get("/api/integrations/zoom/callback", params={"code": "c", "state": "made-up"},
                         follow_redirects=False).headers["location"].endswith("?zoom=invalid_state")
    url = logged_in.get("/api/integrations/zoom/connect").json()["url"]
    state = parse_qs(urlparse(url).query)["state"][0]
    zoom_meetings.states.update_many({}, {"$set": {"expires_at": datetime.now(timezone.utc) - timedelta(minutes=1)}})
    assert logged_in.get("/api/integrations/zoom/callback", params={"code": "c", "state": state},
                         follow_redirects=False).headers["location"].endswith("?zoom=invalid_state")
    assert zoom_meetings.connections.count_documents({}) == 0


def test_create_meeting_reports_success_only_on_201(zoom, logged_in):
    _connect(logged_in)
    zoom.api_responses.append(httpx.Response(201, json={
        "id": 123, "topic": "Pipeline review", "start_time": "2030-01-01T04:30:00Z", "timezone": "Asia/Kolkata",
        "duration": 45, "join_url": "https://zoom.us/j/123", "start_url": "https://zoom.us/s/secret-host-link"}))
    created = logged_in.post("/api/integrations/zoom/meetings", json={
        "topic": "Pipeline review", "start_time": "2030-01-01T10:00", "timezone": "Asia/Kolkata", "duration": 45,
        "invitees": ["a@x.example", "A@x.example"], "passcode": "abc123"})
    assert created.status_code == 201, created.text
    meeting = created.json()["meeting"]
    assert meeting["join_url"] == "https://zoom.us/j/123"
    assert "start_url" not in meeting  # the host link is not passed to the browser
    method, url, kwargs = zoom.calls[-1]
    assert method == "POST" and url == "https://api.zoom.us/v2/users/me/meetings"
    body = kwargs["json"]
    assert body["type"] == 2 and body["start_time"] == "2030-01-01T10:00:00" and body["timezone"] == "Asia/Kolkata"
    assert body["settings"]["meeting_invitees"] == [{"email": "a@x.example"}]
    assert body["password"] == "abc123"

    zoom.api_responses.append(httpx.Response(500, json={"message": "boom"}))
    failed = logged_in.post("/api/integrations/zoom/meetings", json={"topic": "x", "start_time": "2030-01-01T10:00"})
    assert failed.status_code == 502 and "created" not in failed.text


def test_input_is_validated(zoom, logged_in):
    _connect(logged_in)
    assert logged_in.post("/api/integrations/zoom/meetings", json={
        "topic": "x", "start_time": "2030-01-01T10:00", "timezone": "Mars/Base"}).status_code == 422
    assert logged_in.post("/api/integrations/zoom/meetings", json={
        "topic": "x", "start_time": "2030-01-01T10:00", "invitees": ["not-an-email"]}).status_code == 422
    assert logged_in.post("/api/integrations/zoom/meetings", json={
        "topic": "x", "start_time": "2001-01-01T10:00"}).status_code == 400


def test_expired_token_is_refreshed_and_rotated(zoom, logged_in):
    _connect(logged_in)
    zoom_meetings.connections.update_one({}, {"$set": {"expires_at": datetime.now(timezone.utc) - timedelta(seconds=1)}})
    zoom.token_response = httpx.Response(200, json={**TOKENS, "access_token": "access-2", "refresh_token": "refresh-2"})
    zoom.api_responses.append(httpx.Response(200, json={"meetings": [{"id": 1, "topic": "A", "join_url": "https://zoom.us/j/1"}]}))
    listed = logged_in.get("/api/integrations/zoom/meetings")
    assert listed.status_code == 200 and listed.json()["meetings"][0]["id"] == 1
    refresh = [c for c in zoom.calls if c[1] == zoom_meetings.TOKEN_URL][-1]
    assert refresh[2]["data"] == {"grant_type": "refresh_token", "refresh_token": "refresh-1"}
    stored = zoom_meetings.connections.find_one({})
    assert zoom_meetings._open(stored["refresh_token"]) == "refresh-2"
    assert zoom.calls[-1][2]["headers"]["Authorization"] == "Bearer access-2"


def test_rejected_token_is_refreshed_once_then_retried(zoom, logged_in):
    _connect(logged_in)
    zoom.api_responses += [httpx.Response(401, json={"message": "expired"}), httpx.Response(200, json={"meetings": []})]
    assert logged_in.get("/api/integrations/zoom/meetings").status_code == 200


def test_rate_limit_and_revoked_refresh(zoom, logged_in):
    _connect(logged_in)
    zoom.api_responses.append(httpx.Response(429, json={"message": "slow down"}))
    limited = logged_in.get("/api/integrations/zoom/meetings")
    assert limited.status_code == 429 and limited.json()["detail"]["code"] == "zoom_rate_limited"

    zoom_meetings.connections.update_one({}, {"$set": {"expires_at": datetime.now(timezone.utc) - timedelta(seconds=1)}})
    zoom.token_response = httpx.Response(401, json={"error": "invalid_grant"})
    gone = logged_in.get("/api/integrations/zoom/meetings")
    assert gone.status_code == 409 and gone.json()["detail"]["code"] == "zoom_reconnect"
    assert zoom_meetings.connections.count_documents({}) == 0


def test_disconnect_revokes_and_forgets(zoom, logged_in):
    _connect(logged_in)
    assert logged_in.delete("/api/integrations/zoom/connection").json() == {"connected": False}
    assert any(c[1] == zoom_meetings.REVOKE_URL for c in zoom.calls)
    assert zoom_meetings.connections.count_documents({}) == 0


def test_needs_sign_in(app_client):
    assert app_client.get("/api/integrations/zoom/status").status_code == 401
