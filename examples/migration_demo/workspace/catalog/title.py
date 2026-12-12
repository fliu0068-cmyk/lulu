import logging


def check(title):
    if not title.strip():
        logging.warn("Missing title")
