"""Dedicated OpenAI-compatible client for message classification, completion handoffs,
approval-policy matching and agent-description drafting."""
from functools import lru_cache


@lru_cache(maxsize=1)
def get_client(base_url, api_key):
    from openai import OpenAI

    if not base_url or not api_key:
        raise ValueError("Message router requires its own endpoint and API key")
    return OpenAI(base_url=base_url, api_key=api_key, timeout=15, max_retries=0)


def dedicated_text(messages, max_tokens, timeout=10):
    """One greedy chat completion on the dedicated model; raises if it is not configured or fails.

    Callers validate the text and fall back to ROUTER_LLM on any exception. Never log prompts
    or provider errors: they contain workspace data.
    """
    from app.config import config

    if not config.MESSAGE_ROUTER_MODEL:
        raise ValueError("Dedicated message router is not configured")
    client = get_client(config.MESSAGE_ROUTER_BASE_URL, config.MESSAGE_ROUTER_API_KEY)
    response = client.with_options(timeout=timeout, max_retries=0).chat.completions.create(
        model=config.MESSAGE_ROUTER_MODEL, max_tokens=max_tokens, temperature=0, messages=messages)
    return (response.choices[0].message.content or "").strip()
