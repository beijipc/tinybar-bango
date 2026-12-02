import Foundation

/// Reads the active account and weekly usage cache written locally by Grok Bot.app
/// under `~/Library/Application Support/Grok Bot/sand-client-persistence`.
struct GrokBotCache: Sendable {
    var persistenceDir: URL

    init(persistenceDir: URL = GrokBotCache.defaultPersistenceDir()) {
        self.persistenceDir = persistenceDir
    }

    static func defaultPersistenceDir() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Grok Bot/sand-client-persistence", isDirectory: true)
    }

    func activeAccountID() -> String? {
        guard let data = readBlob(forKey: "sand.client.slice.client-meta.account-slot"),
              let slot = try? JSONDecoder().decode(AccountSlot.self, from: data),
              let account = slot.value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !account.isEmpty
        else { return nil }
        return account
    }

    func isAvailable() -> Bool {
        guard let account = activeAccountID() else { return false }
        let file = blobURL(forKey: weeklyUsageKey(for: account))
        return FileManager.default.fileExists(atPath: file.path)
    }

    func fetch(now: Date = Date()) throws -> ProviderSnapshot {
        guard let account = activeAccountID(),
              let data = readBlob(forKey: weeklyUsageKey(for: account))
        else { throw ProviderError.notConfigured }

        guard let cache = try? JSONDecoder().decode(WeeklyUsageCache.self, from: data),
              cache.value?.kind == "present",
              let usage = cache.value?.reading?.usage,
              let percentUsed = usage.percentUsed
        else { throw GrokUsageAPI.noLimit }

        let resetsAt = usage.nextResetMs.map { Date(timeIntervalSince1970: $0 / 1000.0) }
        if let resetsAt, resetsAt <= now {
            throw GrokUsageAPI.periodEnded
        }
        let fetchedAt = cache.value?.reading?.readAtMs.map { Date(timeIntervalSince1970: $0 / 1000.0) } ?? now
        let window = LimitWindow(
            id: "weekly",
            title: "Weekly",
            usedPercent: min(max(percentUsed, 0), 100),
            resetsAt: resetsAt,
            durationSeconds: 7 * 86400
        )
        let plan = GrokLogins.text(usage.grokPlanLabel)
        return ProviderSnapshot(provider: .grok, plan: plan, windows: [window], source: .cli, fetchedAt: fetchedAt)
    }

    // MARK: Helpers

    private func weeklyUsageKey(for account: String) -> String {
        "sand.client.slice.account.\(Self.encodeURIComponent(account)).weekly-usage.cache"
    }

    private func blobURL(forKey key: String) -> URL {
        persistenceDir.appendingPathComponent("\(Self.base32LowerNoPad(Data(key.utf8))).blob", isDirectory: false)
    }

    private func readBlob(forKey key: String) -> Data? {
        try? Data(contentsOf: blobURL(forKey: key))
    }

    static func encodeURIComponent(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.!~*'()")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    static func base32LowerNoPad(_ data: Data) -> String {
        let alphabet = Array("abcdefghijklmnopqrstuvwxyz234567")
        var out = ""
        var buffer = 0
        var bitsLeft = 0
        for byte in data {
            buffer = (buffer << 8) | Int(byte)
            bitsLeft += 8
            while bitsLeft >= 5 {
                bitsLeft -= 5
                out.append(alphabet[(buffer >> bitsLeft) & 0x1F])
            }
        }
        if bitsLeft > 0 {
            out.append(alphabet[(buffer << (5 - bitsLeft)) & 0x1F])
        }
        return out
    }

    // MARK: Wire types

    private struct AccountSlot: Decodable {
        var value: String?
    }

    private struct WeeklyUsageCache: Decodable {
        var value: Value?

        struct Value: Decodable {
            var kind: String?
            var reading: Reading?
        }

        struct Reading: Decodable {
            var usage: Usage?
            var readAtMs: Double?
        }

        struct Usage: Decodable {
            var percentUsed: Double?
            var nextResetMs: Double?
            var grokPlanLabel: String?
        }
    }
}
