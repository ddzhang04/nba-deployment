"""Find the face in each Wikimedia photo so the round avatars aren't cropped badly.

Optional, macOS only (uses Apple's built-in face detection):
    python3 -m venv /tmp/faces && /tmp/faces/bin/pip install pyobjc-framework-Vision
    /tmp/faces/bin/python scripts/player-images-focus.py CACHE_DIR

Adds "pos" (a CSS object-position) to public/player-images.json where the default "50% 10%"
would miss the face, and prints the photos where no face, or several, were found so a person can look.
"""
import hashlib, json, os, sys, time, urllib.error, urllib.request
import Quartz, Vision
from Foundation import NSURL

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JSON_PATH = os.path.join(ROOT, "public", "player-images.json")
CACHE = os.path.join(sys.argv[1], "wm")


def download(url):
    path = os.path.join(CACHE, hashlib.md5(url.encode()).hexdigest())
    for attempt in range(6):
        if os.path.exists(path):
            break
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "player-image-map/1.0 (generic script)"})
            data = urllib.request.urlopen(req, timeout=30).read()
            with open(path, "wb") as f:
                f.write(data)
            time.sleep(0.3)
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == 5:
                raise
            time.sleep(int(e.headers.get("Retry-After") or 6))
    return path


def faces(path):
    """(width, height, [(center x, center y, height)]) with fractions of the picture, from the top left."""
    url = NSURL.fileURLWithPath_(path)
    source = Quartz.CGImageSourceCreateWithURL(url, None)
    image = Quartz.CGImageSourceCreateImageAtIndex(source, 0, None)
    request = Vision.VNDetectFaceRectanglesRequest.alloc().init()
    Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(image, {}).performRequests_error_([request], None)
    boxes = [o.boundingBox() for o in request.results() or []]
    found = [(b.origin.x + b.size.width / 2, 1 - b.origin.y - b.size.height / 2, b.size.height) for b in boxes]
    return Quartz.CGImageGetWidth(image), Quartz.CGImageGetHeight(image), sorted(found, key=lambda f: -f[2])


def position(w, h, face):
    """object-position that puts the face in the middle (slightly high) of a square crop."""
    side = min(w, h)
    def pct(size, center, target):
        room = size - side
        return None if room < 2 else round(max(0, min(1, (center * size - target * side) / room)) * 100)
    return pct(w, face[0], 0.5), pct(h, face[1], 0.45)


def main():
    os.makedirs(CACHE, exist_ok=True)
    images = json.load(open(JSON_PATH, encoding="utf8"))
    for name, entry in images.items():
        if entry.get("source") != "wikimedia":
            continue
        entry.pop("pos", None)
        w, h, found = faces(download(entry["imageUrl"]))
        if not found:
            print(f"no face\t{name}")
            continue
        if len(found) > 1 and found[1][2] > found[0][2] * 0.6:
            print(f"several\t{name}")
        x, y = position(w, h, found[0])
        if (x is not None and abs(x - 50) > 8) or (y is not None and abs(y - 10) > 8):
            entry["pos"] = f"{50 if x is None else x}% {10 if y is None else y}%"
        print(f"face\t{name}\t{found[0][2] * h / min(w, h):.2f}\t{w}x{h}")
    lines = (json.dumps(k, ensure_ascii=False) + ":" + json.dumps(v, ensure_ascii=False, separators=(",", ":")) for k, v in images.items())
    with open(JSON_PATH, "w", encoding="utf8") as f:
        f.write("{\n" + ",\n".join(lines) + "\n}\n")


main()
