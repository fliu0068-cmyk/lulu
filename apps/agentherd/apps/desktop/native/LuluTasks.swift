// A non-privileged Mac launcher. The Host supplies one fixed operation, a
// metadata snapshot and the packaged bootstrap. No shell parses owner text.
import Darwin
import Foundation

struct Request: Decodable {
    let action: String
    let project: String
    let cache: String?
    let names: [String]
    let node: String
    let npm: String?
    let expected: [String]?
    let bootstrap: String?
}

func fail() -> Never { exit(125) }

func nameOf(_ fd: Int32) -> String? {
    var name = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    guard fcntl(fd, F_GETPATH, &name) == 0 else { return nil }
    return String(validatingUTF8: name)
}

func identity(_ fd: Int32, _ path: String, directory: Bool = false,
              runtime: Bool = false) -> String {
    var s = stat()
    guard fd >= 0, fstat(fd, &s) == 0, nameOf(fd) == path,
          (s.st_uid == geteuid() || (runtime && s.st_uid == 0)),
          s.st_mode & 0o022 == 0 else { fail() }
    let id = "\(s.st_dev):\(s.st_ino):\(s.st_birthtimespec.tv_sec):\(s.st_birthtimespec.tv_nsec)"
    if directory {
        guard (s.st_mode & S_IFMT) == S_IFDIR else { fail() }
        return id
    }
    guard (s.st_mode & S_IFMT) == S_IFREG, s.st_nlink == 1,
          runtime || (s.st_size > 0 && s.st_size <= 1048576 && s.st_mode & 0o7111 == 0)
    else { fail() }
    return id + ":\(s.st_size):\(s.st_ctimespec.tv_sec):\(s.st_ctimespec.tv_nsec):\(s.st_mtimespec.tv_sec):\(s.st_mtimespec.tv_nsec)"
}

func folder(_ path: String) -> Int32 {
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count >= 4, parts.first == "", !path.utf8.contains(0),
          !parts.dropFirst().contains(where: { $0.isEmpty || $0.hasPrefix(".") }) else { fail() }
    let fd = open(path, O_EVTONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    guard fd >= 0 else { fail() }
    return fd
}

func runtimeID(_ path: String) -> String {
    let fd = open(path, O_EVTONLY | O_NOFOLLOW_ANY | O_CLOEXEC)
    let id = identity(fd, path, runtime: true)
    close(fd)
    return id
}

func scratch(_ dir: Int32) -> Int32 {
    // An unlinked file has no path another process can replace with an alias.
    let name = ".lulu-test-" + UUID().uuidString
    let fd = openat(dir, name, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    var s = stat()
    guard fd >= 0, unlinkat(dir, name, 0) == 0, fstat(fd, &s) == 0,
          s.st_nlink == 0, s.st_uid == geteuid(), (s.st_mode & S_IFMT) == S_IFREG
    else { fail() }
    return fd
}

// Host owns the other endpoint of fd 4. Closing it cancels this step even
// if the Host dies without running cleanup. The command has its own group.
// Keep its leader waitable until the last group signal, so the group ID
// cannot be reused by an unrelated command while it is being cleaned up.
func run(_ executable: String, _ args: [String]) -> Never {
    var control = pollfd(fd: 4, events: Int16(POLLIN), revents: 0)
    var attr: posix_spawnattr_t?
    guard fcntl(4, F_SETFD, FD_CLOEXEC) == 0,
          posix_spawnattr_init(&attr) == 0,
          posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP)) == 0,
          posix_spawnattr_setpgroup(&attr, 0) == 0 else { fail() }
    let argv = ([executable] + args).map { strdup($0) } + [nil]
    var pid: pid_t = 0
    let start = DispatchTime.now().uptimeNanoseconds
    signal(SIGCHLD, SIG_DFL)
    guard poll(&control, 1, 0) == 0,
          posix_spawn(&pid, executable, nil, &attr, argv, environ) == 0, pid > 1
    else { fail() }
    close(3)
    while DispatchTime.now().uptimeNanoseconds - start < 300_000_000_000 {
        var info = siginfo_t()
        let result = waitid(P_PID, id_t(pid), &info, WEXITED | WNOWAIT | WNOHANG)
        if result < 0 && errno == EINTR { continue }
        // Never signal a number for which we no longer own a waitable child.
        if result < 0 && errno == ECHILD { fail() }
        if result < 0 || info.si_pid == pid || poll(&control, 1, 40) != 0 { break }
    }
    _ = kill(-pid, SIGKILL)
    var status: Int32 = 0
    while waitpid(pid, &status, 0) < 0 { if errno != EINTR { fail() } }
    // Darwin's WIFEXITED and WEXITSTATUS macros are not imported into Swift.
    if status & 0x7f == 0 { exit((status >> 8) & 0xff) }
    // A signal is an unconfirmed outcome, never an invented npm exit code.
    _ = kill(getpid(), SIGKILL)
    fail()
}

// No blanket file access to the project or cache. Node can list the working
// directory, read the approved descriptors and pass capabilities to its
// descendants. Paths in this profile are parameters, never interpolated rules.
let profile = """
(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-fork)
(allow process-exec (literal (param "NODE")))
(allow file-read* file-map-executable (literal (param "NODE")))
(allow file-read* (require-all (literal (param "PROJECT")) (vnode-type DIRECTORY)))
(allow file-read-metadata (literal "/") (literal "/dev/null"))
(allow file-read* file-write-data (literal "/dev/null"))
(allow sysctl-read)
"""

