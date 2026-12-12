import logging as log


def check(currency):
    if currency not in ("CNY", "USD"):
        log.warn("Unsupported currency: %s", currency)
