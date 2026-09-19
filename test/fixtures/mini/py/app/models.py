"""Data models."""

DEFAULT_GREETING = "hello"


class Person:
    """A person with a name."""

    def __init__(self, name):
        self.name = name

    def greet(self, greeting=DEFAULT_GREETING):
        if not self.name:
            return greeting
        return f"{greeting}, {self.name}"
