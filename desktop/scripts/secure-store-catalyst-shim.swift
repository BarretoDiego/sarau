
#if targetEnvironment(macCatalyst) // sarau-desktop: catalyst
// Appended to expo-secure-store's SecureStoreModule.swift by desktop/scripts/patch-node-modules.sh.
// Mac Catalyst always uses the data protection keychain, which needs a keychain-access-groups
// entitlement (provisioning profile). An ad hoc build cannot carry it, so every SecItem call
// fails with errSecMissingEntitlement (-34018). These module-level functions shadow the
// Security ones inside this module only and keep the values in a 0600 property list under
// ~/Library/Application Support/<bundle id>/. Remove when the app is signed with a team.
private enum CatalystSecureFile {
  static let lock = NSLock()
  static var url: URL {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent(Bundle.main.bundleIdentifier ?? "org.selfstream.sarau", isDirectory: true)
    try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return base.appendingPathComponent("secure-store.plist")
  }
  static func load() -> [String: Data] {
    guard let data = try? Data(contentsOf: url),
          let dict = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Data] else { return [:] }
    return dict
  }
  static func save(_ dict: [String: Data]) -> OSStatus {
    guard let data = try? PropertyListSerialization.data(fromPropertyList: dict, format: .binary, options: 0) else { return errSecIO }
    do {
      try data.write(to: url, options: .atomic)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
      return errSecSuccess
    } catch { return errSecIO }
  }
  static func key(_ query: CFDictionary) -> String? {
    let q = query as NSDictionary
    guard let service = q[kSecAttrService as String] as? String else { return nil }
    let account = (q[kSecAttrAccount as String] as? Data)?.base64EncodedString()
      ?? (q[kSecAttrAccount as String] as? String) ?? ""
    return service + "\u{1F}" + account
  }
}

func SecItemAdd(_ attributes: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
  CatalystSecureFile.lock.lock(); defer { CatalystSecureFile.lock.unlock() }
  guard let k = CatalystSecureFile.key(attributes),
        let value = (attributes as NSDictionary)[kSecValueData as String] as? Data else { return errSecParam }
  var dict = CatalystSecureFile.load()
  if dict[k] != nil { return errSecDuplicateItem }
  dict[k] = value
  return CatalystSecureFile.save(dict)
}

func SecItemUpdate(_ query: CFDictionary, _ attributesToUpdate: CFDictionary) -> OSStatus {
  CatalystSecureFile.lock.lock(); defer { CatalystSecureFile.lock.unlock() }
  guard let k = CatalystSecureFile.key(query) else { return errSecParam }
  var dict = CatalystSecureFile.load()
  guard dict[k] != nil else { return errSecItemNotFound }
  if let value = (attributesToUpdate as NSDictionary)[kSecValueData as String] as? Data { dict[k] = value }
  return CatalystSecureFile.save(dict)
}

func SecItemDelete(_ query: CFDictionary) -> OSStatus {
  CatalystSecureFile.lock.lock(); defer { CatalystSecureFile.lock.unlock() }
  guard let k = CatalystSecureFile.key(query) else { return errSecParam }
  var dict = CatalystSecureFile.load()
  guard dict.removeValue(forKey: k) != nil else { return errSecItemNotFound }
  return CatalystSecureFile.save(dict)
}

func SecItemCopyMatching(_ query: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
  CatalystSecureFile.lock.lock(); defer { CatalystSecureFile.lock.unlock() }
  guard let k = CatalystSecureFile.key(query) else { return errSecParam }
  guard let value = CatalystSecureFile.load()[k] else { return errSecItemNotFound }
  result?.pointee = value as CFData
  return errSecSuccess
}
#endif
