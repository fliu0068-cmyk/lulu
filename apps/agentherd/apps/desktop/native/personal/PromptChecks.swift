import Foundation

@main
struct PromptChecks {
    static func main() throws {
        precondition(InputKind.model.result(String(repeating: "x", count: 11)) == nil)
        precondition(InputKind.model.result(String(repeating: "x", count: 512))?["key"]?.count == 512)
        precondition(InputKind.model.result(String(repeating: "x", count: 513)) == nil)
        precondition(InputKind.model.result("abc defghijk") == nil)
        precondition(InputKind.verification.result("001") == ["code": "001"])
        precondition(InputKind.verification.result("１２３") == nil)
        precondition(InputKind.verification.result("12") == nil)
        precondition(InputKind.verification.result("1234567890123") == nil)
        // The harness supplies one synthetic frame per expected result below.
        let reader = PromptReader()
        guard case .model = try reader.next(), case .verify = try reader.next(),
              case .qr(let first) = try reader.next(), first.width == 420,
              case .qr(let second) = try reader.next(), second.width == 21,
              case .close = try reader.next(), try reader.next() == nil
        else { exit(1) }
    }
}
