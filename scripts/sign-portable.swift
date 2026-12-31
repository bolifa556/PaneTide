// Build-host only. The Ed25519 seed never enters the repository, package,
// shell arguments or build logs. Only an explicit setup may create it.
import CryptoKit
import Foundation
import Security

enum Failure: Error { case usage, unavailable, differentIdentity, invalidManifest }
let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "dev.panetide.distribution.v1",
    kSecAttrAccount as String: "portable"
]
func identity(_ setup: Bool) throws -> Curve25519.Signing.PrivateKey {
    var lookup = query
    lookup[kSecReturnData as String] = true
    var found: CFTypeRef?
    let result = SecItemCopyMatching(lookup as CFDictionary, &found)
    if result == errSecSuccess, let bytes = found as? Data {
        return try Curve25519.Signing.PrivateKey(rawRepresentation: bytes)
    }
    guard setup && result == errSecItemNotFound else { throw Failure.unavailable }
    let key = Curve25519.Signing.PrivateKey()
    var item = query
    item[kSecAttrLabel as String] = "PaneTide portable release signing"
    item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    item[kSecValueData as String] = key.rawRepresentation
    guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw Failure.unavailable }
    return key
}
// Validate a whole release before asking Keychain once. Verification is
// public-key only and can run independently on a clean checkout.
struct Manifest {
    let bytes: Data
    let signature: URL
    let target: String
    let version: String

    init(_ argument: String) throws {
        let url = URL(fileURLWithPath: argument)
        bytes = try Data(contentsOf: url)
        guard url.lastPathComponent == "bundle.json", bytes.count < 1_048_576,
              let value = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              value["product"] as? String == "dev.panetide.desktop",
              let target = value["target"] as? String,
              ["Windows-x64", "Linux-x64"].contains(target),
              let version = value["version"] as? String, !version.isEmpty,
              let files = value["files"] as? [String: String],
              files[target == "Windows-x64" ? "PaneTide.exe" : "PaneTide"] != nil,
              files["plugins/PaneTide-Network.ptplugin.gz"] != nil,
              files.values.allSatisfy({ $0.count == 64 && $0.allSatisfy(\.isHexDigit) })
        else { throw Failure.invalidManifest }
        self.target = target
        self.version = version
        signature = url.deletingPathExtension().appendingPathExtension("sig")
    }
}
func run() throws {
    let args = CommandLine.arguments
    guard args.count >= 3 else { throw Failure.usage }
    let pin = URL(fileURLWithPath: args[2])
    let setup = args[1] == "--setup"
    if setup {
        guard args.count == 3 else { throw Failure.usage }
        let exists = FileManager.default.fileExists(atPath: pin.path)
        let key = try identity(!exists)
        let expected = Data((key.publicKey.rawRepresentation.base64EncodedString()+"\n").utf8)
        if !exists { try expected.write(to: pin, options: .withoutOverwriting) }
        guard try Data(contentsOf: pin) == expected else { throw Failure.differentIdentity }
        return
    }
    guard ["--sign", "--verify"].contains(args[1]), (4...5).contains(args.count)
        else { throw Failure.usage }
    let items = try args.dropFirst(3).map(Manifest.init)
    guard Set(items.map(\.target)).count == items.count,
          Set(items.map(\.version)).count == 1 else { throw Failure.invalidManifest }
    let text = try String(contentsOf: pin, encoding: .utf8)
    guard let raw = Data(base64Encoded: text.trimmingCharacters(in: .newlines))
        else { throw Failure.differentIdentity }
    let pub = try Curve25519.Signing.PublicKey(rawRepresentation: raw)
    if args[1] == "--sign" {
        let key = try identity(false)
        guard key.publicKey.rawRepresentation == raw else { throw Failure.differentIdentity }
        for item in items {
            let signature = try key.signature(for: item.bytes)
            guard pub.isValidSignature(signature, for: item.bytes) else { throw Failure.differentIdentity }
            try signature.write(to: item.signature, options: .atomic)
        }
    }
    for item in items {
        let signature = try Data(contentsOf: item.signature)
        guard pub.isValidSignature(signature, for: item.bytes) else { throw Failure.differentIdentity }
    }
}
do { try run() }
catch { fputs("PaneTide signing failed (\(error))\n",stderr);exit(1) }
