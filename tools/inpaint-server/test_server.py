"""Checks for server.py that need no model: python -m unittest test_server (in this folder)."""

from __future__ import annotations

import base64
import http.client
import io
import json
import threading
import unittest
from http.server import ThreadingHTTPServer

import numpy as np
from PIL import Image

import server


def fake_lama(image: np.ndarray, mask: np.ndarray) -> np.ndarray:
    assert image.shape == (1, 3, 512, 512) and image.dtype == np.float32
    assert mask.shape == (1, 1, 512, 512)
    return np.full((1, 3, 512, 512), 42.0, dtype=np.float32)


def fake_migan(image: np.ndarray, mask: np.ndarray) -> np.ndarray:
    assert image.dtype == np.uint8 and mask.dtype == np.uint8
    assert set(np.unique(mask)) <= {0, 255}
    return np.full_like(image, 42)


def png(rgb: np.ndarray) -> str:
    buffer = io.BytesIO()
    Image.fromarray(rgb).save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


class PlanTest(unittest.TestCase):
    def test_joins_lines_of_a_paragraph_and_keeps_a_caption_apart(self) -> None:
        lines = [server.Box(40, 40 + i * 24, 400, 16) for i in range(6)]
        self.assertEqual(len(server.block_boxes(lines)), 1)
        self.assertEqual(len(server.block_boxes([*lines, server.Box(40, 560, 120, 14)])), 2)

    def test_every_masked_pixel_is_inside_a_window(self) -> None:
        boxes = [server.Box(10, 10 + i * 60, 600, 16) for i in range(20)]
        mask, tiles = server.plan(boxes, 640, 1280)
        covered = np.zeros_like(mask)
        for t in tiles:
            covered[t.y : t.bottom, t.x : t.right] = True
        self.assertTrue(covered[mask].all())


class InpaintTest(unittest.TestCase):
    def test_changes_only_masked_pixels(self) -> None:
        for model, forward in (("lama", fake_lama), ("migan", fake_migan)):
            rgb = np.full((300, 400, 3), 200, dtype=np.uint8)
            box = server.Box(50, 60, 120, 30)
            out, windows = server.inpaint(model, forward, rgb, [box])
            self.assertGreaterEqual(windows, 1)
            self.assertTrue((out[60:90, 50:170] == 42).all(), model)
            outside = np.ones((300, 400), dtype=bool)
            outside[60:90, 50:170] = False
            self.assertTrue((out[outside] == 200).all(), model)


class HttpTest(unittest.TestCase):
    def setUp(self) -> None:
        service = server.Service("migan", fake_migan, "CPUExecutionProvider")
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(service, 0))
        self.port = self.httpd.server_address[1]
        # make_handler was given port 0: rebuild with the real one for the Host check.
        self.httpd.RequestHandlerClass = server.make_handler(service, self.port)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()

    def request(self, method: str, path: str, body: dict | None = None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        data = json.dumps(body).encode() if body is not None else None
        connection.request(method, path, body=data, headers={"Content-Type": "application/json", **(headers or {})})
        response = connection.getresponse()
        payload = json.loads(response.read() or b"{}")
        connection.close()
        return response.status, payload

    def test_cleans_an_image_for_the_extension(self) -> None:
        rgb = np.full((64, 80, 3), 200, dtype=np.uint8)
        status, payload = self.request(
            "POST",
            "/v1/inpaint",
            {"image": png(rgb), "boxes": [[10, 10, 30, 8]]},
            {"Origin": "chrome-extension://abcdefghijklmnop"},
        )
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["image"].startswith("data:image/png;base64,"))
        out = server.decode_data_url(payload["image"])
        self.assertEqual(out.shape, rgb.shape)
        self.assertTrue((out[10:18, 10:40] == 42).all())
        self.assertEqual(self.request("GET", "/health")[1]["model"], "migan")

    def test_refuses_web_pages_and_rebinding(self) -> None:
        rgb = np.full((8, 8, 3), 200, dtype=np.uint8)
        body = {"image": png(rgb), "boxes": [[1, 1, 2, 2]]}
        status, _ = self.request("POST", "/v1/inpaint", body, {"Origin": "https://evil.example"})
        self.assertEqual(status, 403)
        status, _ = self.request("POST", "/v1/inpaint", body, {"Host": "evil.example:80"})
        self.assertEqual(status, 403)
        status, _ = self.request("POST", "/v1/inpaint", {"image": "nope", "boxes": [[0, 0, 1, 1]]})
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
