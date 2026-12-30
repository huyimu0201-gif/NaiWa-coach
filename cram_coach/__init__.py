__version__ = "7.1.1"


def build_identity():
    """Do not present a source checkout with no manifest as a release."""
    import json
    from pathlib import Path
    import sys

    package = Path(__file__).resolve().parent
    host = (
        package / "window"
        if getattr(sys, "frozen", False)
        else package.parent / "build/webview2/host"
    )
    try:
        manifest = json.loads((host / "build-manifest.json").read_text("utf8"))
        if manifest["version"] == __version__:
            return {
                key: manifest[key]
                for key in (
                    "version",
                    "commit",
                    "channel",
                    "dirty",
                    "built_at",
                    "assets_sha256",
                    "host_sha256",
                )
            }
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None
