# ZCode tasks

## Purpose

Let an owner use their installed ZCode agent and its account for a task while receiving the usual AgentHerd approvals and completion report.

## ADDED Requirements

### Requirement: Run the owner's installed bridge

AgentHerd SHALL launch the owner's installed ZCode ACP bridge, use its backend discovery, and pass through an explicit `ZCODE_BIN` override. The stable bridge version floor of `0.95.1` and the required mode `build` MUST NOT be overridden by profile configuration. The Agent page SHALL identify a missing bridge and give actionable guidance for an unsupported version or backend or sign-in failures reported by the bridge.

#### Scenario: Use the bridge's default backend

- **WHEN** the owner starts ZCode with no backend override
- **THEN** the bridge can use the CLI on its process `PATH`, including when both installations exist
- **AND** a discoverable ZCode Desktop backend is sufficient when the standalone CLI is absent

#### Scenario: Select the desktop backend explicitly

- **WHEN** both backends exist and the owner sets `ZCODE_BIN` to the desktop entry
- **THEN** the bridge uses that entry for the task

#### Scenario: An installation or account needs attention

- **WHEN** the bridge is missing or unsupported, or it reports a missing backend or unusable sign-in
- **THEN** AgentHerd identifies the failing step, tells the owner what to check and keeps credentials out of the diagnostic

#### Scenario: Local configuration requests a weaker requirement

- **WHEN** a ZCode profile override tries to change `build` or permit an older bridge
- **THEN** the required mode remains `build` and the bridge version floor remains stable `0.95.1`
- **AND** an unsupported bridge cannot create a task session

### Requirement: Dispatch ZCode on the owner's request

AgentHerd SHALL use ZCode only when authorized by the owner for the specific task. A new task SHALL use the account's default model unless the owner explicitly selects a supported ZCode model. When a model was named, AgentHerd MUST confirm it as the effective model before dispatch. The Herder SHALL use its configured model for natural-language dispatch.

#### Scenario: Start directly with no AgentHerd model service

- **WHEN** the owner sends `/run zcode <dir> <task>` with a usable ZCode account and an empty AgentHerd model-service list
- **THEN** the task runs on ZCode with its default model and the owner receives the usual task report on completion

#### Scenario: Name ZCode in a request to the Herder

- **WHEN** a fresh owner message begins with an explicit ZCode selection and gives actual work, for example `Use ZCode for this task: …`
- **THEN** the Herder may dispatch the full owner message or the complete owner task text once, using the named model only if the owner selected it in that request

#### Scenario: The owner confirms a folder

- **WHEN** AgentHerd sends its dedicated ZCode folder card for the authorized task and the owner immediately selects one of the card's real directory choices
- **THEN** the original authorization carries to the chosen folder for that same work only
- **AND** an ordinary Herder question, even one listing directories, cannot carry that authorization; unrelated messages or cards, arbitrary answer text, and Herder tool arguments cannot create it

#### Scenario: More work on an existing ZCode task

- **WHEN** a fresh typed owner message to the Herder uniquely identifies a saved ZCode task by title, full ID or eight-character ID and requests more work
- **THEN** the Herder may dispatch the whole owner message to that task, not a rewrite
- **AND** Herder-generated prompts, schedules, intake and PR watches cannot dispatch work to it

#### Scenario: ZCode is installed and a task names no agent

- **WHEN** an ordinary task starts without a request to use ZCode
- **THEN** AgentHerd does not select ZCode, including when it is the only installed profile

### Requirement: Verify approval behavior before work

AgentHerd MUST verify the effective ZCode session mode (`build`) before sending any work on a new, loaded or replacement session. Session lifecycle operations MUST be serialized. Forwarded file writes, shell commands and external actions MUST reach the approval pipeline before execution. A missing, ambiguous or timed-out permission decision MUST NOT authorize an action. AgentHerd cannot decide calls that ZCode does not forward. The [qualification record](../../evidence/qualification.md) distinguishes observed permission requests from decisions and observed effects.

#### Scenario: A new or recovered session needs preparation

- **WHEN** AgentHerd opens, loads or replaces a ZCode session, even if it has already advertised `build`
- **THEN** AgentHerd verifies `build` for the running session within one timeout covering the mode RPC and the matching session notification, or stops and tells the owner why the session cannot run
- **AND** a default, a mismatched reply or a missing confirmation does not allow work, including queued prompts, replay or completion summaries

#### Scenario: Setup is still in progress

- **WHEN** a prompt, shutdown or recovery arrives while the session is still being prepared
- **THEN** lifecycle operations cannot race preparation into dispatch
- **AND** MCP clients may initialize and list tools while setup is in progress, but cannot call tools until the task session is ready

#### Scenario: A named model is not confirmed

- **WHEN** a new or recovered session refuses the owner's selected model or does not report it as effective
- **THEN** AgentHerd stops without dispatching work or falling back to the account default

#### Scenario: A guarded action is denied on a new or resumed task

- **WHEN** ZCode requests an action that the pipeline refers to the owner
- **THEN** the owner sees the action and its target through the normal approval channel before it runs
- **AND** denying it leaves the target untouched

#### Scenario: The owner allows an action

- **WHEN** the bound owner approves a pending action for this request
- **THEN** ZCode receives the matching one-time decision and can finish the task
- **AND** a non-owner response cannot grant permission

#### Scenario: A forwarded request identifies WebFetch

- **WHEN** ZCode forwards an identifiable WebFetch request, by tool kind or known WebFetch title
- **THEN** the request cannot be allowed without a fresh one-time owner decision, regardless of the approval mode, and any enforced denial remains effective
- **AND** the owner's card uses a validated HTTP(S) destination from `rawInput.url`, never a destination guessed from the title
- **AND** a missing or unsafe-to-display destination cancels the request without an approval card

#### Scenario: The session drifts to another mode mid-turn

- **WHEN** a running session reports a mode other than the established `build`
- **THEN** AgentHerd starts closing the connection before updating approval cards and ends the task instead of continuing under an unverified mode

### Requirement: Preserve the account choice across recovery

AgentHerd SHALL exclude ZCode from automatic fallback for other tasks. When a ZCode task cannot continue on ZCode, AgentHerd SHALL inform the owner and require an explicit choice before starting work on a different agent or account.

#### Scenario: Another agent fails

- **WHEN** an ordinary task cannot start its next turn or reopen its original agent
- **THEN** AgentHerd never starts ZCode as an automatic substitute

#### Scenario: ZCode loses a saved session

- **WHEN** the saved ZCode session cannot load but a fresh ZCode session is usable
- **THEN** the task can continue on ZCode using existing task history only after verifying `build` and confirming any saved explicit model as effective

#### Scenario: ZCode itself is unavailable

- **WHEN** a ZCode task cannot start or reopen on the selected account
- **THEN** the owner is told what failed and no alternative account or agent starts without their choice
