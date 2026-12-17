"""Structured, safe errors used across the chemistry core and HTTP boundary."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class ScienceError(Exception):
    code: str
    message: str
    operation: str
    retryable: bool = False
    details: dict[str, Any] = field(default_factory=dict)
    http_status: int = 422

    def __post_init__(self) -> None:
        super().__init__(self.message)

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "operation": self.operation,
            "retryable": self.retryable,
        }
        if self.details:
            result["details"] = self.details
        return result


def engine_unavailable(operation: str = "engine-initialize") -> ScienceError:
    return ScienceError(
        code="ENGINE_UNAVAILABLE",
        message="RDKit is not installed in the configured Python environment.",
        operation=operation,
        retryable=False,
        details={"dependency": "rdkit==2026.9.1", "installationAttempted": False},
        http_status=503,
    )
