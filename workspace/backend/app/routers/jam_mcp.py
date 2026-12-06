"""Remote MCP server for OpenAgents Jam (`POST /jam/mcp`; https://jam.openagents.org/mcp hosted).

Same transport and sign-in as the agent hub's `/mcp` (stateless Streamable
HTTP, OAuth 2.1 from routers/oauth.py or a personal API key); its own tools,
in app/services/jam_mcp.py. Unauthenticated requests get 401 with a
`WWW-Authenticate` header pointing at this resource's metadata.
"""
import json
import logging
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, Header, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.config import config
from app.database import get_db
from app.routers.mcp import SUPPORTED_VERSIONS, _rpc_error, _rpc_result, _tool_result
from app.routers.oauth import SCOPE
from app.services import jam_mcp
from app.services.hub_auth import resolve_hub_credential

logger = logging.getLogger(__name__)
router = APIRouter(tags=["Jam MCP"])


def resource_metadata() -> dict:
    hub = config.HUB_PUBLIC_BASE.rstrip("/")
    return {
        "resource": jam_mcp.mcp_url(),
        "authorization_servers": [hub],
        "bearer_methods_supported": ["header"],
        "scopes_supported": [SCOPE],
        "resource_name": "OpenAgents Jam",
        "resource_documentation": "https://openagents.org/jam",
    }


def _metadata_url() -> str:
    host = config.JAM_HOST
    if host:
        return f"https://{host}/.well-known/oauth-protected-resource/mcp"
    return f"{config.HUB_PUBLIC_BASE.rstrip('/')}/.well-known/oauth-protected-resource/jam/mcp"


def _unauthorized():
    return JSONResponse(
        status_code=401,
        content={"code": 401, "message": "Sign in to OpenAgents to use OpenAgents Jam"},
        headers={"WWW-Authenticate": f'Bearer resource_metadata="{_metadata_url()}", scope="{SCOPE}"'},
    )


@router.get("/.well-known/oauth-protected-resource/jam/mcp")
def jam_resource_metadata():
    return resource_metadata()


def handle_message(db, user, credential, background_tasks, message) -> Optional[dict]:
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
        return _rpc_error(message.get("id") if isinstance(message, dict) else None, -32600, "Invalid request")
    method, msg_id = message["method"], message.get("id")
    if "id" not in message:
        return None
    params = message.get("params") or {}
    if method == "initialize":
        requested = params.get("protocolVersion")
        return _rpc_result(msg_id, {
            "protocolVersion": requested if requested in SUPPORTED_VERSIONS else SUPPORTED_VERSIONS[0],
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": jam_mcp.SERVER_INFO,
            "instructions": jam_mcp.instructions(),
        })
    if method == "ping":
        return _rpc_result(msg_id, {})
    if method == "tools/list":
        return _rpc_result(msg_id, {"tools": jam_mcp.tools()})
    if method == "tools/call":
        name, args = params.get("name"), params.get("arguments") or {}
        if not isinstance(args, dict):
            return _rpc_error(msg_id, -32602, "arguments must be an object")
        if name not in {t["name"] for t in jam_mcp.tools()}:
            return _rpc_error(msg_id, -32602, f"Unknown tool: {name}")
        via = credential.name if credential.kind == "oauth" else f"API key “{credential.name}”"
        try:
            return _rpc_result(msg_id, _tool_result(jam_mcp.call(db, user, name, args, background_tasks, via)))
        except jam_mcp.JamToolError as e:
            db.rollback()
            return _rpc_result(msg_id, _tool_result(str(e), is_error=True))
        except Exception:
            logger.exception("jam mcp: tool %s failed", name)
            db.rollback()
            return _rpc_result(msg_id, _tool_result("OpenAgents hit an internal error. Try again shortly.", is_error=True))
    if method in ("resources/list", "prompts/list"):
        return _rpc_result(msg_id, {method.split("/")[0]: []})
    return _rpc_error(msg_id, -32601, f"Method not found: {method}")


@router.post("/jam/mcp")
async def jam_mcp_post(request: Request, background_tasks: BackgroundTasks, db: Session = Depends(get_db),
                       authorization: Optional[str] = Header(None)):
    raw = await request.body()

    def run():
        found = resolve_hub_credential(db, authorization)
        if not found:
            return _unauthorized()
        try:
            message = json.loads(raw)
        except ValueError:
            return JSONResponse(status_code=400, content=_rpc_error(None, -32700, "Parse error"))
        if isinstance(message, list):
            return JSONResponse(status_code=400, content=_rpc_error(None, -32600, "Batching is not supported"))
        reply = handle_message(db, *found, background_tasks, message)
        return Response(status_code=202) if reply is None else JSONResponse(reply)

    return await run_in_threadpool(run)


@router.get("/jam/mcp")
def jam_mcp_get():
    return Response(status_code=405, headers={"Allow": "POST"})


@router.delete("/jam/mcp")
def jam_mcp_delete():
    return Response(status_code=405, headers={"Allow": "POST"})
