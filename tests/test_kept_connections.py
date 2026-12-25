"""The engine keeps connections open and answers many requests on each (HTTP/1.1).

Every reply has to end exactly where it says, and every request has to be read to its end; otherwise what is
left over is taken for the start of the next one. These tests send several requests on one connection.
"""
import json
import socket
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection, RemoteDisconnected
from pathlib import Path
from unittest.mock import patch

from packaging.clipmaker_api_server import ClipMakerHandler, create_server

JSON = {"Content-Type": "application/json"}


class KeptConnectionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.server = create_server("127.0.0.1", 0, Path(self.temporary.name))
        self.accepted = 0
        process = self.server.process_request

        def count(*args):
            self.accepted += 1
            process(*args)

        self.server.process_request = count
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.client = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        self.addCleanup(self.client.close)

    def ask(self, path, method="GET", body=None, headers=None):
        self.client.request(method, path, body, headers or {})
        reply = self.client.getresponse()
        return reply, reply.read()

    def assert_healthy(self, connections=1):
        """The next request on the same connection is answered as itself."""
        reply, body = self.ask("/api/health")
        self.assertEqual((reply.status, json.loads(body)["status"]), (200, "ok"))
        self.assertEqual(self.accepted, connections)

    def media(self, data):
        file = Path(self.temporary.name) / "clip.mp4"
        file.write_bytes(data)
        self.server.media_files["a" * 32] = file
        return file, "/api/media/" + "a" * 32

    def test_a_page_and_its_files_need_one_connection(self):
        for path in ("/", "/projects.js", "/design.css", "/api/projects", "/api/nothing"):
            reply, body = self.ask(path)
            self.assertEqual(reply.version, 11)
            self.assertEqual(len(body), int(reply.headers["Content-Length"]), path)
        reply, _ = self.ask("/projects.js")
        reply, body = self.ask("/projects.js", headers={"If-Modified-Since": reply.headers["Last-Modified"]})
        self.assertEqual((reply.status, body), (304, b""))
        self.assert_healthy()

    def test_video_ranges_and_head_requests(self):
        _, url = self.media(bytes(range(256)) * 16)
        reply, body = self.ask(url, headers={"Range": "bytes=10-19"})
        self.assertEqual((reply.status, body), (206, bytes(range(10, 20))))
        reply, _ = self.ask(url, headers={"Range": "bytes=9999-"})
        self.assertEqual(reply.status, 416)
        for path in (url, "/api/media/unknown", "/", "/api/nothing"):
            self.assertEqual(self.ask(path, "HEAD")[1], b"")
        self.assert_healthy()

    def test_a_video_that_turns_out_shorter_ends_its_connection(self):
        file, url = self.media(b"x" * 4096)

        class Short:
            st_size = 9000

        real = Path.stat
        with patch.object(Path, "stat", lambda path, **kw: Short() if path == file and not kw else real(path, **kw)), \
                patch.object(Path, "is_file", lambda path: True):
            self.client.request("GET", url)
            reply = self.client.getresponse()
            with self.assertRaises(Exception):
                reply.read()  # told apart from a whole video, not left waiting
        self.client.close()
        self.assert_healthy(2)

    def test_what_a_refused_request_sent_is_not_read_as_the_next_one(self):
        inner = b"GET /api/projects HTTP/1.1\r\nHost: x\r\n\r\n"
        for method, path in (("POST", "/api/nothing"), ("POST", "/api/images/save"), ("GET", "/api/health")):
            self.ask(path, method, json.dumps({"a": inner.decode()}).encode(), JSON)
            self.assert_healthy()
        self.ask("/api/projects", "POST", b"{not json", JSON)
        self.assert_healthy()

    def test_a_large_refused_body_still_gets_its_reason(self):
        for _ in range(5):
            reply, body = self.ask("/api/projects", "POST", b"x" * 5_000_000, JSON)
            self.assertEqual((reply.status, json.loads(body)), (400, {"error": "A JSON request body is required"}))
        self.assert_healthy()

    def test_an_absurdly_large_body_is_not_waited_for(self):
        reply = self.raw(b"POST /api/projects HTTP/1.1\r\nHOST\r\nContent-Length: 9999999999\r\n\r\n")
        self.assertIn(b" 400 ", reply)
        self.assertEqual(reply.count(b"Connection: close"), 1)

    def raw(self, request):
        with socket.create_connection(("127.0.0.1", self.server.server_port), timeout=5) as connection:
            connection.sendall(request.replace(b"HOST", f"Host: 127.0.0.1:{self.server.server_port}".encode()))
            reply = b""
            while chunk := connection.recv(65536):
                reply += chunk
            return reply

    def test_requests_of_unclear_length_are_not_followed_by_another(self):
        follow = b"GET /api/health HTTP/1.1\r\nHOST\r\n\r\n"
        for length in (b"Transfer-Encoding: chunked", b"Content-Length: -5", b"Content-Length: 2\r\nContent-Length: 9"):
            reply = self.raw(b"POST /api/projects HTTP/1.1\r\nHOST\r\n" + length + b"\r\n\r\n" + follow)
            self.assertEqual(reply.count(b"HTTP/1.1 "), 1, reply)
            self.assertIn(b"Connection: close", reply)

    def test_a_client_that_asks_to_close_is_not_kept_waiting(self):
        # The desktop app reads the engine's replies to their end (backend_ready in src-tauri/src/lib.rs).
        for request in (b"GET /api/health HTTP/1.1\r\nHOST\r\nConnection: close\r\n\r\n", b"GET /api/health HTTP/1.0\r\nHOST\r\n\r\n"):
            started = time.monotonic()
            self.assertIn(b'"status": "ok"', self.raw(request))
            self.assertLess(time.monotonic() - started, 2)

    def test_a_request_may_wait_to_be_told_to_send_its_body(self):
        reply = self.raw(b"POST /api/open-nothing HTTP/1.1\r\nHOST\r\nConnection: close\r\nExpect: 100-continue\r\n"
                         b"Content-Length: 2\r\n\r\n{}")
        self.assertTrue(reply.startswith(b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 404 "), reply)

    def test_a_failure_part_of_the_way_through_a_reply_ends_the_connection(self):
        def half(handler):
            handler.send_response(200)
            handler.send_header("Content-Length", "10")
            handler.end_headers()
            handler.wfile.write(b"12345")
            raise OSError("the disk went away")

        with patch.object(ClipMakerHandler, "handle_get", half):
            self.client.request("GET", "/api/x")
            with self.assertRaises(Exception) as caught:
                self.client.getresponse().read()
        self.assertEqual(getattr(caught.exception, "partial", None), b"12345")

    def test_a_failure_before_the_reply_sends_only_the_error(self):
        def early(handler):
            handler.send_response(200)
            raise ValueError("no")

        with patch.object(ClipMakerHandler, "handle_get", early):
            reply, body = self.ask("/api/x")
        self.assertEqual((reply.status, json.loads(body)), (400, {"error": "no"}))
        self.assert_healthy()

    def test_a_request_without_an_answer_does_not_hang(self):
        with patch.object(ClipMakerHandler, "handle_get", lambda handler: None):
            self.client.request("GET", "/api/x")
            with self.assertRaises(RemoteDisconnected):
                self.client.getresponse()

    def test_small_replies_are_not_held_back(self):
        self.assert_healthy()
        started = time.monotonic()
        for _ in range(50):
            self.ask("/api/health")
        self.assertLess(time.monotonic() - started, 1.5)  # 2 s and more when each waits for the last


if __name__ == "__main__":
    unittest.main()
