"""Offline enforcement for every command except `setup`.

Two layers. The environment flags make huggingface_hub and transformers refuse
to reach the Hub (they are read at import time, so this runs before either is
imported). The socket guard is the backstop: if anything still tries to open a
network connection, send a datagram or resolve a host name, it fails loudly
instead of downloading quietly.
"""

import socket

OFFLINE_ENV = {
    "HF_HUB_OFFLINE": "1",
    "TRANSFORMERS_OFFLINE": "1",
    "HF_DATASETS_OFFLINE": "1",
    "HF_HUB_DISABLE_TELEMETRY": "1",
    "HF_HUB_DISABLE_IMPLICIT_TOKEN": "1",
    "DO_NOT_TRACK": "1",
    "HF_HUB_DISABLE_PROGRESS_BARS": "1",
    "TRANSFORMERS_VERBOSITY": "error",
    "TOKENIZERS_PARALLELISM": "false",
}


class NetworkBlocked(OSError):
    pass


def enforce_offline(env):
    env.update(OFFLINE_ENV)
    return env


# Name resolution goes out over the network (DNS over UDP or TCP), so every
# resolver entry point is refused, not just getaddrinfo.
GUARDED_FUNCTIONS = (
    "create_connection",
    "getaddrinfo",
    "gethostbyname",
    "gethostbyname_ex",
    "gethostbyaddr",
    "getnameinfo",
)
# connect/connect_ex cover TCP and connected UDP; sendto/sendmsg cover
# unconnected UDP datagrams, which never call connect.
GUARDED_METHODS = ("connect", "connect_ex", "sendto", "sendmsg")


def block_network():
    """Refuse every non-AF_UNIX connection or datagram, and every DNS lookup. Returns `restore`.

    This is a backstop, not a sandbox: it patches the `socket` module, so code
    that bound a function (`from socket import getaddrinfo`) before it ran, or
    that calls into C directly, is not covered. The offline env flags are the
    first line.
    """
    saved_functions = {n: getattr(socket, n) for n in GUARDED_FUNCTIONS if hasattr(socket, n)}
    saved_methods = {n: getattr(socket.socket, n) for n in GUARDED_METHODS if hasattr(socket.socket, n)}
    unix = getattr(socket, "AF_UNIX", None)

    def refuse(*_a, **_k):
        raise NetworkBlocked("local-evidence is offline outside `setup`; refusing a network connection or lookup")

    def guarded(original):
        def method(self, *a, **k):
            if unix is not None and self.family == unix:
                return original(self, *a, **k)
            refuse()

        return method

    for n in saved_functions:
        setattr(socket, n, refuse)
    for n, original in saved_methods.items():
        setattr(socket.socket, n, guarded(original))

    def restore():
        for n, original in saved_functions.items():
            setattr(socket, n, original)
        for n, original in saved_methods.items():
            setattr(socket.socket, n, original)

    return restore
