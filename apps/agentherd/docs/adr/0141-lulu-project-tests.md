# ADR 0141. Run each owner-selected project test in its original directory

Local implementation. Extends [ADR 0139](0139-lulu-scoped-files.md).

A file choice cannot bound a program or its descendants. A working
directory only tells a process where to start. A broad directory read
rule can expose unrelated data through an existing hard link. A language
hook can help resolve modules but cannot confine a native process.

The paired Host recognizes a small typed request before any model runs.
It never gives a worker an executable capability. A fixed test plan has
one positive choice. Its action cannot be changed by a reply. Retire the
current scope before checking a replacement cache. Recheck all other
identities. No approval, action or command is saved for reuse.

The non-privileged Mac helper opens each directory without following
links. It checks owner, mode, physical name, device, inode and birth time.
For named files also check change time, modification time, size, file type
and link count. Metadata checks precede approval. At launch, compare the
same observations and enter the held project directory with fchdir.
These checks detect changes. They cannot make a mutable project immutable.

## Restricted test

Use an OS profile with a default denial, the system loader rules and the
packaged Node executable. Only this Node can execute as a child. The test
can list the project root. No general project read rule exists. Hand the
selected files to the bootstrap as read-only descriptors. Verify that the
same paths cannot be opened directly before running any selected code.
Use Node module hooks to resolve named CommonJS imports from those inputs.
Create an exclusive scratch file under the selected cache, unlink it and
pass its descriptor. Bound writes to 8 MiB with a hard file-size limit.
The test gets no network, inherited application environment or ordinary
temporary directory. Reject unsupported runtime or policy combinations.
An unavailable restriction never selects the machine choice.

This profile relies on the Mac sandbox command and system loader policy.
They are OS-specific implementation details. Repeat the signed launch
and denial tests on each supported system. Resource exhaustion and hostile
code running independently as the same account are outside this boundary.

## Machine test

Only the explicit, separate machine decision allows the fixed npm steps.
Use the app's Node, a locally installed npm CLI from a known prefix and a
small environment. Check package.json, the lock files and project npm
configuration again before each step. A successful install may create
or change dependencies. Skip install lifecycle scripts. The subsequent
test can run arbitrary package scripts, including pretest and posttest,
as the current account. The project, its dependencies and its configuration
must be trusted. The selected project is the starting point. This choice
offers no isolation of account data, network, credentials or other files.

## Lifetime and result

The helper starts a new process group and owns its leader until cleanup.
The Host keeps a separate pipe open through this step. Cancellation or
an abrupt Host exit closes the pipe. The helper terminates this group
before reaping its leader. An independent process that leaves the group
may survive. Completed changes and transmitted data cannot be recalled.
A separate start marker is closed before running project code. Ignore
project output. Report start, exit status, interruption or uncertainty.
One install must finish successfully and the policy must still be current
before starting a test. Never automatically retry an unknown result.

The report names the project and the selected test entry, never the full
parent path or captured output. Zero is a process exit status. A project
can skip assertions, swallow blocked operations or print a false result.
Never present that exit as independent verification of test assertions.
Report uncertainty against the step that was running. A lost policy
after installation prevents testing without erasing the observed exit.
