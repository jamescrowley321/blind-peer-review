"""Offline enforcement for every command except `setup`.

Two layers. The environment flags make huggingface_hub and transformers refuse
to reach the Hub (they are read at import time, so this runs before either is
imported). The socket guard is the backstop: if anything still tries to open a
network connection, it fails loudly instead of downloading quietly.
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


def block_network():
    """Refuse every non-AF_UNIX connection and DNS lookup. Returns `restore`."""
    saved = (socket.socket.connect, socket.socket.connect_ex, socket.create_connection, socket.getaddrinfo)

    def refuse(*_a, **_k):
        raise NetworkBlocked("local-evidence is offline outside `setup`; refusing a network connection")

    def guarded(original):
        def connect(self, address, *a, **k):
            if self.family == getattr(socket, "AF_UNIX", None):
                return original(self, address, *a, **k)
            refuse()

        return connect

    socket.socket.connect = guarded(saved[0])
    socket.socket.connect_ex = guarded(saved[1])
    socket.create_connection = refuse
    socket.getaddrinfo = refuse

    def restore():
        socket.socket.connect, socket.socket.connect_ex, socket.create_connection, socket.getaddrinfo = saved

    return restore
