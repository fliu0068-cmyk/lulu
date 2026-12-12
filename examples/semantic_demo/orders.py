import logging

logger = logging.getLogger(__name__)


def process(validator):
    logger.warn("No stock")
    validator.warn("Review order")
