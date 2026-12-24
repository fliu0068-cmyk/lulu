// The Host binds each operation to a single owner request and a verified scope.
// The setup panel probes access with the same executable as owner-approved file operations.
import Darwin
import Foundation

func status(_ code: Int32) -> String {
    switch code {
    case EPERM, EACCES, EROFS: return "denied"
    case ENOENT: return "missing"
    case ELOOP, ENOTDIR: return "unsupported"
    default: return "error"
    }
}

func directory(_ path: String) -> Int32 {
    guard path.hasPrefix("/"), !path.utf8.contains(0),
          !path.split(separator: "/").contains("..") else { errno = EINVAL; return -1 }
    return open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
}

func probe(_ path: String, writing: Bool) -> String {
    let fd = writing
        ? open(path, O_EVTONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        : directory(path)
    guard fd >= 0 else { return status(errno) }
    defer { close(fd) }
    guard let id = verified(fd, path) else { return "unsupported" }
    if !writing {
        let copy = dup(fd)
        guard copy >= 0 else { return "error" }
        guard let stream = fdopendir(copy) else { close(copy); return status(errno) }
        defer { closedir(stream) }
        errno = 0
        _ = readdir(stream)
        guard errno == 0 else { return status(errno) }
        return verified(fd, path, id) != nil ? "listed" : "unsupported"
    }
    let name = ".lulu-check-" + UUID().uuidString
    let file = openat(fd, name, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard file >= 0 else { return status(errno) }
    defer { close(file) }
    // Unlink the exclusive file immediately. The descriptor remains writable.
    var scratch = stat()
    guard sameFile(fd, name, file), unlinkat(fd, name, 0) == 0,
          fstat(file, &scratch) == 0, scratch.st_nlink == 0 else { return "cleanup" }
    var byte: UInt8 = 0
    guard write(file, &byte, 1) == 1, fsync(file) == 0 else { return status(errno) }
    return verified(fd, path, id) != nil ? "writable" : "unsupported"
}

// Bind the directory identity without scanning its entries before approval.
func identity(_ s: stat) -> String {
    "\(s.st_dev):\(s.st_ino):\(s.st_birthtimespec.tv_sec):\(s.st_birthtimespec.tv_nsec)"
}

func verified(_ fd: Int32, _ path: String, _ expected: String? = nil) -> String? {
    var s = stat()
    var name = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    guard fd >= 0, fstat(fd, &s) == 0, (s.st_mode & S_IFMT) == S_IFDIR,
          fcntl(fd, F_GETPATH, &name) == 0,
          String(cString: name) == path else { return nil }
    let value = identity(s)
    return expected == nil || expected == value ? value : nil
}

func sourceID(_ fd: Int32, _ name: String) -> String? {
    var s = stat()
    guard fstatat(fd, name, &s, AT_SYMLINK_NOFOLLOW) == 0,
          (s.st_mode & S_IFMT) == S_IFREG, s.st_nlink == 1 else { return nil }
    return identity(s) + ":\(s.st_size):\(s.st_ctimespec.tv_sec):\(s.st_ctimespec.tv_nsec)"
}

func monthOf(_ name: String) -> String? {
    guard !name.contains("/"), !name.contains("\0"),
          name.range(of: #"^[0-9]{4}-(0[1-9]|1[0-2])([ _-][^/\p{C}\p{Zl}\p{Zp}]*)?\.(pdf|docx|xlsx|pptx)$"#,
                     options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
    return String(name.prefix(7))
}

func scan(_ fd: Int32, remaining: Int) -> String {
    guard (0...10000).contains(remaining) else { return "error" }
    let copy = dup(fd)
    guard copy >= 0 else { return "error" }
    guard let dir = fdopendir(copy) else { close(copy); return "error" }
    defer { closedir(dir) }
    var results: [[String:String]] = []
    var count = 0
    while true {
        errno = 0
        guard let row = readdir(dir) else {
            guard errno == 0 else { return "error" }
            break
        }
        let name = withUnsafePointer(to: &row.pointee.d_name) {
            $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXNAMLEN) + 1) {
                String(validatingUTF8: $0)
            }
        }
        if name == "." || name == ".." { continue }
        count += 1
        guard count <= remaining else { return "limit" }
        guard let name, monthOf(name) != nil else { continue }
        guard results.count < 200 else { return "limit" }
        results.append(["name": name, "id": sourceID(fd, name) ?? ""])
    }
    let inventory: [String: Any] = ["checked": count, "files": results]
    guard let data = try? JSONSerialization.data(withJSONObject: inventory) else { return "error" }
    return String(decoding: data, as: UTF8.self)
}

func archive(_ args: [String]) -> String {
    let path = args[2]
    guard path.hasPrefix("/"), path != "/", !path.split(separator: "/").contains("..") else { return "unsafe" }
    if args[1] == "identity" {
        let root = open(path, O_EVTONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY)
        guard root >= 0 else { return status(errno) }
        defer { close(root) }
        return verified(root, path) ?? "unsafe"
    }
    let src = directory(path)
    guard src >= 0 else { return status(errno) }
    defer { close(src) }
    guard verified(src, path, args[3]) != nil else { return "changed" }
    if args[1] == "scan" { return scan(src, remaining: Int(args[4]) ?? -1) }
    if args[1] == "mkdir" {
        let month = args[4]
        guard monthOf(month + ".pdf") == month else { return "unsafe" }
        let made = mkdirat(src, month, 0o700) == 0
        guard made || errno == EEXIST else { return status(errno) }
        let child = openat(src, month, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard child >= 0 else { return "unsafe" }
        defer { close(child) }
        guard verified(child, path + "/" + month) != nil else { return "changed" }
        return made ? "made" : "exists"
    }
    let dest = args[4], name = args[6]
    guard let month = monthOf(name), !args[7].isEmpty,
          sourceID(src, name) == args[7] else { return "changed" }
    let dst = directory(dest)
    guard dst >= 0 else { return status(errno) }
    defer { close(dst) }
    guard verified(dst, dest, args[5]) != nil, args[3] != args[5] else { return "changed" }
    var a = stat(), b = stat()
    guard fstat(src, &a) == 0, fstat(dst, &b) == 0, a.st_dev == b.st_dev else { return "volume" }
    guard mkdirat(dst, month, 0o700) == 0 || errno == EEXIST else { return status(errno) }
    let folder = openat(dst, month, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard folder >= 0 else { return "unsafe" }
    defer { close(folder) }
    guard fstat(folder, &b) == 0, a.st_dev == b.st_dev,
          verified(folder, dest + "/" + month) != nil, verified(src, path, args[3]) != nil,
          verified(dst, dest, args[5]) != nil, sourceID(src, name) == args[7] else { return "changed" }
    // Both endpoints are single components interpreted relative to pinned
    // descriptors. Do not emulate exclusive rename with an existence check.
    guard renameatx_np(src, name, folder, name, UInt32(RENAME_EXCL)) == 0 else {
        return errno == EEXIST ? "conflict" : status(errno)
    }
    var final = stat()
    guard fstatat(folder, name, &final, AT_SYMLINK_NOFOLLOW) == 0,
          args[7].hasPrefix(identity(final) + ":"), verified(folder, dest + "/" + month) != nil
    else { return "uncertain" }
    return "moved"
}


// A text edit binds metadata only until the owner approves. No file
// contents leave the helper, including when a match is missing or ambiguous.
let textLimit = 1024 * 1024

func editVersion(_ fd: Int32, _ path: String) -> String? {
    var s = stat()
    var actual = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    guard fd >= 0, fstat(fd, &s) == 0, (s.st_mode & S_IFMT) == S_IFREG,
          s.st_uid == geteuid(), s.st_mode & 0o7111 == 0, s.st_nlink == 1,
          s.st_size >= 0, s.st_size <= textLimit,
          fcntl(fd, F_GETPATH, &actual) == 0, String(cString: actual) == path else { return nil }
    return identity(s) + ":\(s.st_size):\(s.st_ctimespec.tv_sec):\(s.st_ctimespec.tv_nsec):\(s.st_mtimespec.tv_sec):\(s.st_mtimespec.tv_nsec)"
}

func readText(_ fd: Int32) -> Data? {
    var s = stat()
    guard fstat(fd, &s) == 0, s.st_size >= 0, s.st_size <= textLimit else { return nil }
    var bytes = Data(count: Int(s.st_size))
    let count = bytes.withUnsafeMutableBytes { pread(fd, $0.baseAddress, $0.count, 0) }
    guard count == s.st_size, !bytes.contains(0), String(data: bytes, encoding: .utf8) != nil else { return nil }
    return bytes
}

func sameFile(_ dir: Int32, _ name: String, _ fd: Int32) -> Bool {
    var named = stat(), opened = stat()
    return fstatat(dir, name, &named, AT_SYMLINK_NOFOLLOW) == 0 &&
        fstat(fd, &opened) == 0 && opened.st_nlink == 1 &&
        identity(named) == identity(opened)
}

// The project and the named parent must remain the same directories on
// the same volume. Resolve the parent from the held project descriptor.
func projectID(_ fd: Int32, _ path: String) -> String? {
    var s = stat()
    let parts = path.split(separator: "/")
    guard parts.count >= 3, !parts.contains(where: { $0.hasPrefix(".") }),
          fstat(fd, &s) == 0, s.st_uid == geteuid(), s.st_mode & 0o022 == 0,
          let value = verified(fd, path) else { return nil }
    return value
}

func textPath(_ folder: String, _ name: String) -> Bool {
    let lower = name.lowercased()
    return folder.hasPrefix("/") && folder != "/" && !name.contains("/") && !name.hasPrefix(".") &&
          !folder.split(separator: "/").contains(where: { $0.hasPrefix(".") }) &&
          (lower.hasSuffix(".md") || lower.hasSuffix(".txt")) &&
          !["agents.md", "claude.md", "skill.md", "gemini.md"].contains(lower)
}

// Metadata probes use edit-info. Read only the two confirmed files and
// expose only the outcome. Check both held paths again after the reads.
func compareText(_ args: [String]) -> String {
    let project = args[2], target = args[4], name = args[5]
    let other = args[7], draft = args[8]
    guard textPath(target, name), textPath(other, draft),
          target == project || target.hasPrefix(project + "/"),
          other != project, !other.hasPrefix(project + "/") else { return "unsafe" }
    let flags = O_EVTONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC
    let base = open(project, flags)
    guard base >= 0 else { return status(errno) }
    defer { close(base) }
    guard projectID(base, project) == args[3] else { return "changed" }
    let relative = target == project ? "." : String(target.dropFirst(project.count + 1))
    let dir = openat(base, relative, flags)
    guard dir >= 0 else { return status(errno) }
    defer { close(dir) }
    let ref = open(other, flags)
    guard ref >= 0 else { return status(errno) }
    defer { close(ref) }
    guard sourceID(dir, name) != nil, sourceID(ref, draft) != nil else { return "changed" }
    let readFlags = O_RDONLY | O_SHLOCK | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK
    let first = openat(dir, name, readFlags)
    guard first >= 0 else { return status(errno) }
    defer { close(first) }
    let second = openat(ref, draft, readFlags)
    guard second >= 0 else { return status(errno) }
    defer { close(second) }
    func matches(_ folder: Int32, _ file: Int32, _ offset: Int) -> Bool {
        let path = args[offset], leaf = args[offset + 1]
        guard let parent = verified(folder, path), sameFile(folder, leaf, file),
              let version = editVersion(file, path + "/" + leaf) else { return false }
        return parent + "|" + version == args[offset + 2]
    }
    func current() -> Bool {
        var a = stat(), b = stat()
        return projectID(base, project) == args[3] && fstat(base, &a) == 0 &&
            fstat(dir, &b) == 0 && a.st_dev == b.st_dev &&
            matches(dir, first, 4) && matches(ref, second, 7)
    }
    guard current(), let left = readText(first), let right = readText(second),
          current() else { return "changed" }
    return left == right ? "same" : "different"
}

func editText(_ args: [String]) -> String {
    let folder = args[2], name = args[3], preview = args[1] == "edit-info"
    guard textPath(folder, name) else { return "unsafe" }
    let scoped = args[1] == "project-edit"
    let project = scoped ? args[6] : ""
    let flagsDir = O_EVTONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC
    let base = scoped ? open(project, flagsDir) : -1
    defer { if base >= 0 { close(base) } }
    let dir: Int32
    if scoped {
        guard base >= 0, projectID(base, project) == args[7],
              folder == project || folder.hasPrefix(project + "/") else { return "changed" }
        let relative = folder == project ? "." : String(folder.dropFirst(project.count + 1))
        guard !relative.split(separator: "/").contains("..") else { return "unsafe" }
        dir = openat(base, relative, flagsDir)
    } else {
        dir = open(folder, flagsDir)
    }
    guard dir >= 0 else { return status(errno) }
    func stillInProject() -> Bool {
        if !scoped { return true }
        var a = stat(), b = stat()
        return projectID(base, project) == args[7] && fstat(base, &a) == 0 &&
            fstat(dir, &b) == 0 && a.st_dev == b.st_dev
    }
    defer { close(dir) }
    guard stillInProject(), let parent = verified(dir, folder), preview || parent == args[4],
          sourceID(dir, name) != nil else { return "changed" }
    let flags = preview ? O_EVTONLY : (O_RDWR | O_EXLOCK)
    let original = openat(dir, name, flags | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
    guard original >= 0 else { return errno == EWOULDBLOCK ? "busy" : status(errno) }
    defer { close(original) }
    let path = folder + "/" + name
    guard let version = editVersion(original, path), sameFile(dir, name, original) else { return "changed" }
    if preview { return parent + "|" + version }
    guard version == args[5] else { return "changed" }
    guard let words = try? JSONDecoder().decode([String].self, from: FileHandle.standardInput.readDataToEndOfFile()),
          words.count == 2, words.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 2048 && !$0.utf8.contains(0) }),
          words[0] != words[1] else { return "unsafe" }
    guard let before = readText(original) else { return "invalid-text" }
    let old = Data(words[0].utf8)
    guard let match = before.range(of: old) else { return "no-match" }
    // A second occurrence may overlap the first one.
    guard before.range(of: old, in: (match.lowerBound + 1)..<before.endIndex) == nil else { return "ambiguous" }
    var after = before
    after.replaceSubrange(match, with: words[1].utf8)
    guard after.count <= textLimit else { return "limit" }

    // Stage an exclusive clone with the original metadata. Do not truncate
    // the owner's file or fall back to an unchecked path-based write.
    let scratch = ".lulu-edit-" + UUID().uuidString
    guard stillInProject(), verified(dir, folder, parent) != nil, editVersion(original, path) == version,
          sameFile(dir, name, original) else { return "changed" }
    guard fclonefileat(original, dir, scratch, UInt32(CLONE_ACL)) == 0 else { return "staging" }
    let recovery = "check:" + scratch
    let staged = openat(dir, scratch, O_RDWR | O_EXLOCK | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard staged >= 0 else { return recovery }
    defer { close(staged) }
    var source = stat(), copy = stat()
    guard fstat(original, &source) == 0, fstat(staged, &copy) == 0,
          source.st_uid == copy.st_uid, source.st_gid == copy.st_gid, source.st_mode == copy.st_mode,
          identity(source) != identity(copy), sameFile(dir, scratch, staged),
          readText(staged) == before else { return recovery }
    func discard(_ reason: String) -> String {
        guard sameFile(dir, scratch, staged), unlinkat(dir, scratch, 0) == 0 else { return recovery }
        return reason
    }
    let written = after.withUnsafeBytes { pwrite(staged, $0.baseAddress, $0.count, 0) }
    guard written == after.count, ftruncate(staged, off_t(after.count)) == 0, fsync(staged) == 0,
          readText(staged) == after else { return discard("staging") }
    guard stillInProject(), verified(dir, folder, parent) != nil, editVersion(original, path) == version,
          sameFile(dir, name, original), sameFile(dir, scratch, staged) else { return discard("changed") }
    // Swap keeps both objects available for verification. A missing name
    // fails instead of creating a new document. Never delete an unknown file.
    guard renameatx_np(dir, scratch, dir, name, UInt32(RENAME_SWAP)) == 0 else { return discard("staging") }
    guard stillInProject(), verified(dir, folder, parent) != nil, sameFile(dir, name, staged),
          readText(staged) == after, readText(original) == before,
          sameFile(dir, scratch, original), unlinkat(dir, scratch, 0) == 0 else { return recovery }
    return "edited"
}

let args = CommandLine.arguments
if args.count == 3 && ["list", "write-probe"].contains(args[1]) {
    print(probe(args[2], writing: args[1] == "write-probe"))
} else if args.count == 3 && args[1] == "project-id" {
    let fd = open(args[2], O_EVTONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    defer { if fd >= 0 { close(fd) } }
    print(projectID(fd, args[2]) ?? "unsafe")
} else if args.count == 10 && args[1] == "compare-text" {
    print(compareText(args))
} else if (args.count == 4 && args[1] == "edit-info") || (args.count == 6 && args[1] == "edit") ||
          (args.count == 8 && args[1] == "project-edit") {
    print(editText(args))
} else if (args.count == 3 && args[1] == "identity") ||
          (args.count == 5 && ["scan", "mkdir"].contains(args[1])) ||
          (args.count == 8 && args[1] == "move") {
    print(archive(args))
} else { exit(64) }
