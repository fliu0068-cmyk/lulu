"""Check both warning severity and the original, formatted diagnostic."""

import pytest

from catalog import availability, currency, discount, images, pricing, shipping, title


@pytest.mark.parametrize(("module", "value", "expected"), [
    (availability, 0, "Out of stock"),
    (currency, "XYZ", "Unsupported currency: XYZ"),
    (discount, 101, "Invalid discount: 101%"),
    (images, None, "Missing image"),
    (pricing, -1, "Negative price: -1"),
    (shipping, 0, "Invalid weight: 0"),
    (title, " ", "Missing title"),
])
def test_diagnostic(caplog, module, value, expected):
    module.check(value)
    assert [(r.levelname, r.message) for r in caplog.records] == [("WARNING", expected)]
