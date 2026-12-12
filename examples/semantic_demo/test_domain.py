from unittest.mock import Mock
from orders import process
from dispatch import dispatch


def test_order(caplog):
    validator = Mock(spec=["warn"])
    process(validator)
    validator.warn.assert_called_once_with("Review order")
    assert caplog.messages == ["No stock"]


def test_dispatch(caplog):
    notifier = Mock(spec=["warn"])
    dispatch(notifier)
    notifier.warn.assert_called_once_with("Delivery delayed")
    assert caplog.messages == ["Delayed shipment"]
