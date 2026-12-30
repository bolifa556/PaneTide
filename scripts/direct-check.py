"""Build a self-contained WebRTC transport tester from the app's pinned PeerJS."""

from pathlib import Path
import base64
import sys

root = Path(__file__).resolve().parents[1]
peer = root / "node_modules/peerjs"
page = (root / "scripts/direct-check.html").read_text()
assets = {
    "PEER_LICENSE": (peer / "LICENSE").read_text(),
    "ICON": base64.b64encode((root / "public/panetide.svg").read_bytes()).decode(),
    "PEER_JS": (peer / "dist/peerjs.min.js")
    .read_text()
    .split("//# sourceMappingURL=")[0]
    .replace("</script", r"<\/script"),
}
for key, body in assets.items():
    page = page.replace("{{" + key + "}}", body)
Path(sys.argv[1]).write_text(page)
