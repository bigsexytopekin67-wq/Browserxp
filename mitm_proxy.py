# MITM proxy: CONNECT -> TLS to client (our CA) -> forward via curl_cffi chrome150.
# Only handles hosts in ALLOW set; others are raw-tunneled.
#   python mitm_proxy.py [listen_port]
import os
import socket
import ssl
import sys
import threading
import time
from urllib.parse import urlparse

from curl_cffi import requests as creq

HERE = os.path.dirname(os.path.abspath(__file__))
CA_CERT = os.path.join(HERE, "ca_cert.pem")
LEAF_CERT = os.path.join(HERE, "leaf_cert.pem")
LEAF_KEY = os.path.join(HERE, "leaf_key.pem")

ALLOW = {
    "auth.llc-prod.vgwgames.com",
}

# reuse one session for connection pooling + PSK tickets
# UPSTREAM_IMPERSONATE can be chrome150/firefox135/etc.
_SESSION = creq.Session(impersonate=os.environ.get("UPSTREAM_IMPERSONATE", "firefox147"))
_SESSION_LOCK = threading.Lock()

HOP_BY_HOP = {
    "connection", "proxy-connection", "keep-alive", "te", "trailer",
    "transfer-encoding", "upgrade", "proxy-authenticate", "proxy-authorization",
    "host",  # curl sets from URL
}


def log(*a):
    print(*a, flush=True)


def build_client_ctx(host: str) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(LEAF_CERT, LEAF_KEY)
    # offer http/1.1 only so we can parse simply; curl does h2 upstream
    try:
        ctx.set_alpn_protocols(["http/1.1"])
    except Exception:
        pass
    return ctx


def recv_until(sock: socket.socket, sep: bytes = b"\r\n\r\n", limit: int = 65536) -> bytes:
    buf = b""
    while sep not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            break
        buf += chunk
        if len(buf) > limit:
            break
    return buf


def read_body(sock: socket.socket, headers: bytes, body_already: bytes = b"") -> bytes:
    # returns body bytes; may buffer extra (shouldn't for our small requests)
    h = headers.decode("latin-1", errors="replace")
    lines = h.split("\r\n")
    hdrs = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            hdrs[k.strip().lower()] = v.strip()
    te = hdrs.get("transfer-encoding", "").lower()
    if "chunked" in te:
        body = body_already
        while True:
            # read chunk size line
            while b"\r\n" not in body:
                chunk = sock.recv(4096)
                if not chunk:
                    return body
                body += chunk
            line, rest = body.split(b"\r\n", 1)
            try:
                sz = int(line.strip().split(b";")[0], 16)
            except Exception:
                return rest
            while len(rest) < sz + 2:
                chunk = sock.recv(4096)
                if not chunk:
                    return rest
                rest += chunk
            if sz == 0:
                return b""
            body = rest[sz + 2:]
            # simplify: accumulate
            # for login JSON this is tiny; fall back to reading until close if messy
            # actually keep simple: collect
            # (not fully correct for pipelining, fine for our case)
            collected = rest[:sz]
            # read remaining chunks
            while True:
                while b"\r\n" not in rest:
                    c = sock.recv(4096)
                    if not c:
                        return collected
                    rest += c
                line2, rest = rest.split(b"\r\n", 1)
                try:
                    sz2 = int(line2.strip().split(b";")[0], 16)
                except Exception:
                    return collected
                while len(rest) < sz2 + 2:
                    c = sock.recv(4096)
                    if not c:
                        return collected
                    rest += c
                if sz2 == 0:
                    return collected
                collected += rest[:sz2]
                rest = rest[sz2 + 2:]
    cl = hdrs.get("content-length")
    if cl is not None:
        need = int(cl)
        body = body_already
        while len(body) < need:
            chunk = sock.recv(4096)
            if not chunk:
                break
            body += chunk
        return body[:need]
    return body_already


