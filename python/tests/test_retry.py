from __future__ import annotations

import pytest

from aby_data.adapters.base import require
from aby_data.errors import RetryExhausted, SourceUnavailable
from aby_data.ratelimit import RetryPolicy, retry_call


def test_retry_uses_bounded_exponential_backoff() -> None:
    sleeps: list[float] = []
    attempts = {"n": 0}

    def flaky() -> str:
        attempts["n"] += 1
        if attempts["n"] < 3:
            raise TimeoutError("temporary")
        return "ok"

    policy = RetryPolicy(attempts=3, base_delay=1.0, jitter=0.0, sleeper=sleeps.append)
    assert retry_call(flaky, policy=policy, retryable=(TimeoutError,)) == "ok"
    assert sleeps == [1.0, 2.0]
    assert attempts["n"] == 3


def test_retry_exhaustion_is_typed() -> None:
    sleeps: list[float] = []

    def always_fails() -> None:
        raise TimeoutError("down")

    policy = RetryPolicy(attempts=2, base_delay=1.0, jitter=0.0, sleeper=sleeps.append)
    with pytest.raises(RetryExhausted) as excinfo:
        retry_call(always_fails, policy=policy)
    assert excinfo.value.exit_code == 5
    assert excinfo.value.details["attempts"] == 2
    assert sleeps == [1.0]


def test_missing_optional_dependency_has_install_hint() -> None:
    with pytest.raises(SourceUnavailable) as excinfo:
        require("aby_definitely_not_installed", "pip install aby-missing")
    assert excinfo.value.exit_code == 3
    assert excinfo.value.code == "SOURCE_UNAVAILABLE"
    assert "pip install aby-missing" in excinfo.value.message
    assert excinfo.value.details["module"] == "aby_definitely_not_installed"
