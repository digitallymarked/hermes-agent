from hermes_cli.config import DEFAULT_CONFIG


def test_desktop_one_list_sidebar_is_opt_in():
    # A profile that never asked keeps the sidebar by agent.
    assert DEFAULT_CONFIG["desktop"]["inbox_sidebar"] is False
