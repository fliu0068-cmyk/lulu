# Optional Lulu project device

[简体中文](README.zh-CN.md)

This local package implements the device side of the personal project protocol.
Node 24 or later is required. There are no third-party runtime dependencies,
install hooks, executables to discover, automatic retries or background listeners.
The personal client and its conversation service work without this package.

## Build and remove an isolated copy

Run at the AgentHerd workspace root. Choose a new build directory and an empty
test project. Set `NEW_PACKAGE` to the new directory path, `ARCHIVES` to an
existing output directory and `EMPTY_TEST_PROJECT` to the empty project.
Keep the device journal in a separate, private directory.

```sh
node packages/project-extension/bin/build.ts "$NEW_PACKAGE"
npm pack "$NEW_PACKAGE" --pack-destination "$ARCHIVES" --offline --ignore-scripts
npm install --prefix "$EMPTY_TEST_PROJECT" --no-audit --no-fund --offline --ignore-scripts "$ARCHIVES/lulu-project-device-0.1.0.tgz"
npm uninstall --prefix "$EMPTY_TEST_PROJECT" --no-audit --no-fund --offline --ignore-scripts @lulu/project-device
```

For an isolated install test, run
`node packages/project-extension/bin/check-installed.ts "$ARCHIVES/lulu-project-device-0.1.0.tgz"`.
The check installs in a new temporary project, starts a separate Node process with a
restricted filesystem and an empty environment, checks both installed guides against
the sources, verifies a result, removes the package,
and reopens the conversation with the same paired client. It checks the retained
patch with Git and verifies that a different owner cannot read it.

## Connect one approved task

The device operator registers the workspace, file, exact source digest and change
locally. For example, the following task returns a one-line unified diff. Review it
in a separate working copy with `git apply --check --unidiff-zero`. It never edits
the source. A source path, shell command or tool arguments cannot arrive in the
service frame.

```js
import { openProjectDevice, previewReplacement } from "@lulu/project-device";

const device = openProjectDevice({
  device: "desk", project: "sample", journal: privateJournalPath,
  online: () => connection.isCurrent(),
  permitted: task => task === "preview" && localPolicy.permitsPreview(),
  tasks: {
    preview: previewReplacement(workspace, "add.ts", reviewedSha256,
      "export const add = (a, b) => a - b;",
      "export const add = (a, b) => a + b;"),
  },
});
// Pass only the authenticated request and cancellation signal to this handler.
const reply = await device.exchange(frame, signal);
device.close();
```

A standalone application embedding the service supplies a route with an owner,
device, project and exchange function. Managed profiles and standalone reminder
profiles reject this route. Establish the private transport and policy separately.
Do not expose this library as an unauthenticated server or give a worker an owner
database, conversation history, personal-service credentials or a general shell.
The local process and registered tasks are trusted. The library is not an OS sandbox.
Only register bounded, read-only or reversible computations that honor cancellation.
It cannot undo a side effect performed by an unrelated executor.

An owner sends `/project sample run preview` as a new message. Quote the original
request or its registration message and send `/project sample status` or
`/project sample cancel`. Commands expire after five minutes. An unavailable
device does not receive queued work. An uncertain submission needs a status lookup.
Keep the original device journal when recovering a lost receipt. A replacement has
a different session. Installation alone never resumes a task.

Before uninstalling, disconnect the route and close the device. Remove only the
package. Keep the private journal for outstanding queries. Saved results stay on
the conversation timeline and are readable without the device.
