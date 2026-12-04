# -*- coding: utf-8 -*-
"""Personal invite links (see app/services/referrals.py). Hosted openagents.org only.

GET  /v1/referrals/me     the signed-in account's invite code, its link, and how
                          many accounts signed up through it.
POST /v1/referrals/claim  {code}: credit the code's owner with this newly created
                          account. Answers {"status": ...}; only "claimed" records
                          anything, every other status is final for that code.
"""

import logging
from typing import Optional

from fastapi import APIRouter, Depends, Header, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.access import resolve_current_user
from app.database import get_db
from app.response import ResponseCode, json_response, success_response
from app.services import referrals

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/v1/referrals", tags=["referrals"])


class ClaimBody(BaseModel):
    code: str = Field(min_length=1, max_length=64)


@router.get("/me")
def my_invite_link(
    response: Response,
    authorization: Optional[str] = Header(None),
    db: Session = Depends(get_db),
):
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign-in required")
    payload = referrals.summary(db, user)
    db.commit()  # the user upsert, and the profile address made on first need
    response.headers["Cache-Control"] = "private, no-store"
    return success_response(payload)


@router.post("/claim")
def claim_invite(
    body: ClaimBody,
    authorization: Optional[str] = Header(None),
    db: Session = Depends(get_db),
):
    user = resolve_current_user(db, authorization)
    if not user:
        return json_response(ResponseCode.UNAUTHORIZED, "Sign-in required")
    status = referrals.claim(db, user, body.code)
    db.commit()
    if status == referrals.CLAIMED:
        logger.info("referrals: account %s joined through invite code %s", user.id, body.code.strip().lower())
    return success_response({"status": status})
