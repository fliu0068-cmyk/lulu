import logging


def check(price):
    if price < 0:
        logging.warn("Negative price: %s", price)
