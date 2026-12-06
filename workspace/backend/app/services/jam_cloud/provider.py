"""The cloud provider that runs jam copies. Acenta is the first; another provider
implements the same four calls (start_run, cancel_run, credits, enabled)."""
from typing import Optional

import httpx

from app.config import config

RUNS_PATH = "/api/integrations/openagents/runs"
CREDITS_PATH = "/api/integrations/openagents/credits"
NAME = "acenta"


class ProviderError(Exception):
    """The provider could not be reached or answered with an error we can't act on."""


class ProviderRefused(Exception):
    """The provider declined this run for a reason the person can act on (no credits, busy)."""
    def __init__(self, code: str, message: str, data: Optional[dict] = None, status: int = 0):
        super().__init__(message)
        self.code, self.message, self.data, self.status = code, message, data or {}, status


def enabled() -> bool:
    return bool(config.ACENTA_API_URL and config.ACENTA_INTEGRATION_SECRET)


def _request(method: str, path: str, **kwargs):
    try:
        return httpx.request(method, config.ACENTA_API_URL.rstrip("/") + path, timeout=20,
                             headers={"Authorization": f"Bearer {config.ACENTA_INTEGRATION_SECRET}"}, **kwargs)
    except httpx.HTTPError:
        raise ProviderError("The cloud agent service could not be reached.") from None


def start_run(payload: dict) -> dict:
    """Start (or, with the same run_id, return) a run. Raises ProviderRefused / ProviderError."""
    response = _request("POST", RUNS_PATH, json=payload)
    if response.status_code in (200, 202):
        return response.json()
    detail = None
    try:
        detail = response.json().get("detail")
    except ValueError:
        pass
    if response.status_code in (402, 429) and isinstance(detail, dict) and detail.get("code"):
        raise ProviderRefused(detail["code"], detail.get("message") or "The cloud agent can't take this right now.", detail, response.status_code)
    raise ProviderError(f"The cloud agent service answered with an error ({response.status_code}).")


def get_run(run_id: str) -> Optional[dict]:
    response = _request("GET", f"{RUNS_PATH}/{run_id}")
    if response.status_code == 404:
        return None
    if response.status_code != 200:
        raise ProviderError(f"The cloud agent service answered with an error ({response.status_code}).")
    return response.json()


def cancel_run(run_id: str) -> None:
    try:
        _request("POST", f"{RUNS_PATH}/{run_id}/cancel")
    except ProviderError:
        pass  # it also ends by its own time limit


def credits(*, subject: str, email: str, trial_eligible: bool) -> dict:
    response = _request("GET", CREDITS_PATH, params={"subject": subject, "email": email, "trial_eligible": str(bool(trial_eligible)).lower()})
    if response.status_code != 200:
        raise ProviderError(f"The cloud agent service answered with an error ({response.status_code}).")
    return response.json()
