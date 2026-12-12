from logging import getLogger

audit = getLogger("dispatch")


def dispatch(notifier):
    audit.warn("Delayed shipment")
    notifier.warn("Delivery delayed")
