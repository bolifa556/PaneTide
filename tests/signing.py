"""macOS only. Verify cross-build Keychain access without any login credentials."""

import argparse
import hashlib
import os
import plistlib
import runpy
import secrets
import subprocess
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
signing = runpy.run_path(str(root / "scripts/sign-macos.py"))
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--installed",
    action="store_true",
    help="Sign probes with the configured local identity. macOS may request access.",
)
installed = parser.parse_args().installed
bundle = "dev.panetide.qa.signing"
security = "/usr/bin/security"
os.umask(0o077)
with tempfile.TemporaryDirectory(dir="/tmp", prefix="panetide-keys-") as directory:
    temp = Path(directory)
    chain = temp / "disposable.keychain-db"
    app = temp / "PaneTide Signing QA.app"
    contents = app / "Contents"
    probe = contents / "MacOS" / "probe"
    probe.parent.mkdir(parents=True)
    (contents / "Resources").mkdir()
    source = temp / "probe.c"
    source.write_text(r"""
#include <Security/Security.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
    if (argc != 2 || SecKeychainSetUserInteractionAllowed(false)) return 2;
    SecKeychainRef keychain = NULL;
    if (SecKeychainOpen(argv[1], &keychain)) return 3;
    if (BUILD == 1)
        return SecKeychainAddGenericPassword(keychain, 2, "qa", 4, "test", 5, "value", NULL) ? 4 : 0;
    UInt32 size = 0;
    void *data = NULL;
    OSStatus result = SecKeychainFindGenericPassword(keychain, 2, "qa", 4, "test", &size, &data, NULL);
    if (BUILD == 3) return result == errSecAuthFailed || result == errSecInteractionNotAllowed ? 0 : 5;
    return result || size != 5 || memcmp(data, "value", 5);
}
""")
    before = subprocess.check_output([security, "list-keychains", "-d", "user"])
    try:
        subprocess.run(
            [security, "-i"],
            input=f"create-keychain -p {secrets.token_hex(32)} {chain}\n".encode(),
            capture_output=True,
            check=True,
        )
        assert chain.is_file()
        if installed:
            identity = signing["identity"]()
        else:
            # Default tests never ask the login keychain for a signing key.
            cert = signing["generate"](chain)
            identity = chain, hashlib.sha1(cert).hexdigest()
        for build in (1, 2, 3):
            # Exercise a real .app designated requirement across binary,
            # resources and version changes at the same install location.
            info = {
                "CFBundleIdentifier": bundle,
                "CFBundleExecutable": "probe",
                "CFBundleName": "PaneTide Signing QA",
                "CFBundlePackageType": "APPL",
                "CFBundleVersion": str(build),
            }
            (contents / "Info.plist").write_bytes(plistlib.dumps(info))
            (contents / "Resources" / "version.txt").write_text(f"build {build}")
            subprocess.run(
                [
                    "clang",
                    f"-DBUILD={build}",
                    "-framework",
                    "Security",
                    "-Wno-deprecated-declarations",
                    source,
                    "-o",
                    probe,
                ],
                check=True,
            )
            if build == 3:
                subprocess.run(
                    [
                        "/usr/bin/codesign",
                        "--force",
                        "--sign",
                        "-",
                        "--identifier",
                        bundle,
                        app,
                    ],
                    check=True,
                )
            else:
                signing["sign"](app, bundle, *identity)
            subprocess.run([probe, chain], check=True, timeout=8)
    finally:
        if chain.is_file():
            subprocess.run([security, "delete-keychain", chain], check=True)
    assert subprocess.check_output([security, "list-keychains", "-d", "user"]) == before
    print(
        "Verified cross-build access and rejection of a different signer with the same identifier"
    )
