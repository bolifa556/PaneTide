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
func run() throws {
    let args = CommandLine.arguments
    guard args.count >= 3 else { throw Failure.usage }
    let pin = URL(fileURLWithPath: args[2])
    let setup = args[1] == "--setup"
    let exists = FileManager.default.fileExists(atPath: pin.path)
    let key = try identity(setup && !exists)
    let expected = Data((key.publicKey.rawRepresentation.base64EncodedString()+"\n").utf8)
    if setup && !exists { try expected.write(to: pin, options: .withoutOverwriting) }
    guard try Data(contentsOf: pin) == expected else { throw Failure.differentIdentity }
    if setup { return }
    guard args[1] == "--sign" && args.count == 4 else { throw Failure.usage }
    let url = URL(fileURLWithPath: args[3])
    let bytes = try Data(contentsOf: url)
    guard bytes.count < 1_048_576,
        let value = try JSONSerialization.jsonObject(with: bytes) as? [String:Any],
        value["product"] as? String == "dev.panetide.desktop",
        ["Windows-x64","Linux-x64"].contains(value["target"] as? String ?? ""),
        value["files"] is [String:String] else { throw Failure.invalidManifest }
    let signature = try key.signature(for: bytes)
    guard key.publicKey.isValidSignature(signature,for: bytes) else { throw Failure.differentIdentity }
    try signature.write(to: url.deletingPathExtension().appendingPathExtension("sig"), options: .atomic)
}
do { try run() }
catch { fputs("PaneTide signing failed (\(error))\n",stderr);exit(1) }
