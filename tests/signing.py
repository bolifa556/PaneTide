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
    source = temp / "probe.rs"
    source.write_text(
        r"""
mod storage {
    pub fn location() -> Option<std::path::PathBuf> {std::env::current_dir().ok()}
}
#[path="VAULT_FILE"]
mod vault;
fn main(){
    let build=env!("QA_BUILD");
    println!("build {build}");
    for (service,key,kind) in [
        ("dev.panetide.desktop.node.v1","00000000-0000-4000-8000-000000000001",1u8),
        ("dev.panetide.desktop.node.v1","00000000-0000-4000-8000-000000000001.internet",2),
        ("dev.panetide.desktop.login.v1","00000000-0000-4000-8000-000000000002",3)
    ]{
        let value=vec![kind; 32];
        match build {
            "1"=>{
                assert!(vault::read(service,key).unwrap().is_none());
                vault::save(service,key,&value).unwrap();
            },
            "2"=>{
                assert_eq!(vault::read(service,key).unwrap().unwrap(),value);
                vault::save(service,key,&[0,kind,0]).unwrap();
                assert_eq!(vault::read(service,key).unwrap().unwrap(),[0,kind,0]);
            },
            "3"=>{
                assert!(vault::read(service,key).is_err());
                assert!(vault::save(service,key,&[1,2,3]).is_err());
                assert!(vault::remove(service,key).is_err());
            },
            "4"=>{
                assert_eq!(vault::read(service,key).unwrap().unwrap(),[0,kind,0]);
                vault::remove(service,key).unwrap();
                assert!(vault::read(service,key).unwrap().is_none());
            },
            _=>unreachable!(),
        }
    }
}
""".replace("VAULT_FILE", str(root / "src-tauri/src/platform/macos_vault.rs"))
    )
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
        client = temp / "client.o"
        subprocess.run(
            [
                "xcrun",
                "clang",
                "-c",
                "-fobjc-arc",
                root / "src-tauri/src/platform/keychain.m",
                "-o",
                client,
            ],
            check=True,
        )
        builds = set()
        first_hash = None
        for build in (1, 2, 3, 4):
            reader = temp / f"build-{build}" / "PaneTide Keychain"
            reader.parent.mkdir()
            code_hash = signing["build_vault"](reader, identity, bundle, chain)
            if first_hash is None:
                first_hash = code_hash
            assert first_hash == code_hash
            print("reader", code_hash, flush=True)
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
                    "rustc",
                    "--edition=2021",
                    source,
                    "-o",
                    probe,
                    "-C",
                    f"link-arg={client}",
                    "-l",
                    "framework=Security",
                    "-l",
                    "framework=Foundation",
                ],
                env=dict(
                    os.environ,
                    QA_BUILD=str(build),
                    PANETIDE_VAULT=str(reader),
                    PANETIDE_VAULT_HASH=code_hash,
                ),
                check=True,
            )
            if build == 3:
                subprocess.run(
                    [
                        "/usr/bin/codesign",
                        "--force",
                        "--sign",
                        "-",
                        "--options",
                        "runtime",
                        "--identifier",
                        bundle,
                        app,
                    ],
                    check=True,
                )
            else:
                signing["sign"](app, bundle, *identity)
            digest = hashlib.sha256(probe.read_bytes()).digest()
            assert digest not in builds
            builds.add(digest)
            if build == 2:
                # A cleared application directory must not require a new identity.
                (temp / "PaneTide Keychain").unlink()
            if build == 4:
                (temp / "PaneTide Keychain").chmod(0o600)
            subprocess.run([probe], cwd=temp, check=True, timeout=12)
            assert (temp / "PaneTide Keychain").read_bytes() == reader.read_bytes()
            assert (
                subprocess.run(
                    [reader],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    timeout=3,
                    check=False,
                ).returncode
                == 1
            )
    finally:
        if chain.is_file():
            subprocess.run([security, "delete-keychain", chain], check=True)
    assert subprocess.check_output([security, "list-keychains", "-d", "user"]) == before
    print(
        "Verified cross-build access and rejection of a different signer with the same identifier"
    )
