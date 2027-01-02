"""One local, non-exportable signing identity per developer Mac.

Run with --setup once. Packaging never creates or rotates an identity. The
reader is signed independently because macOS also checks the code hash.
"""

import hashlib
import json
import os
import plistlib
import re
import secrets
import ssl
import subprocess
import sys
import tempfile
from pathlib import Path

BUNDLE = "dev.panetide.desktop"
NAME = "PaneTide Local Signing (dev.panetide.desktop)"
PIN = Path.home() / "Library/Application Support/PaneTide Build/signing.sha256"
SECURITY = "/usr/bin/security"
SIGN = "/usr/bin/codesign"
OPENSSL = "/usr/bin/openssl"


def run(*args, data=None):
    return subprocess.run(args, input=data, stdout=subprocess.PIPE, check=True).stdout


def login_keychain():
    path = run(SECURITY, "login-keychain").decode().strip().strip('"')
    if not Path(path).is_file() or not re.fullmatch(r"/[\w./ -]+", path):
        sys.exit("无法确认当前用户的登录钥匙串")
    return path


def certificates(keychain):
    pem = run(SECURITY, "find-certificate", "-a", "-c", NAME, "-p", keychain).decode()
    return [
        ssl.PEM_cert_to_DER_cert(cert)
        for cert in re.findall(
            r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", pem, re.DOTALL
        )
    ]


def generate(keychain):
    # Only encrypted files in a private, short-lived local directory. No
    # passphrase in argv, environment, console, app bundle or source checkout.
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="panetide-sign-") as folder:
        d = Path(folder)
        secret = secrets.token_hex(32)
        password = (secret + "\n").encode()
        (d / "sign.cnf").write_text(
            "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=usage\n"
            f"[dn]\nCN={NAME}\n[usage]\nbasicConstraints=critical,CA:FALSE\n"
            "keyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n"
            "subjectKeyIdentifier=hash\n"
        )
        run(
            OPENSSL,
            "req",
            "-config",
            d / "sign.cnf",
            "-newkey",
            "rsa:3072",
            "-new",
            "-x509",
            "-sha256",
            "-days",
            "3650",
            "-passout",
            "stdin",
            "-out",
            d / "cert.pem",
            "-keyout",
            d / "key.pem",
            data=password,
        )
        run(
            OPENSSL,
            "pkcs12",
            "-export",
            "-inkey",
            d / "key.pem",
            "-in",
            d / "cert.pem",
            "-passin",
            "stdin",
            "-passout",
            "stdin",
            "-out",
            d / "id.p12",
            "-name",
            NAME,
            data=password * 2,
        )
        der = ssl.PEM_cert_to_DER_cert((d / "cert.pem").read_text())
        # -x forbids export. Only codesign gets automatic signing access.
        command = (
            f'import {d}/id.p12 -k "{keychain}" -f pkcs12 -P {secret} -x -T {SIGN}\n'
        )
        process = subprocess.run(
            [SECURITY, "-i"], check=False, input=command.encode(), capture_output=True
        )
        if process.returncode or certificates(keychain) != [der]:
            sys.exit("签名身份导入失败，请检查登录钥匙串")
        return der


def identity(setup=False):
    keychain = login_keychain()
    found = certificates(keychain)
    if setup and not PIN.exists():
        if found:
            sys.exit("已有同名签名证书，请先核对本机签名指纹，未更改钥匙串")
        PIN.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        der = generate(keychain)
        with PIN.open("x") as f:
            f.write(hashlib.sha256(der).hexdigest() + "\n")
        found = [der]
    if not PIN.is_file():
        sys.exit("首次构建请先运行 python3 scripts/sign-macos.py --setup")
    if (
        len(found) != 1
        or PIN.read_text().strip() != hashlib.sha256(found[0]).hexdigest()
    ):
        sys.exit("本机签名身份与记录不一致，停止打包，未生成替代证书")
    run(OPENSSL, "x509", "-inform", "der", "-checkend", "0", "-noout", data=found[0])
    # Apple's codesign identity and certificate requirement syntax use the
    # certificate's SHA-1 identifier. Above we compare the full SHA-256 pin.
    return keychain, hashlib.sha1(found[0]).hexdigest()


def sign(path, identifier, keychain, leaf):
    rule = f'identifier "{identifier}" and certificate leaf = H"{leaf}"'
    run(
        SIGN,
        "--force",
        *(["--options", "runtime"] if not identifier.endswith(".network") else []),
        "--sign",
        leaf,
        "--keychain",
        keychain,
        "--timestamp=none",
        "--identifier",
        identifier,
        "-r",
        "=designated => " + rule,
        path,
    )
    run(SIGN, "--verify", "--strict", "--deep", "-R", "=" + rule, path)
    if run(SIGN, "-dr-", path).decode().strip() != "designated => " + rule:
        sys.exit("应用签名要求发生变化，已停止发布")


def build_vault(path, signing, parent=BUNDLE, test_chain=None):
    keychain, leaf = signing
    source = Path(__file__).resolve().parents[1] / "src-tauri/src/platform/keychain.m"
    if test_chain and parent == BUNDLE:
        sys.exit("测试程序不能使用正式标识")
    rule = f'identifier "{parent}" and certificate leaf = H"{leaf}"'
    run(
        "xcrun",
        "clang",
        "-Os",
        "-mmacosx-version-min=13.0",
        "-fobjc-arc",
        "-framework",
        "Security",
        "-framework",
        "Foundation",
        "-Wno-deprecated-declarations",
        "-DPT_VAULT_PARENT=" + json.dumps(rule),
        *(["-DPT_TEST_KEYCHAIN=" + json.dumps(str(test_chain))] if test_chain else []),
        source,
        "-o",
        path,
    )
    sign(path, parent + ".vault", keychain, leaf)
    info = subprocess.check_output(
        [SIGN, "-d", "--verbose=4", path], stderr=subprocess.STDOUT
    )
    return re.search(rb"^CDHash=([a-f0-9]{40})$", info, re.M)[1].decode()


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) == 3 and sys.argv[1] == "--vault":
        print(build_vault(Path(sys.argv[2]), identity()))
        sys.exit()
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 scripts/sign-macos.py --setup | path/to/PaneTide.app")
    if sys.argv[1] == "--setup":
        identity(True)
        print("PaneTide 本机签名身份已就绪")
    else:
        app = Path(sys.argv[1])
        info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
        if app.name != "PaneTide.app" or info.get("CFBundleIdentifier") != BUNDLE:
            sys.exit("只允许签署 PaneTide.app")
        if (BUNDLE + ".vault").encode() not in (
            app / "Contents/MacOS/panetide"
        ).read_bytes():
            sys.exit("缺少稳定的钥匙串组件，请使用 scripts/build-macos.sh 重新构建")
        sign(app, BUNDLE, *identity())
