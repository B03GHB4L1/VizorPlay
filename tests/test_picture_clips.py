"""Pictures annotated without a video: a picture chosen on this computer, or a frame sent from one of the app's
players, kept in the project as a one-frame clip (app/telestration/clips.py, POST /api/editor-pictures/<project>)."""
import io
import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from PIL import Image

from app.telestration.clips import FRAMES_SESSION
from packaging.clipmaker_api_server import create_server

from tests.test_annotations import make_clip


def encoded(size=(96, 54), colour=(30, 140, 60), format="PNG"):
    output = io.BytesIO()
    Image.new("RGB", size, colour).save(output, format)
    return output.getvalue()


RING = {"id": "r1", "kind": "ring", "points": [[0.4, 0.7]], "geometry": {"rx": 0.03, "ry": 0.01},
        "style": {"stroke": "#ffd400", "width": 3}, "show": {"from": 0, "to": 1}}


class PictureClipTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.data = Path(self.temporary.name)
        self.server = create_server("127.0.0.1", 0, self.data)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.project = self.server.match_store.create("Picture clip test")
        self.folder = self.data / "projects" / self.project["id"]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def call(self, path, payload=None, raw=None, name="Shape.png"):
        data = json.dumps(payload).encode("utf-8") if payload is not None else raw
        headers = {"Content-Type": "application/octet-stream" if raw is not None else "application/json"}
        if raw is not None:
            headers["X-File-Name"] = name
        request = Request(self.base + path, data=data, method="POST" if data is not None else "GET", headers=headers)
        try:
            with urlopen(request, timeout=20) as response:
                return response.status, json.loads(response.read())
        except HTTPError as error:
            return error.code, json.loads(error.read())

    def send(self, to="new", data=None, name="Shape.png", project=None):
        return self.call(f"/api/editor-pictures/{project or self.project['id']}?to={to}",
                         raw=encoded() if data is None else data, name=name)

    def test_a_picture_becomes_a_one_frame_clip_in_a_session_of_its_own(self):
        status, added = self.send(name="Back four.jpg", data=encoded(format="JPEG"))
        self.assertEqual(status, 201, added)
        clip = added["clip"]
        self.assertEqual((clip["kind"], clip["name"], clip["width"], clip["height"]), ("picture", "Back four", 96, 54))
        self.assertEqual((clip["frames"], clip["fps"], clip["duration"]), (1, 1.0, 1.0))
        saved = self.folder / "clips" / f"{clip['id']}.png"
        self.assertTrue(saved.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))  # re-encoded as a clean PNG
        self.assertFalse(list((self.folder / "clips").glob("saving-*")))
        self.assertEqual((added["session"]["name"], added["session"]["count"]), ("Back four", 1))

        status, opened = self.call(f"/api/editor/{self.project['id']}/{clip['id']}")
        self.assertEqual(status, 200, opened)
        self.assertEqual(opened["clip"]["kind"], "picture")
        with urlopen(self.base + opened["url"], timeout=5) as response:
            self.assertEqual(response.headers["Content-Type"], "image/png")
            self.assertEqual(Image.open(io.BytesIO(response.read())).size, (96, 54))

        sessions = self.call(f"/api/editor-sessions/{self.project['id']}")[1]["sessions"]
        self.assertEqual(len(sessions), 1)
        self.assertEqual(sessions[0]["clips"][0]["media"], "picture")

    def test_drawings_on_a_picture_save_and_reopen(self):
        clip = self.send()[1]["clip"]
        path = f"/api/editor/{self.project['id']}/{clip['id']}"
        status, saved = self.call(path, {"annotations": {"version": 1, "items": [RING], "freezes": []}})
        self.assertEqual(status, 200, saved)
        status, opened = self.call(path)
        self.assertEqual([item["id"] for item in opened["annotations"]["items"]], ["r1"])
        sessions = self.call(f"/api/editor-sessions/{self.project['id']}")[1]["sessions"]
        self.assertEqual(sessions[0]["clips"][0]["drawings"], 1)

    def test_frames_from_the_players_share_the_projects_frames_session(self):
        first = self.send("frames", name="Filter frame 12:04.png")[1]
        second = self.send("frames", name="Analyst frame 55:10.png")[1]
        self.assertEqual(first["session"]["id"], second["session"]["id"])
        self.assertEqual((second["session"]["name"], second["session"]["count"]), (FRAMES_SESSION, 2))
        # A picture chosen on this computer starts its own session, apart from the frames.
        own = self.send("new")[1]
        self.assertNotEqual(own["session"]["id"], first["session"]["id"])
        # Renamed, it is still where frames go.
        self.call(f"/api/editor-sessions/{self.project['id']}/rename", {"session_id": first["session"]["id"], "name": "Pressing"})
        third = self.send("frames")[1]
        self.assertEqual((third["session"]["id"], third["session"]["name"], third["session"]["count"]),
                         (first["session"]["id"], "Pressing", 3))
        # Deleted, the next frame starts a new frames session.
        self.call(f"/api/editor-sessions/{self.project['id']}/delete", {"session_id": first["session"]["id"]})
        fourth = self.send("frames")[1]
        self.assertNotEqual(fourth["session"]["id"], first["session"]["id"])
        self.assertEqual(fourth["session"]["name"], FRAMES_SESSION)

    def test_pictures_and_videos_share_a_session_either_way_round(self):
        preview = make_clip(self.data / "previews" / "preview-1.mp4")
        self.server.media_files["previewtoken"] = preview
        video = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken", "name": "Clip"})[1]
        picture = self.send()[1]
        status, moved = self.call(f"/api/editor-sessions/{self.project['id']}/move-clip",
                                  {"session_id": video["session"]["id"], "clip_id": picture["clip"]["id"]})
        self.assertEqual(status, 200, moved)
        [both] = moved["sessions"]
        self.assertEqual([clip["media"] for clip in both["clips"]], ["video", "picture"])
        # A picture sent from the page can also go straight to that session.
        status, added = self.send(both["id"])
        self.assertEqual((status, added["session"]["id"], added["session"]["count"]), (201, both["id"], 3))

    def test_video_only_work_is_refused_for_a_picture(self):
        clip = self.send()[1]["clip"]
        base = f"/api/editor/{self.project['id']}/{clip['id']}"
        for tail, body in (("/track", {"from_frame": 0, "to_frame": 0, "box": [0.5, 0.5, 0.1, 0.2]}),
                           ("/camera", {"from_frame": 0, "to_frame": 0}),
                           ("/players", {"frame": 0}),
                           ("/export", {})):
            with self.subTest(tail=tail):
                status, refused = self.call(base + tail, body)
                self.assertEqual(status, 400, refused)
                self.assertIn("picture", refused["error"])

    def test_removing_a_picture_moves_it_to_the_trash(self):
        added = self.send()[1]
        status, _ = self.call(f"/api/editor-sessions/{self.project['id']}/remove-clip", {"clip_id": added["clip"]["id"]})
        self.assertEqual(status, 200)
        self.assertFalse((self.folder / "clips" / f"{added['clip']['id']}.png").exists())
        self.assertEqual(len(list((self.folder / "editor-trash").glob("*/clip.png"))), 1)

    def test_bad_pictures_destinations_and_projects_are_refused_and_nothing_is_kept(self):
        self.assertEqual(self.send(data=b"not a picture")[0], 400)
        self.assertEqual(self.send(data=b"GIF89a" + b"\0" * 40)[0], 400)  # the page converts other types to PNG first
        self.assertEqual(self.send(data=encoded(size=(5000, 10)))[0], 400)
        self.assertEqual(self.send(to="elsewhere")[0], 400)
        for project in ("no-such-project", "..%2Fx"):
            self.assertEqual(self.send(project=project)[0], 400, project)
        self.assertFalse((self.folder / "clips").exists() and any((self.folder / "clips").iterdir()))
        self.assertEqual(self.call(f"/api/editor-sessions/{self.project['id']}")[1]["sessions"], [])


if __name__ == "__main__":
    unittest.main()
