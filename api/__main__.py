import secrets
import socket

import uvicorn

from .preview import create_app


def main() -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        host, port = listener.getsockname()
        authority = f"{host}:{port}"
        token = secrets.token_urlsafe(32)
        server = uvicorn.Server(uvicorn.Config(
            create_app(authority, token),
            access_log=False,
            log_level="critical",
            proxy_headers=False,
        ))
        print(f"http://{authority}/#token={token}", flush=True)
        server.run(sockets=[listener])


if __name__ == "__main__":
    main()
