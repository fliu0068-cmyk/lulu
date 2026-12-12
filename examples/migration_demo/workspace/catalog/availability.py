import logging


def check(stock):
    if stock == 0:
        logging.warn("Out of stock")
