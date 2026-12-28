import AppKit
import Darwin
import ImageIO

enum PromptError: Error { case invalid }

/// Read a single bounded JSON line, retaining at most one extra input chunk.
final class PromptReader {
    private var pending = Data()
    private var chunk = [UInt8](repeating: 0, count: 8192)
    private var cursor = 0
    private var count = 0

    func next() throws -> Prompt? {
        while true {
            if cursor == count {
                count = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
                if count == -1 && errno == EINTR { count = 0; cursor = 0; continue }
                guard count >= 0 else { throw PromptError.invalid }
                if count == 0 {
                    guard pending.isEmpty else { throw PromptError.invalid }
                    return nil
                }
                cursor = 0
            }
            let end = chunk[cursor..<count].firstIndex(of: 10) ?? count
            guard pending.count + end - cursor <= 201_024 else { throw PromptError.invalid }
            pending.append(contentsOf: chunk[cursor..<end])
            cursor = end
            if cursor < count {
                cursor += 1
                let line = pending
                pending = Data()
                return try Prompt.decode(line)
            }
        }
    }
}

enum Prompt {
    case model, verify, qr(CGImage), close

    static func decode(_ line: Data) throws -> Prompt {
        guard line.first == 123, line.last == 125,
              String(data: line, encoding: .utf8) != nil,
              let fields = try JSONSerialization.jsonObject(with: line) as? [String: String]
        else { throw PromptError.invalid }
        if fields == ["op": "model"] { return .model }
        if fields == ["op": "close"] { return .close }
        if fields == ["event": "verify"] { return .verify }
        guard fields.count == 2, fields["event"] == "qr", let url = fields["png"] else {
            throw PromptError.invalid
        }
        let prefix = "data:image/png;base64,"
        guard url.utf8.count <= 200_000, url.hasPrefix(prefix),
              let data = Data(base64Encoded: String(url.dropFirst(prefix.count))),
              data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]),
              data.count >= 45, data[12..<16].elementsEqual("IHDR".utf8),
              data.suffix(12).elementsEqual([0,0,0,0,73,69,78,68,174,66,96,130])
        else { throw PromptError.invalid }

        func word(_ offset: Int) -> Int {
            data[offset..<offset + 4].reduce(0) { ($0 << 8) | Int($1) }
        }
        let width = word(16)
        guard word(8) == 13, width == word(20), (21...2048).contains(width)
        else { throw PromptError.invalid }
        // Accept the single-frame PNG image emitted by the QR generator. Do not
        // pass profiles, text, animation, or other ancillary chunks to ImageIO.
        var offset = 8
        while offset < data.count {
            guard offset <= data.count - 12 else { throw PromptError.invalid }
            let length = word(offset)
            guard length <= data.count - offset - 12,
                  let type = String(bytes: data[offset + 4..<offset + 8], encoding: .ascii),
                  ["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "gAMA", "sRGB", "pHYs"].contains(type)
            else { throw PromptError.invalid }
            offset += 12 + length
        }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) as String? == "public.png",
              CGImageSourceGetStatus(source) == .statusComplete,
              CGImageSourceGetCount(source) == 1,
              let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
              CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
              image.width == width, image.height == width
        else { throw PromptError.invalid }
        return .qr(image)
    }
}

enum InputKind {
    case model, verification

    func result(_ value: String) -> [String: String]? {
        let bytes = value.utf8
        switch self {
        case .model:
            guard (12...512).contains(bytes.count), bytes.allSatisfy({ (33...126).contains($0) }) else { return nil }
            return ["key": value]
        case .verification:
            guard (3...12).contains(bytes.count), bytes.allSatisfy({ (48...57).contains($0) }) else { return nil }
            return ["code": value]
        }
    }
}

private final class QRView: NSView {
    let image: CGImage

    init(_ image: CGImage) {
        self.image = image
        super.init(frame: .zero)
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel("微信登录二维码")
    }

    required init?(coder: NSCoder) { nil }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        let inset = bounds.insetBy(dx: 24, dy: 24)
        let scale = window?.backingScaleFactor ?? 1
        let pixels = floor(min(inset.width, inset.height) * scale)
        let multiple = floor(pixels / CGFloat(image.width))
        let side = (multiple >= 1 ? multiple * CGFloat(image.width) : pixels) / scale
        context.interpolationQuality = .none
        context.draw(image, in: CGRect(x: floor((bounds.width-side)*scale/2)/scale,
                                       y: floor((bounds.height-side)*scale/2)/scale, width: side, height: side))
    }
}

