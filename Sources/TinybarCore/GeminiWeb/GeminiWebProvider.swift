import Foundation
import Network

/// Stores and serves usage data pushed locally over loopback by the Gemini Usage Bar Chrome extension.
/// No Google cookies, tokens, or macOS Keychain access are ever touched.
public enum GeminiWebCache {
    public struct Payload: Codable, Sendable, Equatable {
        public var currentPercent: Double
        public var currentReset: String?
        public var currentResetsAtMs: Double?
        public var weeklyPercent: Double
        public var weeklyReset: String?
        public var weeklyResetsAtMs: Double?
        public var updatedAtMs: Double?

        public init(
            currentPercent: Double,
            currentReset: String? = nil,
            currentResetsAtMs: Double? = nil,
            weeklyPercent: Double,
            weeklyReset: String? = nil,
            weeklyResetsAtMs: Double? = nil,
            updatedAtMs: Double? = nil
        ) {
            self.currentPercent = currentPercent
            self.currentReset = currentReset
            self.currentResetsAtMs = currentResetsAtMs
            self.weeklyPercent = weeklyPercent
            self.weeklyReset = weeklyReset
            self.weeklyResetsAtMs = weeklyResetsAtMs
            self.updatedAtMs = updatedAtMs
        }
    }

    public static var fileURL: URL {
        Paths.appSupport.appendingPathComponent("gemini-web-usage.json", isDirectory: false)
    }

    public static func load(from url: URL = fileURL) -> Payload? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Payload.self, from: data)
    }

    @discardableResult
    public static func save(_ payload: Payload, to url: URL = fileURL) throws -> Payload {
        var normalized = payload
        if normalized.updatedAtMs == nil {
            normalized.updatedAtMs = Date().timeIntervalSince1970 * 1000
        }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(normalized)
        try data.write(to: url, options: .atomic)
        return normalized
    }
}

public struct GeminiWebProvider: UsageProvider {
    public let id = ProviderID.geminiWeb
    private let cacheURL: URL

    public init(cacheURL: URL = GeminiWebCache.fileURL) {
        self.cacheURL = cacheURL
    }

    public func isConfigured() -> Bool {
        GeminiWebCache.load(from: cacheURL) != nil
    }

    public func fetch() async throws -> ProviderSnapshot {
        guard let payload = GeminiWebCache.load(from: cacheURL) else {
            throw ProviderError.notConfigured
        }
        let now = Date()
        let currentReset = payload.currentResetsAtMs.map { Date(timeIntervalSince1970: $0 / 1000.0) }
        let weeklyReset = payload.weeklyResetsAtMs.map { Date(timeIntervalSince1970: $0 / 1000.0) }
        let fetchedAt = payload.updatedAtMs.map { Date(timeIntervalSince1970: $0 / 1000.0) } ?? now

        let shortUsed = (currentReset != nil && currentReset! <= now) ? 0 : min(max(payload.currentPercent, 0), 100)
        let weeklyUsed = (weeklyReset != nil && weeklyReset! <= now) ? 0 : min(max(payload.weeklyPercent, 0), 100)

        let windows = [
            LimitWindow(id: "session", title: "5-hour", usedPercent: shortUsed, resetsAt: currentReset, durationSeconds: 5 * 3600),
            LimitWindow(id: "weekly", title: "Weekly", usedPercent: weeklyUsed, resetsAt: weeklyReset, durationSeconds: 7 * 86400),
        ]
        return ProviderSnapshot(provider: .geminiWeb, plan: "Pro", windows: windows, source: .browser, fetchedAt: fetchedAt)
    }
}

/// Loopback-only (127.0.0.1:19876) lightweight HTTP receiver for the Gemini Usage Bar extension.
public final class GeminiWebBridgeServer: @unchecked Sendable {
    public static let defaultPort: UInt16 = 39876
    private let port: UInt16
    private let onUpdate: @Sendable () -> Void
    private var listener: NWListener?
    private let queue = DispatchQueue(label: "tinybar.gemini-web-bridge")

    public init(port: UInt16 = defaultPort, onUpdate: @escaping @Sendable () -> Void) {
        self.port = port
        self.onUpdate = onUpdate
    }

    public func start() {
        guard listener == nil else { return }
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: port)!)
        guard let listener = try? NWListener(using: params) else { return }
        listener.newConnectionHandler = { [weak self] connection in
            self?.handle(connection)
        }
        listener.start(queue: queue)
        self.listener = listener
    }

    public func stop() {
        listener?.cancel()
        listener = nil
    }

    private func handle(_ connection: NWConnection) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, _ in
            defer { connection.cancel() }
            guard let self, let data, let raw = String(data: data, encoding: .utf8) else { return }
            let parts = raw.components(separatedBy: "\r\n\r\n")
            let head = parts.first ?? ""
            let body = parts.dropFirst().joined(separator: "\r\n\r\n")
            if head.hasPrefix("OPTIONS ") {
                let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nContent-Length: 0\r\n\r\n"
                connection.send(content: Data(resp.utf8), completion: .contentProcessed { _ in })
                return
            }
            if head.hasPrefix("POST "), let bodyData = body.data(using: .utf8),
               let payload = try? JSONDecoder().decode(GeminiWebCache.Payload.self, from: bodyData) {
                try? GeminiWebCache.save(payload)
                let resp = "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}"
                connection.send(content: Data(resp.utf8), completion: .contentProcessed { _ in })
                self.onUpdate()
                return
            }
            let resp = "HTTP/1.1 400 Bad Request\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n"
            connection.send(content: Data(resp.utf8), completion: .contentProcessed { _ in })
        }
    }
}
