import logging


def check(url):
    if not url:
        logging.warn(
            "Missing image"
        )