guard CommandLine.arguments.count == 2,
      ["inspect", "launch"].contains(CommandLine.arguments[1]),
      let request = try? JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile()),
      ["restricted", "install", "test"].contains(request.action) else { fail() }
let inspect = CommandLine.arguments[1] == "inspect"
let restricted = request.action == "restricted"
let base = folder(request.project)
let cache = request.cache.map { folder($0) }
let sandbox = "/usr/bin/sandbox-exec"
var ids = [identity(base, request.project, directory: true), runtimeID(request.node)]
var opened: [Int32] = []
if restricted {
    guard let cache, let path = request.cache, request.npm == nil,
          (1...9).contains(request.names.count),
          request.names.first?.hasSuffix(".test.cjs") == true else { fail() }
    ids += [identity(cache, path, directory: true), runtimeID(sandbox)]
} else {
    guard let npm = request.npm, npm.hasSuffix("/lib/node_modules/npm/bin/npm-cli.js"),
          cache == nil, request.names == ["package.json"] else { fail() }
    ids.append(runtimeID(npm))
}

// A one-run revision may name a module in another directory. Hold
// that directory until launch. Never give its descriptor to Node.
var parents: [(fd: Int32, path: String)] = []
for (index, input) in request.names.enumerated() {
    let external = input.hasPrefix("/")
    let name: String, dir: Int32, path: String
    if external {
        guard restricted, index > 0 else { fail() }
        let parent = (input as NSString).deletingLastPathComponent
        name = (input as NSString).lastPathComponent
        guard parent != request.project, parent + "/" + name == input else { fail() }
        dir = folder(parent)
        parents.append((dir, parent))
        path = input
    } else {
        name = input
        dir = base
        path = request.project + "/" + name
    }
    guard !name.isEmpty, !name.contains("/"), !name.utf8.contains(0), !name.hasPrefix("."),
          !restricted || name.hasSuffix(".cjs") else { fail() }
    let flags = restricted && !inspect ? O_RDONLY : O_EVTONLY
    let fd = openat(dir, name, flags | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    let id = identity(fd, path)
    guard !ids.contains(id) else { fail() }
    ids.append(id)
    opened.append(fd)
}
ids += parents.map { identity($0.fd, $0.path, directory: true) }
if !restricted {
    for name in ["package-lock.json", "npm-shrinkwrap.json", ".npmrc"] {
        let fd = openat(base, name, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        if fd >= 0 {
            ids.append(identity(fd, request.project + "/" + name))
            close(fd)
        } else if errno == ENOENT { ids.append("-") }
        else { fail() }
    }
    var modules = stat()
    if fstatat(base, "node_modules", &modules, AT_SYMLINK_NOFOLLOW) == 0 {
        guard (modules.st_mode & S_IFMT) == S_IFDIR, modules.st_uid == geteuid() else { fail() }
    } else if errno != ENOENT { fail() }
}

if inspect {
    guard let data = try? JSONEncoder().encode(ids) else { fail() }
    FileHandle.standardOutput.write(data)
    exit(0)
}
guard request.expected == ids, let code = request.bootstrap, !code.isEmpty,
      fcntl(3, F_GETFD) >= 0, fchdir(base) == 0,
      identity(base, request.project, directory: true) == ids[0] else { fail() }

if restricted {
    guard let cache, let path = request.cache,
          identity(cache, path, directory: true) == ids[2] else { fail() }
    // A file descriptor can still fill a volume. Bound writes even when a
    // selected Node module passes its scratch file to a child.
    var limit = rlimit(rlim_cur: 8 * 1024 * 1024, rlim_max: 8 * 1024 * 1024)
    guard setrlimit(RLIMIT_FSIZE, &limit) == 0 else { fail() }
    let fd = scratch(cache)
    guard setenv("LULU_TEST_CACHE_FD", String(fd), 1) == 0 else { fail() }
    for (index, parent) in parents.enumerated() {
        guard identity(parent.fd, parent.path, directory: true) == ids[4 + opened.count + index]
        else { fail() }
    }
    var inputs: [[String: Any]] = []
    for (index, file) in opened.enumerated() {
        let name = request.names[index]
        let path = name.hasPrefix("/") ? name : request.project + "/" + name
        guard identity(file, path) == ids[4 + index],
              fcntl(file, F_SETFD, 0) == 0 else { fail() }
        inputs.append(["name": name, "fd": file])
    }
    guard let data = try? JSONSerialization.data(withJSONObject: inputs),
          let sources = String(data: data, encoding: .utf8),
          setenv("LULU_TEST_INPUTS", sources, 1) == 0 else { fail() }
    run(sandbox, ["-D", "PROJECT=" + request.project, "-D", "NODE=" + request.node,
                  "-p", profile, request.node, "--input-type=commonjs", "-e", code])
}

let args = request.action == "install"
    ? ["install", "--ignore-scripts", "--no-save", "--no-audit", "--no-fund", "--fetch-retries=0"]
    : ["test"]
guard let npm = request.npm else { fail() }
run(request.node, ["--input-type=commonjs", "-e", code, "--", npm] + args)
