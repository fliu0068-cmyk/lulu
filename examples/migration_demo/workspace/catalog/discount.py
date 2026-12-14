import logging


def check(percent):
    if not 0 <= percent <= 100:
        logging.warn("Invalid discount: %s%%", percent)
