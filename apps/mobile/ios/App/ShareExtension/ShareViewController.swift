import UIKit
import UniformTypeIdentifiers

/// iOS Share Extension entry point that forwards shared text, web URLs, titles, and file references
/// to the Ramulus host app via `ramulus://share#...`, parsed by `apps/mobile/src/share-intake.ts`.
final class ShareViewController: UIViewController {
  private static let appGroupIdentifier = "group.dev.ramulus.mobile"
  private static let maxTextCharacters = 16_000
  private static let maxFiles = 4

  private var didProcessItems = false

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !didProcessItems else { return }
    didProcessItems = true
    processExtensionItems()
  }

  private func processExtensionItems() {
    guard let inputItems = extensionContext?.inputItems as? [NSExtensionItem], !inputItems.isEmpty else {
      completeExtension()
      return
    }

    let group = DispatchGroup()
    let lock = NSLock()
    var sharedTitle: String?
    var textParts: [String] = []
    var sharedURL: String?
    var fileRefs: [(uri: String, name: String?, mime: String?)] = []

    for item in inputItems {
      if sharedTitle == nil, let attributedTitle = item.attributedTitle?.string.trimmingCharacters(in: .whitespacesAndNewlines), !attributedTitle.isEmpty {
        sharedTitle = attributedTitle
      }
      if let contentText = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines), !contentText.isEmpty {
        lock.lock()
        textParts.append(contentText)
        lock.unlock()
      }

      guard let attachments = item.attachments else { continue }
      for provider in attachments {
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
          group.enter()
          provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { loaded, _ in
            defer { group.leave() }
            guard let url = loaded as? URL else { return }
            if url.isFileURL {
              if let copied = self.stageFileInAppGroup(url) {
                lock.lock()
                if fileRefs.count < Self.maxFiles {
                  fileRefs.append((uri: copied.absoluteString, name: url.lastPathComponent, mime: self.mimeType(for: url)))
                }
                lock.unlock()
              }
            } else if url.scheme == "http" || url.scheme == "https" {
              lock.lock()
              if sharedURL == nil {
                sharedURL = url.absoluteString
              }
              lock.unlock()
            }
          }
        } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
          group.enter()
          provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { loaded, _ in
            defer { group.leave() }
            if let text = loaded as? String {
              let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
              if !trimmed.isEmpty {
                lock.lock()
                textParts.append(trimmed)
                lock.unlock()
              }
            }
          }
        } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
          group.enter()
          provider.loadItem(forTypeIdentifier: UTType.image.identifier, options: nil) { loaded, _ in
            defer { group.leave() }
            if let url = loaded as? URL, url.isFileURL, let copied = self.stageFileInAppGroup(url) {
              lock.lock()
              if fileRefs.count < Self.maxFiles {
                fileRefs.append((uri: copied.absoluteString, name: url.lastPathComponent, mime: self.mimeType(for: url) ?? "image/jpeg"))
              }
              lock.unlock()
            }
          }
        } else if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
          group.enter()
          provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { loaded, _ in
            defer { group.leave() }
            if let url = loaded as? URL, url.isFileURL, let copied = self.stageFileInAppGroup(url) {
              lock.lock()
              if fileRefs.count < Self.maxFiles {
                fileRefs.append((uri: copied.absoluteString, name: url.lastPathComponent, mime: self.mimeType(for: url)))
              }
              lock.unlock()
            }
          }
        }
      }
    }

    group.notify(queue: .main) {
      let combinedText = textParts
        .filter { !$0.isEmpty }
        .joined(separator: "\n")
        .prefix(Self.maxTextCharacters)
      let textString = combinedText.isEmpty ? nil : String(combinedText)

      if let deepLink = self.buildShareDeepLink(
        title: sharedTitle,
        text: textString,
        url: sharedURL,
        files: fileRefs
      ) {
        self.openHostApp(with: deepLink)
      }
      self.completeExtension()
    }
  }

  private func buildShareDeepLink(
    title: String?,
    text: String?,
    url: String?,
    files: [(uri: String, name: String?, mime: String?)]
  ) -> URL? {
    var queryItems: [URLQueryItem] = []
    if let title, !title.isEmpty {
      queryItems.append(URLQueryItem(name: "title", value: title))
    }
    if let text, !text.isEmpty {
      queryItems.append(URLQueryItem(name: "text", value: text))
    }
    if let url, !url.isEmpty {
      queryItems.append(URLQueryItem(name: "url", value: url))
    }
    for file in files {
      queryItems.append(URLQueryItem(name: "file", value: file.uri))
      if let name = file.name, !name.isEmpty {
        queryItems.append(URLQueryItem(name: "name", value: name))
      }
      if let mime = file.mime, !mime.isEmpty {
        queryItems.append(URLQueryItem(name: "mime", value: mime))
      }
    }
    guard !queryItems.isEmpty else { return nil }

    var fragmentBuilder = URLComponents()
    fragmentBuilder.queryItems = queryItems
    guard let encodedFragment = fragmentBuilder.percentEncodedQuery, !encodedFragment.isEmpty else {
      return nil
    }
    return URL(string: "ramulus://share#\(encodedFragment)")
  }

  private static let maxStagedFileBytes: Int64 = 50 * 1024 * 1024
  private static let stagedFileRetentionSeconds: TimeInterval = 24 * 60 * 60

  private func pruneStaleInboxFiles(in inboxDir: URL) {
    let fm = FileManager.default
    let cutoff = Date().addingTimeInterval(-Self.stagedFileRetentionSeconds)
    guard let entries = try? fm.contentsOfDirectory(
      at: inboxDir,
      includingPropertiesForKeys: [.contentModificationDateKey],
      options: [.skipsHiddenFiles]
    ) else { return }
    for fileURL in entries {
      if let values = try? fileURL.resourceValues(forKeys: [.contentModificationDateKey]),
         let modified = values.contentModificationDate,
         modified < cutoff {
        try? fm.removeItem(at: fileURL)
      }
    }
  }

  private func stageFileInAppGroup(_ sourceURL: URL) -> URL? {
    guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroupIdentifier) else {
      return sourceURL
    }
    let inboxDir = container.appendingPathComponent("SharedInbox", isDirectory: true)
    do {
      if let values = try? sourceURL.resourceValues(forKeys: [.fileSizeKey]),
         let size = values.fileSize,
         Int64(size) > Self.maxStagedFileBytes {
        return nil
      }
      try FileManager.default.createDirectory(at: inboxDir, withIntermediateDirectories: true)
      pruneStaleInboxFiles(in: inboxDir)
      let safeName = "\(UUID().uuidString)-\(sourceURL.lastPathComponent)"
      let destination = inboxDir.appendingPathComponent(safeName)
      if FileManager.default.fileExists(atPath: destination.path) {
        try FileManager.default.removeItem(at: destination)
      }
      try FileManager.default.copyItem(at: sourceURL, to: destination)
      return destination
    } catch {
      return sourceURL
    }
  }

  private func mimeType(for url: URL) -> String? {
    guard !url.pathExtension.isEmpty,
          let type = UTType(filenameExtension: url.pathExtension) else {
      return nil
    }
    return type.preferredMIMEType
  }

  private func openHostApp(with url: URL) {
    var responder: UIResponder? = self
    let openSelector = sel_registerName("openURL:")
    while let current = responder {
      if let application = current as? UIApplication {
        application.open(url, options: [:], completionHandler: nil)
        return
      }
      if current.responds(to: openSelector) {
        _ = current.perform(openSelector, with: url)
        return
      }
      responder = current.next
    }
  }

  private func completeExtension() {
    extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
  }
}
