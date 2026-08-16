"""Regression guards for MiniMax-M3 Anthropic-compatible thinking replay.

MiniMax's Anthropic endpoint returns provider-signed ``thinking`` blocks and
accepts those same blocks on later requests. Treating MiniMax as a generic
third-party endpoint strips the blocks from history, which makes later turns
lose thinking despite ``thinking`` still being enabled in the request.
"""

from agent.anthropic_adapter import THINKING_BUDGET
from types import SimpleNamespace


def test_minimax_anthropic_endpoint_detection_has_host_and_path_boundaries() -> None:
    from agent.anthropic_adapter import _is_minimax_anthropic_endpoint

    assert _is_minimax_anthropic_endpoint("https://api.minimax.io/anthropic") is True
    assert _is_minimax_anthropic_endpoint("https://api.minimax.io/anthropic/") is True
    assert _is_minimax_anthropic_endpoint("https://api.minimax.io/anthropic/v1") is True
    assert _is_minimax_anthropic_endpoint("https://api.minimaxi.com/anthropic") is True
    assert _is_minimax_anthropic_endpoint("https://api.minimaxi.com/anthropic/v1") is True

    assert _is_minimax_anthropic_endpoint("https://api.minimax.io/v1") is False
    assert _is_minimax_anthropic_endpoint("https://api.minimax.io/anthropicx") is False
    assert _is_minimax_anthropic_endpoint("https://evil-api.minimax.io/anthropic") is False


class TestMiniMaxAnthropicThinkingReplay:
    def test_manual_max_effort_uses_highest_budget_for_minimax(self) -> None:
        from agent.anthropic_adapter import build_anthropic_kwargs

        kwargs = build_anthropic_kwargs(
            model="MiniMax-M3",
            messages=[{"role": "user", "content": "think hard"}],
            tools=None,
            max_tokens=4096,
            reasoning_config={"enabled": True, "effort": "max"},
            base_url="https://api.minimaxi.com/anthropic",
        )

        assert kwargs["thinking"] == {"type": "enabled", "budget_tokens": 32000}
        assert kwargs["temperature"] == 1
        assert kwargs["max_tokens"] >= 32000 + 4096

    def test_manual_ultra_effort_uses_highest_budget_for_minimax(self) -> None:
        from agent.anthropic_adapter import build_anthropic_kwargs

        kwargs = build_anthropic_kwargs(
            model="MiniMax-M3",
            messages=[{"role": "user", "content": "think hard"}],
            tools=None,
            max_tokens=4096,
            reasoning_config={"enabled": True, "effort": "ultra"},
            base_url="https://api.minimax.io/anthropic",
        )

        assert kwargs["thinking"] == {"type": "enabled", "budget_tokens": 32000}

    def test_latest_signed_thinking_block_survives_replay(self) -> None:
        from agent.anthropic_adapter import convert_messages_to_anthropic

        messages = [
            {"role": "user", "content": "please inspect something"},
            {
                "role": "assistant",
                "content": "",
                "reasoning_details": [
                    {
                        "type": "thinking",
                        "thinking": "I should call a tool.",
                        "signature": "minimax-signature-1",
                    }
                ],
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": "{}"},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "call_1", "content": "ok"},
        ]

        _system, converted = convert_messages_to_anthropic(
            messages,
            base_url="https://api.minimaxi.com/anthropic",
            model="MiniMax-M3",
        )

        assistant_msg = next(m for m in converted if m["role"] == "assistant")
        thinking_blocks = [
            b for b in assistant_msg["content"]
            if isinstance(b, dict) and b.get("type") == "thinking"
        ]
        assert thinking_blocks == [
            {
                "type": "thinking",
                "thinking": "I should call a tool.",
                "signature": "minimax-signature-1",
            }
        ]

    def test_all_signed_thinking_blocks_survive_replay(self) -> None:
        from agent.anthropic_adapter import convert_messages_to_anthropic

        messages = [
            {"role": "user", "content": "q1"},
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "thinking",
                        "thinking": "old plan",
                        "signature": "old-minimax-signature",
                    },
                    {"type": "text", "text": "a1"},
                ],
            },
            {"role": "user", "content": "q2"},
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "thinking",
                        "thinking": "latest plan",
                        "signature": "latest-minimax-signature",
                    },
                    {"type": "text", "text": "a2"},
                ],
            },
        ]

        _system, converted = convert_messages_to_anthropic(
            messages,
            base_url="https://api.minimaxi.com/anthropic",
            model="MiniMax-M3",
        )

        assistants = [m for m in converted if m["role"] == "assistant"]
        assert len(assistants) == 2
        signatures = []
        for assistant in assistants:
            signatures.extend(
                b["signature"] for b in assistant["content"]
                if isinstance(b, dict) and b.get("type") == "thinking"
            )
        assert signatures == ["old-minimax-signature", "latest-minimax-signature"]

    def test_normalized_tool_response_replays_signed_ordered_blocks(self) -> None:
        from agent.anthropic_adapter import convert_messages_to_anthropic
        from agent.transports import get_transport

        response = SimpleNamespace(
            content=[
                SimpleNamespace(
                    type="thinking",
                    thinking="I should call a tool.",
                    signature="minimax-signature-ordered",
                ),
                SimpleNamespace(type="tool_use", id="call_1", name="read_file", input={}),
            ],
            stop_reason="tool_use",
            usage=None,
        )
        transport = get_transport("anthropic_messages")
        assert transport is not None
        normalized = transport.normalize_response(response)
        provider_data = normalized.provider_data or {}
        stored = {
            "role": "assistant",
            "content": normalized.content or "",
            "reasoning_details": provider_data["reasoning_details"],
            "anthropic_content_blocks": provider_data["anthropic_content_blocks"],
            "tool_calls": [
                {
                    "id": tc.id,
                    "type": "function",
                    "function": {"name": tc.name, "arguments": tc.arguments},
                }
                for tc in (normalized.tool_calls or [])
            ],
        }

        _system, converted = convert_messages_to_anthropic(
            [
                {"role": "user", "content": "please inspect something"},
                stored,
                {"role": "tool", "tool_call_id": "call_1", "content": "ok"},
            ],
            base_url="https://api.minimaxi.com/anthropic",
            model="MiniMax-M3",
        )

        assistant_msg = next(m for m in converted if m["role"] == "assistant")
        assert [b.get("type") for b in assistant_msg["content"]] == [
            "thinking",
            "tool_use",
        ]
        assert assistant_msg["content"][0]["signature"] == "minimax-signature-ordered"


def test_budget_aliases_for_manual_anthropic_thinking() -> None:
    assert THINKING_BUDGET["max"] == 32000
    assert THINKING_BUDGET["ultra"] == 32000
    assert THINKING_BUDGET["minimal"] == 4000