def parse_request(head: bytes):
    lines = head.split(b"\r\n")
    if not lines:
        return None
    parts = lines[0].split(b" ")
    if len(parts) < 3:
        return None
    method, path, ver = parts[0].decode(), parts[1].decode(), parts[2].decode()
    hdrs = []
    for line in lines[1:]:
        if b":" in line:
            k, v = line.split(b":", 1)
            hdrs.append((k.decode("latin-1").strip(), v.decode("latin-1").strip()))
    return method, path, ver, hdrs


def header_dict(hdrs):
    return {k: v for k, v in hdrs}


IMP = os.environ.get("UPSTREAM_IMPERSONATE", "firefox147")
_FF_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0"


def filter_req_headers(hdrs, host, path):
    out = {}
    for k, v in hdrs:
        lk = k.lower()
        if lk in HOP_BY_HOP:
            continue
        # when impersonating Firefox, strip Chromium-only headers so
        # headers match the TLS fingerprint (Kasada checks consistency)
        if IMP.startswith("firefox") and os.environ.get("IMP_REWRITE") == "1":
            if lk.startswith("sec-ch-") or lk.startswith("sec-fetch-"):
                continue
            if lk == "user-agent":
                v = _FF_UA
            if lk == "upgrade-insecure-requests":
                continue
        out[k] = v
    # ensure Host
    out["Host"] = host
    return out


def forward_http(method, url, headers, body):
    with _SESSION_LOCK:
        r = _SESSION.request(
            method,
            url,
            headers=headers,
            data=body if body else None,
            stream=True,
            allow_redirects=False,
            timeout=60,
        )
    return r


def _split_set_cookie(v: str):
    """Split a collapsed Set-Cookie header into individual cookies.
    curl_cffi joins multiple Set-Cookie headers with ', ' which breaks
    cookie parsing (Expires dates also contain commas). Split on '; Max-Age'
    or on ', NAME=' boundaries carefully."""
    parts = []
    # split on ', ' followed by a token that looks like cookie-name=
    # but NOT on commas inside Expires dates (e.g. 'Expires=Wed, 09 Jun 2021...')
    import re
    # find boundaries: ', ' + identifier + '='
    pieces = re.split(r', (?=[A-Za-z0-9_-]+=)', v)
    return pieces


def send_response(client: socket.socket, status: int, reason: str, rheaders, body: bytes):
    hdr_lines = [f"HTTP/1.1 {status} {reason}"]
    for k, v in rheaders:
        lk = k.lower()
        if lk in ("transfer-encoding", "connection", "keep-alive", "content-encoding", "content-length"):
            continue
        if lk == "set-cookie":
            for piece in _split_set_cookie(v):
                hdr_lines.append(f"Set-Cookie: {piece}")
            continue
        hdr_lines.append(f"{k}: {v}")
    hdr_lines.append(f"Content-Length: {len(body)}")
    hdr_lines.append("")
    hdr_lines.append("")
    client.sendall("\r\n".join(hdr_lines).encode("latin-1", errors="replace"))
    if body:
        client.sendall(body)