private final class PromptWindow: NSObject, NSWindowDelegate, NSApplicationDelegate, NSTextFieldDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 490),
                                  styleMask: [.titled, .closable], backing: .buffered, defer: false)
    private var first: Prompt?
    private let reader: PromptReader
    private var field: NSSecureTextField?
    private var kind: InputKind?
    private var formHint: NSTextField?
    private var isModel = false
    private var modelSent = false

    init(first: Prompt, reader: PromptReader) {
        self.first = first
        self.reader = reader
        super.init()
        window.title = "Lulu 私人连接"
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.sharingType = .none
        window.tabbingMode = .disallowed
        window.center()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let frame = first else { return }
        first = nil
        if case .model = frame { isModel = true }
        show(frame)
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        DispatchQueue.global(qos: .userInitiated).async { [reader] in
            do {
                while let frame = try reader.next() {
                    DispatchQueue.main.sync { self.receive(frame) }
                }
                DispatchQueue.main.async { self.finish() }
            } catch {
                DispatchQueue.main.async { self.finish(65) }
            }
        }
    }

    private func receive(_ frame: Prompt) {
        switch frame {
        case .close: finish()
        case .model: finish(65)
        case .verify, .qr:
            guard !isModel else { finish(65) }
            show(frame)
        }
    }

    private func resetField() {
        if let editor = field?.currentEditor() as? NSTextView {
            editor.string = ""
            editor.undoManager?.removeAllActions()
        }
        field?.stringValue = ""
        field = nil
        formHint = nil
        kind = nil
        window.defaultButtonCell = nil
    }

    private func show(_ frame: Prompt) {
        resetField()
        switch frame {
        case .model:
            form(title: "设置模型密钥", hint: "输入服务使用的模型 API 密钥。", kind: .model)
        case .verify:
            form(title: "输入微信验证码", hint: "输入微信提示的 3 至 12 位数字。", kind: .verification)
        case .qr(let image):
            let qr = QRView(image)
            qr.widthAnchor.constraint(equalToConstant: 336).isActive = true
            qr.heightAnchor.constraint(equalToConstant: 336).isActive = true
            content(title: "用本人微信扫码", hint: "请在微信中确认登录。二维码过期后，请回到连接设置重新扫码。", control: qr)
        case .close: finish()
        }
    }

    private func form(title: String, hint: String, kind: InputKind) {
        let entry = NSSecureTextField(frame: .zero)
        entry.delegate = self
        entry.target = self
        entry.action = #selector(submit)
        entry.font = .systemFont(ofSize: 17)
        entry.setAccessibilityLabel(title)
        entry.widthAnchor.constraint(equalToConstant: 336).isActive = true
        field = entry
        self.kind = kind
        content(title: title, hint: hint, control: entry)
        window.makeFirstResponder(entry)
    }

    private func content(title: String, hint: String, control: NSView? = nil) {
        let heading = NSTextField(labelWithString: title)
        heading.font = .boldSystemFont(ofSize: 21)
        let help = NSTextField(wrappingLabelWithString: hint)
        help.widthAnchor.constraint(equalToConstant: 336).isActive = true
        help.textColor = .secondaryLabelColor
        formHint = help
        let cancelButton = NSButton(title: modelSent ? "关闭" : "取消", target: self, action: #selector(cancel))
        cancelButton.keyEquivalent = "\u{1b}"
        var actions = [cancelButton]
        if field != nil {
            let ok = NSButton(title: "提交", target: self, action: #selector(submit))
            ok.keyEquivalent = "\r"
            actions.append(ok)
            window.defaultButtonCell = ok.cell as? NSButtonCell
        }
        let bar = NSStackView(views: actions)
        let stack = NSStackView(views: [heading, help] + (control.map { [$0] } ?? []) + [bar])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        let pane = NSView()
        window.contentView = pane
        pane.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: pane.leadingAnchor, constant: 24),
            stack.topAnchor.constraint(equalTo: pane.topAnchor, constant: 24)
        ])
        window.setContentSize(NSSize(width: 384, height: 48 + stack.fittingSize.height))
        window.recalculateKeyViewLoop()
        if field == nil { window.makeFirstResponder(cancelButton) }
    }

    func controlTextDidBeginEditing(_ notification: Notification) {
        guard let editor = field?.currentEditor() as? NSTextView else { return }
        editor.allowsUndo = false
        editor.isAutomaticTextCompletionEnabled = false
        editor.isAutomaticTextReplacementEnabled = false
        editor.isAutomaticSpellingCorrectionEnabled = false
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        editor.isContinuousSpellCheckingEnabled = false
    }

    @objc private func submit() {
        guard let field, let kind else { return }
        guard let response = kind.result(field.stringValue) else {
            let message = kind == .model ? "请输入 12 至 512 个半角可见字符，不含空格。" : "请输入 3 至 12 位半角数字。"
            formHint?.stringValue = message
            NSAccessibility.post(element: window, notification: .announcementRequested,
                                 userInfo: [.announcement: message, .priority: NSAccessibilityPriorityLevel.high.rawValue])
            window.makeFirstResponder(field)
            return
        }
        resetField()
        emit(response)
        modelSent = isModel
        content(title: "已提交", hint: "正在等待服务确认。")
    }

    private func emit(_ response: [String: String]) {
        do {
            var data = try JSONSerialization.data(withJSONObject: response)
            data.append(10)
            try FileHandle.standardOutput.write(contentsOf: data)
        } catch { finish(74) }
    }

    @objc private func cancel() {
        if !modelSent { emit(["op": "cancel"]) }
        finish()
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool { cancel(); return false }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply { cancel(); return .terminateNow }

    private func finish(_ status: Int32 = 0) -> Never {
        resetField()
        window.orderOut(nil)
        Darwin.exit(status)
    }
}

#if !PROMPT_TESTS
@main
struct Main {
    static func main() {
        guard CommandLine.arguments.count == 1 else { Darwin.exit(64) }
        for descriptor in [STDIN_FILENO, STDOUT_FILENO] {
            var info = stat()
            guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFIFO || (info.st_mode & S_IFMT) == S_IFSOCK
            else { Darwin.exit(64) }
        }
        signal(SIGPIPE, SIG_IGN)
        let reader = PromptReader()
        do {
            guard let first = try reader.next() else { return }
            if case .close = first { return }
            let app = NSApplication.shared
            app.setActivationPolicy(.accessory)
            let delegate = PromptWindow(first: first, reader: reader)
            app.delegate = delegate
            withExtendedLifetime(delegate) { app.run() }
        } catch { Darwin.exit(65) }
    }
}
#endif
