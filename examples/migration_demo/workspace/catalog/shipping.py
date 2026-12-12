import logging as log


def check(weight):
    if weight <= 0:
        log.warn("Invalid weight: %s", weight)
