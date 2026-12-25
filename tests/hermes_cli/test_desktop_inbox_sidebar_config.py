"""Hermes Desktop opens on one list of chats unless the profile's own config turns that off."""

import asyncio

from hermes_cli.web_routers.config_env import get_config
from hermes_constants import get_hermes_home


def _inbox_sidebar() -> object:
    """``desktop.inbox_sidebar`` as the app reads it, which only a boolean false turns off."""
    return asyncio.run(get_config())["desktop"]["inbox_sidebar"]


def test_desktop_one_list_sidebar_is_on_unless_the_config_says_false():
    assert _inbox_sidebar() is True

    (get_hermes_home() / "config.yaml").write_text("desktop:\n  inbox_sidebar: false\n", encoding="utf-8")
    assert _inbox_sidebar() is False
