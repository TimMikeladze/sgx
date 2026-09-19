from app.service import greet_all


def test_greet_all():
    assert greet_all(["ada"]) == ["hello, ada"]
