# -*- coding: utf-8 -*-
"""API credits campaign endpoints (see app/services/campaign.py).

GET /v1/campaign/status — the signed-in user's milestone checklist, API key
and gateway usage. First call lazily provisions the gateway key, which is the
signup milestone. Returns {"enabled": false} when the campaign is off
(self-hosted default) so the frontend hides the UI entirely.
"""

import time
from typing import Optional

import httpx
from fastapi import APIRouter, Depends, Header
from sqlalchemy.orm import Session

from app.access import extract_bearer, resolve_current_user
from app.firebase_auth import looks_like_workspace_session, verify_identity_claims
from app.config import config
from app.database import get_db
from app.response import ResponseCode, json_response, success_response
from app.services import campaign

router = APIRouter(prefix="/v1/campaign", tags=["campaign"])

# The gateway's model catalog changes rarely — cache it in-process so the
# "show all models" expander doesn't fan every click out to the gateway.
_models_cache: dict = {"at": 0.0, "ids": []}
_MODELS_TTL_S = 600


@router.get("/status")
def campaign_status(
    authorization: Optional[str] = Header(None),
    db: Session = Depends(get_db),
):
    if not campaign.enabled():
        # Ended campaign: existing key holders still see their key and balance.
        user = resolve_current_user(db, authorization) if campaign.holders_visible() else None
        return success_response(campaign.ended_payload(db, user) if user else {"enabled": False})
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign-in required")
    db.commit()  # persist any user upsert from resolve_current_user
    if campaign.ineligible_reason(user) == "unverified":
        # The token didn't vouch for the address — ask openagents.org before
        # showing the verify wall. (A workspace session means nothing there;
        # the service then asks with a token of its own.)
        campaign.sync_email_verification(db, user, extract_bearer(authorization))
    # Keys are minted here only. A raw Firebase bearer may belong to an account
    # created straight in Firebase, skipping openagents.org sign-up (captcha,
    # per-IP cap): require openagents.org to know the account before minting.
    # Workspace sessions come from the openagents.org hand-off (or Apple), so
    # they are trusted as before.
    confirmed = True
    if db.get(campaign.CampaignAccount, user.id) is None:
        bearer = extract_bearer(authorization)
        if bearer and not looks_like_workspace_session(bearer):
            claims = verify_identity_claims(bearer) or {}
            if claims.get("provider") == "firebase":
                confirmed = campaign.account_api_confirms(bearer) is True
    return success_response(campaign.status_payload(db, user, account_confirmed=confirmed))


@router.post("/resend-verification")
def resend_verification(
    authorization: Optional[str] = Header(None),
    db: Session = Depends(get_db),
):
    """Send the confirmation link again for the signed-in account. Asked here,
    not from the browser: openagents.org cannot read a workspace session."""
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign-in required")
    db.commit()
    result = campaign.resend_verification(db, user, extract_bearer(authorization))
    if result is None:
        return json_response(ResponseCode.INTERNAL_ERROR, "The email could not be sent right now.")
    return success_response(result)


@router.get("/models")
def campaign_models(
    authorization: Optional[str] = Header(None),
    db: Session = Depends(get_db),
):
    """Model ids available on the campaign gateway (proxied — the gateway has
    no CORS, so the browser can't ask it directly)."""
    if not campaign.enabled() and not campaign.holders_visible():
        return success_response({"models": []})
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign-in required")
    if not campaign.enabled() and db.get(campaign.CampaignAccount, user.id) is None:
        return success_response({"models": []})
    now = time.time()
    if now - _models_cache["at"] > _MODELS_TTL_S or not _models_cache["ids"]:
        try:
            r = httpx.get(f"{config.CAMPAIGN_GATEWAY_URL}/v1/models", timeout=10.0)
            r.raise_for_status()
            ids = sorted(
                m.get("id") for m in r.json().get("data", []) if m.get("id")
            )
            if ids:
                _models_cache["ids"] = ids
                _models_cache["at"] = now
        except Exception:  # noqa: BLE001 — serve the stale list if any
            pass
    return success_response({"models": _models_cache["ids"]})
