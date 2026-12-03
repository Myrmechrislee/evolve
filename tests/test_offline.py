import json
from uuid import uuid4

from evolve.utils import user_today


def test_offline_session_requires_sign_in_and_uses_current_account(client, make_user, sign_in, app):
    assert client.get("/api/offline/session").status_code == 401
    first = make_user(onboarded=False)
    sign_in(first)
    response = client.get("/api/offline/session")
    assert response.status_code == 200
    assert response.json["owner"] == str(first["_id"])
    assert response.json["csrf_token"]
    assert response.headers["Cache-Control"] == "no-store"
    other = make_user("auth0|other")
    sign_in(other)
    assert client.get("/api/offline/session").json["owner"] == str(other["_id"])


def test_offline_worker_and_private_page_headers(client, make_user, sign_in):
    worker = client.get("/service-worker.js")
    assert worker.status_code == 200
    assert worker.headers["Service-Worker-Allowed"] == "/"
    assert worker.headers["Cache-Control"] == "no-cache"
    assert b"EVOLVE_SYNC" in worker.data
    assert client.get("/").headers.get("X-Evolve-Offline-Owner") is None
    first = make_user()
    sign_in(first)
    page = client.get("/dashboard")
    assert page.status_code == 200
    assert page.headers["X-Evolve-Offline-Owner"] == str(first["_id"])
    assert page.headers["Cache-Control"] == "no-store"
    assert b"offline.js" in page.data
    other = make_user("auth0|other")
    sign_in(other)
    assert client.get("/dashboard").headers["X-Evolve-Offline-Owner"] == str(other["_id"])


def test_replayed_manual_plan_creation_is_idempotent(client, db, make_user, sign_in, payload, app):
    user = make_user()
    sign_in(user)
    app.config["WTF_CSRF_ENABLED"] = True
    token = client.get("/api/offline/session").json["csrf_token"]
    request_id = str(uuid4())
    data = {"csrf_token": token, "request_id": request_id, "version": "0",
            "start_date": user_today(user).isoformat(), "plan_payload": json.dumps(payload)}
    first = client.post("/plans/new", data=data)
    second = client.post("/plans/new", data=data)
    assert first.status_code == second.status_code == 302
    assert first.headers["Location"] == second.headers["Location"]
    assert db.plans.count_documents({"user_id": user["sub"]}) == 1
    other = make_user("auth0|other")
    sign_in(other)
    data["csrf_token"] = client.get("/api/offline/session").json["csrf_token"]
    assert client.post("/plans/new", data=data).status_code == 302
    assert db.plans.count_documents({"user_id": other["sub"]}) == 1


def test_json_signout_clears_device_storage(client, make_user, sign_in):
    sign_in(make_user())
    response = client.post("/auth/logout", headers={"Accept": "application/json"})
    assert response.status_code == 200
    assert response.json == {"redirect_url": "/"}
    assert response.headers["Clear-Site-Data"] == '"storage"'
    assert client.get("/api/offline/session").status_code == 401
