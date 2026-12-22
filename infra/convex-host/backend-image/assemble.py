#!/usr/bin/env python3
"""Put a patched backend binary on top of the official image, as a `docker load` archive.

usage: assemble.py <image index digest> <arch> <binary> <tag> <out.tar>

Every layer but the last is upstream's own, fetched by digest and checked, so
the only difference from the image production runs is the one binary.
"""
import gzip, hashlib, io, json, os, sys, tarfile, urllib.request

REPO = "convex/convex-backend"
ACCEPT = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json"


class DropAuthOnRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        request = super().redirect_request(*args)
        request.headers.pop("Authorization", None)
        return request


def sha(data):
    return hashlib.sha256(data).hexdigest()


def main(index, arch, binary, tag, out):
    token = json.load(urllib.request.urlopen(f"https://ghcr.io/token?service=ghcr.io&scope=repository:{REPO}:pull"))["token"]
    opener = urllib.request.build_opener(DropAuthOnRedirect)

    def get(kind, digest):
        request = urllib.request.Request(f"https://ghcr.io/v2/{REPO}/{kind}/{digest}", headers={"Authorization": f"Bearer {token}", "Accept": ACCEPT})
        data = opener.open(request).read()
        assert "sha256:" + sha(data) == digest, f"digest mismatch for {digest}"
        return data

    platforms = json.loads(get("manifests", index))["manifests"]
    manifest = json.loads(get("manifests", next(m["digest"] for m in platforms if m["platform"]["architecture"] == arch)))
    config = json.loads(get("blobs", manifest["config"]["digest"]))

    layer = io.BytesIO()
    with tarfile.open(fileobj=layer, mode="w") as tar:
        info = tarfile.TarInfo("convex/convex-local-backend")
        info.size, info.mode = os.path.getsize(binary), 0o744
        with open(binary, "rb") as f:
            tar.addfile(info, f)
    layer = layer.getvalue()

    config["rootfs"]["diff_ids"].append("sha256:" + sha(layer))
    config.setdefault("history", []).append({"created_by": "codecast: infra/convex-host/backend-image/patches", "comment": f"base {index}"})
    config["config"].setdefault("Labels", {})["sh.codecast.base"] = index
    config = json.dumps(config).encode()

    with tarfile.open(out, "w") as tar:
        def add(name, data):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))

        names = []
        for entry in manifest["layers"]:
            data = gzip.decompress(get("blobs", entry["digest"]))
            names.append(sha(data) + ".tar")
            add(names[-1], data)
        names.append(sha(layer) + ".tar")
        add(names[-1], layer)
        add(sha(config) + ".json", config)
        add("manifest.json", json.dumps([{"Config": sha(config) + ".json", "RepoTags": [tag], "Layers": names}]).encode())
    print(f"{tag}  image id sha256:{sha(config)}  {len(names)} layers  {os.path.getsize(out) >> 20} MB")


main(*sys.argv[1:6])
