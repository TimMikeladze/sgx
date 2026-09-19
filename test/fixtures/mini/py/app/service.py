"""Greeting service."""
from .models import Person


def make_person(name):
    """Build a Person."""
    return Person(name)


def greet_all(names):
    return [make_person(n).greet() for n in names]


if __name__ == "__main__":
    print(greet_all(["ada", "grace"]))
