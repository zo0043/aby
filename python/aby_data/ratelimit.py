"""Rate limiting and bounded retry helpers (stdlib only).

Adapters share these; tests inject a fake clock/sleeper so no real sleeping
occurs. Rules from data-design section 6: free public sources are limited to
roughly one request per second, with three exponential-backoff retries
(1/2/4s + jitter) only for network/5xx errors. Schema errors are not retried.
"""

from __future__ import annotations

import random
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, TypeVar

from .errors import RetryExhausted

T = TypeVar("T")


class RateLimiter:
    """Minimum-spacing limiter (one call per ``period`` seconds)."""

    def __init__(
        self,
        *,
        max_calls: int = 1,
        period: float = 1.0,
        clock: Callable[[], float] = time.monotonic,
        sleeper: Callable[[float], None] = time.sleep,
    ) -> None:
        if max_calls < 1:
            raise ValueError("max_calls must be >= 1")
        self.max_calls = max_calls
        self.period = period
        self._clock = clock
        self._sleeper = sleeper
        self._lock = threading.Lock()
        self._calls: list[float] = []
        self.sleep_count = 0
        self.slept_seconds = 0.0

    def acquire(self) -> None:
        with self._lock:
            now = self._clock()
            window_start = now - self.period
            self._calls = [stamp for stamp in self._calls if stamp > window_start]
            if len(self._calls) >= self.max_calls:
                wait = self._calls[0] + self.period - now
                if wait > 0:
                    self.sleep_count += 1
                    self.slept_seconds += wait
                    self._sleeper(wait)
                    now = self._clock()
            self._calls.append(now)


@dataclass
class RetryPolicy:
    attempts: int = 3
    base_delay: float = 1.0
    max_delay: float = 8.0
    jitter: float = 0.25
    seed: int = 0
    sleeper: Callable[[float], None] = time.sleep
    _rng: random.Random = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self._rng = random.Random(self.seed)

    def delay_for(self, attempt: int) -> float:
        base = min(self.max_delay, self.base_delay * (2 ** attempt))
        return base + self._rng.uniform(0.0, self.jitter)


def retry_call(
    operation: Callable[[], T],
    *,
    policy: RetryPolicy | None = None,
    retryable: tuple[type[BaseException], ...] = (Exception,),
) -> T:
    """Call ``operation`` with bounded exponential backoff.

    The final exception is wrapped in ``RETRY_EXHAUSTED`` so callers can never
    mistake exhausted retries for success or fall back to stale data.
    """

    policy = policy or RetryPolicy()
    last: BaseException | None = None
    for attempt in range(policy.attempts):
        try:
            return operation()
        except retryable as exc:  # noqa: PERF203 - retry is the point
            last = exc
            if attempt + 1 >= policy.attempts:
                break
            policy.sleeper(policy.delay_for(attempt))
    raise RetryExhausted(
        f"retries exhausted after {policy.attempts} attempts: {last}",
        details={"attempts": policy.attempts, "error": repr(last)},
    ) from last
