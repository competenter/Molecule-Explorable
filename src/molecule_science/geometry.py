"""Independent Euclidean geometry functions operating on canonical Å coordinates."""
from __future__ import annotations

import math
from collections.abc import Mapping

from .errors import ScienceError
from .models import Vec3


ANGSTROM = "angstrom"
DEGREE = "degree"


def _coordinates(position: Vec3 | Mapping[str, float], operation: str) -> tuple[float, float, float]:
    try:
        if isinstance(position, Vec3):
            values = (float(position.x), float(position.y), float(position.z))
        else:
            values = (float(position["x"]), float(position["y"]), float(position["z"]))
    except (KeyError, TypeError, ValueError) as exc:
        raise ScienceError("INVALID_COORDINATE", "Coordinate must contain numeric x, y, and z values.", operation) from exc
    if not all(math.isfinite(v) for v in values):
        raise ScienceError("NONFINITE_COORDINATE", "Coordinates must be finite.", operation)
    return values


def bond_length(a: Vec3 | Mapping[str, float], b: Vec3 | Mapping[str, float]) -> float:
    """Return Euclidean distance in Å; coordinates must already be in Å."""
    ax, ay, az = _coordinates(a, "bond-length")
    bx, by, bz = _coordinates(b, "bond-length")
    value = math.dist((ax, ay, az), (bx, by, bz))
    if not math.isfinite(value):
        raise ScienceError("NONFINITE_RESULT", "Bond length is not finite.", "bond-length")
    return value


def bond_angle(
    first: Vec3 | Mapping[str, float],
    center: Vec3 | Mapping[str, float],
    third: Vec3 | Mapping[str, float],
) -> float:
    """Return the angle (degrees) for first-center-third from coordinate vectors."""
    p1 = _coordinates(first, "bond-angle")
    p2 = _coordinates(center, "bond-angle")
    p3 = _coordinates(third, "bond-angle")
    v1 = tuple(p1[i] - p2[i] for i in range(3))
    v2 = tuple(p3[i] - p2[i] for i in range(3))
    n1 = math.sqrt(sum(x * x for x in v1))
    n2 = math.sqrt(sum(x * x for x in v2))
    if n1 == 0.0 or n2 == 0.0:
        raise ScienceError("DEGENERATE_GEOMETRY", "Angle is undefined for a zero-length vector.", "bond-angle")
    cosine = sum(v1[i] * v2[i] for i in range(3)) / (n1 * n2)
    cosine = min(1.0, max(-1.0, cosine))
    value = math.degrees(math.acos(cosine))
    if not math.isfinite(value):
        raise ScienceError("NONFINITE_RESULT", "Bond angle is not finite.", "bond-angle")
    return value
