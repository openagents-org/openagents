"""Anthropic/Bedrock providers must convert OpenAI-style tool messages."""

import json
import sys
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from openagents.lms.providers import AnthropicProvider, BedrockProvider

HISTORY = [
    {"role": "system", "content": "sys"},
    {"role": "user", "content": "weather?"},
    {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": "toolu_1",
                "type": "function",
                "function": {"name": "get_weather", "arguments": '{"city": "Paris"}'},
            }
        ],
    },
    {"role": "tool", "tool_call_id": "toolu_1", "content": "sunny"},
]


def test_converts_tool_messages():
    from openagents.lms.providers import _to_anthropic_messages

    system, msgs = _to_anthropic_messages(HISTORY)
    assert system == "sys"
    assert msgs[1] == {
        "role": "assistant",
        "content": [
            {
                "type": "tool_use",
                "id": "toolu_1",
                "name": "get_weather",
                "input": {"city": "Paris"},
            }
        ],
    }
    assert msgs[2] == {
        "role": "user",
        "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "sunny"}],
    }


def test_consecutive_tool_results_share_one_user_message():
    from openagents.lms.providers import _to_anthropic_messages

    history = HISTORY + [{"role": "tool", "tool_call_id": "toolu_2", "content": "x"}]
    _, msgs = _to_anthropic_messages(history)
    assert len(msgs[-1]["content"]) == 2


@pytest.mark.asyncio
async def test_anthropic_provider_sends_converted_messages():
    provider = AnthropicProvider(model_name="claude-x", api_key="k")
    response = MagicMock(content=[], usage=None)
    provider.client = MagicMock()
    provider.client.messages.create = AsyncMock(return_value=response)
    await provider.chat_completion(HISTORY)
    sent = provider.client.messages.create.call_args.kwargs["messages"]
    assert sent[1]["content"][0]["type"] == "tool_use"
    assert sent[2]["content"][0]["type"] == "tool_result"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("arguments", "expected_input", "tool_result"),
    [
        ('{"city": "Paris"}', {"city": "Paris"}, "sunny"),
        ('{"city":', {}, "Error: invalid JSON arguments"),
    ],
    ids=["valid-arguments", "malformed-arguments"],
)
async def test_bedrock_invoke_model_sends_converted_messages(
    monkeypatch, arguments, expected_input, tool_result
):
    """Verify the serialized Claude request at the aioboto3 client boundary."""
    monkeypatch.delenv("AWS_BEARER_TOKEN_BEDROCK", raising=False)
    session = MagicMock()
    monkeypatch.setitem(sys.modules, "aioboto3", SimpleNamespace(Session=lambda: session))
    client = session.client.return_value.__aenter__.return_value
    client.invoke_model = AsyncMock(side_effect=RuntimeError("stop at invoke_model"))

    model = "anthropic.claude-3-haiku-20240307-v1:0"
    provider = BedrockProvider(model_name=model, region="us-east-1")
    history = deepcopy(HISTORY)
    history[2]["tool_calls"][0]["function"]["arguments"] = arguments
    history[2]["tool_calls"].append(
        {"id": "toolu_2", "name": "get_time", "arguments": "{}"}
    )
    history[3]["content"] = tool_result
    history.append({"role": "tool", "tool_call_id": "toolu_2", "content": "noon"})
    tools = [
        {"name": "get_weather", "input_schema": {"type": "object"}},
        {"name": "get_time", "input_schema": {"type": "object"}},
    ]

    with pytest.raises(RuntimeError, match="stop at invoke_model"):
        await provider.chat_completion(history, tools)

    session.client.assert_called_once_with("bedrock-runtime", region_name="us-east-1")
    client.invoke_model.assert_awaited_once()
    request = client.invoke_model.call_args.kwargs
    assert request["modelId"] == model
    assert json.loads(request["body"]) == {
        "anthropic_version": "bedrock-2023-05-31",
        "max_tokens": 4096,
        "system": "sys",
        "tools": tools,
        "messages": [
            {"role": "user", "content": "weather?"},
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "tool_use",
                        "id": "toolu_1",
                        "name": "get_weather",
                        "input": expected_input,
                    },
                    {"type": "tool_use", "id": "toolu_2", "name": "get_time", "input": {}},
                ],
            },
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_1", "content": tool_result},
                    {"type": "tool_result", "tool_use_id": "toolu_2", "content": "noon"},
                ],
            },
        ],
    }