def handle_http1(client: ssl.SSLSocket, host: str, https: bool):
    """Serve HTTP/1.1 requests on already-decrypted socket, forwarding to origin via curl_cffi."""
    while True:
        try:
            client.settimeout(120)
            head = recv_until(client, b"\r\n\r\n", 65536)
            if not head:
                return
            parsed = parse_request(head)
            if not parsed:
                return
            method, path, ver, hdrs = parsed
            hdr_map = header_dict(hdrs)
            # body leftover after headers
            raw_after = head.split(b"\r\n\r\n", 1)
            leftover = raw_after[1] if len(raw_after) > 1 else b""
            body = read_body(client, head, leftover)

            # build origin URL
            if path.startswith("http://") or path.startswith("https://"):
                url = path
            else:
                scheme = "https" if https else "http"
                url = f"{scheme}://{host}{path}"

            fwd = filter_req_headers(hdrs, host, path)
            log(f"FWD {method} {url} body={len(body or b'')}")
            # dump original client headers for analysis (PROXY_CAPTURE=1 opt-in)
            if os.environ.get("PROXY_CAPTURE") == "1":
                with open(os.path.join(HERE, "capture.log"), "a", encoding="utf-8") as _cf:
                    _cf.write(f"\n=== {method} {url}\n")
                    for _k, _v in hdrs:
                        if _k.lower() not in HOP_BY_HOP:
                            _cf.write(f"  {_k}: {_v[:400]}\n")
                    if body:
                        _cf.write(f"  [body {len(body)} bytes] {body[:300]!r}\n")
            try:
                with _SESSION_LOCK:
                    resp = _SESSION.request(
                        method,
                        url,
                        headers=fwd,
                        data=body if body else None,
                        allow_redirects=False,
                        timeout=60,
                    )
                    status = resp.status_code
                    reason = getattr(resp, "reason", "") or ""
                    rheaders = list(resp.headers.items())
                    try:
                        rbody = resp.content
                    except Exception:
                        rbody = b""
                log(f"  <- {status} len={len(rbody)}")
                send_response(client, status, reason, rheaders, rbody)
            except Exception as e:
                log("  forward ERR:", type(e).__name__, str(e)[:150])
                try:
                    client.sendall(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                except Exception:
                    pass
                return
            # if client asked close
            conn = (hdr_map.get("Connection") or hdr_map.get("connection") or "").lower()
            if conn == "close" or ver == "HTTP/1.0":
                return
        except Exception as e:
            log("http loop err:", type(e).__name__, str(e)[:120])
            return


def pipe(a: socket.socket, b: socket.socket):
    try:
        while True:
            data = a.recv(65536)
            if not data:
                break
            b.sendall(data)
    except Exception:
        pass
    finally:
        try:
            b.shutdown(socket.SHUT_WR)
        except Exception:
            pass


def handle_connect(client: socket.socket, hostport: str):
    if ":" in hostport:
        host, port_s = hostport.rsplit(":", 1)
        port = int(port_s)
    else:
        host, port = hostport, 443
    host = host.lower()
    log(f"CONNECT {host}:{port}")
    client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")

    if host in ALLOW:
        try:
            ctx = build_client_ctx(host)
            tls = ctx.wrap_socket(client, server_side=True)
        except Exception as e:
            log("  client TLS err:", e)
            try:
                client.close()
            except Exception:
                pass
            return
        log("  MITM TLS ok (ALPN:", tls.selected_alpn_protocol(), ")")
        try:
            handle_http1(tls, host, https=True)
        finally:
            try:
                tls.close()
            except Exception:
                pass
        return

    # raw tunnel for everything else
    try:
        up = socket.create_connection((host, port), timeout=30)
    except Exception as e:
        log("  upstream connect err:", e)
        try:
            client.close()
        except Exception:
            pass
        return
    t = threading.Thread(target=pipe, args=(up, client), daemon=True)
    t.start()
    try:
        pipe(client, up)
    finally:
        try:
            up.close()
        except Exception:
            pass
        try:
            client.close()
        except Exception:
            pass


def client_thread(client: socket.socket):
    try:
        client.settimeout(60)
        head = recv_until(client, b"\r\n\r\n", 8192)
        if not head:
            client.close()
            return
        parsed = parse_request(head)
        if not parsed:
            client.close()
            return
        method, path, ver, hdrs = parsed
        if method.upper() == "CONNECT":
            handle_connect(client, path)
            return
        # absolute-form plain HTTP proxy request
        # rare for our use; tunnel-close
        log("non-CONNECT", method, path[:80])
        client.sendall(b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
        client.close()
    except Exception as e:
        log("client err:", e)
        try:
            client.close()
        except Exception:
            pass


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8899
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", port))
    srv.listen(128)
    log(f"MITM proxy on 127.0.0.1:{port} allow={ALLOW}")
    while True:
        c, _ = srv.accept()
        threading.Thread(target=client_thread, args=(c,), daemon=True).start()


if __name__ == "__main__":
    main()
