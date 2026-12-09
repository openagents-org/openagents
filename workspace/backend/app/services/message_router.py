"""Dedicated OpenAI-compatible client for message classification, completion handoffs,
approval-policy matching and agent-description drafting."""
from functools import lru_cache


@lru_cache(maxsize=1)
def get_client(base_url, api_key):
    from openai import OpenAI

    if not base_url or not api_key:
        raise ValueError("Message router requires its own endpoint and API key")
    return OpenAI(base_url=base_url, api_key=api_key, timeout=15, max_retries=0)


def _create(messages, max_tokens, timeout, **extra):
    from app.config import config

    if not config.MESSAGE_ROUTER_MODEL:
        raise ValueError("Dedicated message router is not configured")
    client = get_client(config.MESSAGE_ROUTER_BASE_URL, config.MESSAGE_ROUTER_API_KEY)
    return client.with_options(timeout=timeout, max_retries=0).chat.completions.create(
        model=config.MESSAGE_ROUTER_MODEL, max_tokens=max_tokens, temperature=0, messages=messages, **extra)


def dedicated_policy_labels(messages, min_no_match, timeout=10):
    """Approval-policy labels from the dedicated model, gated on its confidence.

    Returns (labels, text). A ``no_match`` drops an approval safeguard, so it is kept only when
    the model put at least ``min_no_match`` probability on it; otherwise it becomes ``uncertain``.
    Raises if the answer is not a JSON object.
    """
    import json
    import math

    response = _create(messages, 400, timeout, logprobs=True, top_logprobs=20)
    choice = response.choices[0]
    text = (choice.message.content or "").strip()
    labels = json.loads(text)
    if not isinstance(labels, dict):
        raise ValueError("labels must be a JSON object")
    # Probability of no_match at the first token of each value, in output order.
    p_no_match, seen = [], ""
    for item in (getattr(choice.logprobs, "content", None) or []):
        if seen.endswith('": "'):
            p_no_match.append(sum(math.exp(alt.logprob) for alt in (item.top_logprobs or [])
                                  if alt.token and "no_match".startswith(alt.token)))
        seen += item.token
    gated = {}
    for i, (key, value) in enumerate(labels.items()):
        if value == "no_match" and (i >= len(p_no_match) or p_no_match[i] < min_no_match):
            value = "uncertain"
        gated[key] = value
    return gated, text


def dedicated_text(messages, max_tokens, timeout=10):
    """One greedy chat completion on the dedicated model; raises if it is not configured or fails.

    Callers validate the text and fall back to ROUTER_LLM on any exception. Never log prompts
    or provider errors: they contain workspace data.
    """
    response = _create(messages, max_tokens, timeout)
    return (response.choices[0].message.content or "").strip()
