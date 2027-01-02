"""Bounded desktop diagnostics. Never render request bodies or exception messages."""

from contextlib import contextmanager
import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path

_logger = logging.getLogger(__name__)
_logger.addHandler(logging.NullHandler())
_logger.setLevel(logging.INFO)


def desktop_started():
    _logger.info("Desktop started", extra={"stage": "desktop_started"})


class _Events(logging.Formatter):
    def format(self, record):
        stage = getattr(record, "stage", "warning")
        error = getattr(record, "failure", "")
        return f"{self.formatTime(record)} {record.levelname} {record.name} {stage} {error}".rstrip()


def failure(stage, exc):
    _logger.error(
        "Desktop operation failed", extra={"stage": stage, "failure": type(exc).__name__}
    )


@contextmanager
def capture(data):
    logger = logging.getLogger("cram_coach")
    log = Path(data) / "app.log"
    try:
        log.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        handler = RotatingFileHandler(log, maxBytes=1024 * 1024, backupCount=3, encoding="utf8")
    except OSError:
        yield
        return
    handler.setFormatter(_Events())
    logger.addHandler(handler)
    try:
        yield
    except Exception as exc:
        failure("desktop", exc)
        raise
    finally:
        logger.removeHandler(handler)
        handler.close()
