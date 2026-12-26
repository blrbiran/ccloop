# ccloop

ccloop runs a coding task through **plan, execute and verify** with Claude Code, Codex or oh-my-pi. You supply a
contract that defines the goal, allowed changes, budget and acceptance checks. ccloop runs each attempt in an
isolated Git worktree and saves the state, usage and verification evidence for review and recovery.

```text
contract.json ──▶ ccloop run ──▶ plan → execute → verify ──▶ approved? ──▶ succeeded
                                   (one Git worktree)           │
                                            │                   └────────▶ next attempt, if budget remains
                                            └────────────────────────────▶ evidence in the run directory
```

| Who | Owns |
|---|---|
| **Contract** | Goal, boundaries, budget and acceptance criteria. You write it. |
| **Controller** (ccloop) | The phase loop, budget accounting, worktree isolation, run state, ownership and crash recovery. |
| **Adapter** | Runs a phase with the selected agent. The phase boundary carries a JSON request and result. |

**The controller never pushes, merges or deletes a branch.** You decide what to land after reviewing the evidence.

## Who it's for

- **Run a coding task locally.** Use the standalone CLI when you want an agent to work within a defined scope and leave a diff and check results you can review.
- **Integrate a controller.** An orchestrator such as Orca can use ccloop's JSON-over-stdio interface to start runs, collect evidence and manage handoffs. [Orca](https://github.com/blrbiran/Orca) · [Control protocol](docs/control-protocol-v1.md)

## For agents and automation

- **Define the work.** Start with the [example contract](examples/v1/first-run-contract.json) and the
  [contract schema and rules](docs/reference.md#writing-a-contract). Set explicit write scope, budgets and acceptance
  checks before starting a run. Use the [agent table and selection file](docs/reference.md#the-agents-table-and-the-selection-file)
  to pin the agent configuration.
- **Read the terminal evidence.** For standalone `run`, record the exit code and parse `loop-state.json` in the
  explicit `--run-dir`. For a successful attempt, read `attempts/<n>/verify.json` for approval and check evidence,
  then inspect the published Git ref for the actual change. An interrupted or failed attempt may not have produced
  verification evidence. See the [run directory layout](docs/operations.md#the-run-directory).
- **Integrate through the protocol.** Start with the [no-model `control features` check](#check-the-install-without-a-model):
  require exit `0` and parse stdout as one JSON object with `protocol: 1`. It needs no run directory, agents table or
  credentials. For real runs, use [the control protocol](docs/control-protocol-v1.md#current-cli-and-protocol-extensions)
  for envelope schemas, exit codes and `collect`/evidence reads. Execution acceptance is not a terminal result.

## Install

Use Node.js 22 or newer and Git on macOS or Linux. Run this from a checkout of ccloop. V1 is private to npm and installed from source.

```sh
npm ci
```

`npm ci` builds `dist/cli.js` through the package's `prepare` script.

## First result

### Check the install without a model

From the ccloop checkout, run:

```sh
echo '{}' | node dist/cli.js control features
```

Exit `0` and a JSON object containing `"protocol":1` confirm the CLI can answer a control request. This step needs no agent installation or credentials.

### Run one task in a disposable repository

This example uses a working, authenticated Codex installation for planning and execution. ccloop runs the final check locally. The contract permits one attempt and records a 50,000-token budget. Codex accounts usage at phase boundaries, so the token limit is soft. The walkthrough was exercised with a test substitute for Codex. Live provider execution is untested.

Start in the ccloop checkout. The setup commits a starting greeting and a check that compares the exact bytes, including the final newline.

```sh
CCLOOP_DIR=$(pwd -P)
DEMO_DIR=$(mktemp -d)
cd "$DEMO_DIR"
DEMO_DIR=$(pwd -P)
RUN_DIR="$DEMO_DIR/run-1"
git init -q --template= repo
printf 'Hello, world!\n' > repo/greeting.txt
cat > repo/check.sh <<'SH'
#!/bin/sh
if printf 'Hello, ccloop!\n' | cmp -s - greeting.txt; then
  printf '%s\n' 'greeting.txt matches exactly'
else
  printf '%s\n' 'greeting.txt differs from the expected bytes' >&2
  exit 1
fi
SH
git -C repo add -- greeting.txt check.sh
git -C repo -c core.hooksPath=/dev/null -c commit.gpgsign=false \
  -c user.name=Demo -c user.email=demo@example.invalid commit -qm 'Add starting greeting and check'
```

Stay in `$DEMO_DIR` for the rest of the example. The [contract](examples/v1/first-run-contract.json) resolves `./repo` from there. These commands save the detected Codex installation and ask ccloop to resolve its default model and selection hash. If detection fails or the default model is unavailable on your account, see [agent setup](docs/reference.md#the-agents-table-and-the-selection-file).

```sh
umask 077
node "$CCLOOP_DIR/dist/cli.js" agents detect > "$DEMO_DIR/detected.json"
node -e '
  const { schema, installations: { codex } } = require("./detected.json").table;
  if (!codex) throw new Error("No Codex installation detected");
  console.log(JSON.stringify({ schema, installations: { codex } }));
' > "$DEMO_DIR/agents.json"
node "$CCLOOP_DIR/dist/cli.js" agents validate "$DEMO_DIR/agents.json"
printf '%s\n' '{"agent":{"agent":"codex"}}' |
  node "$CCLOOP_DIR/dist/cli.js" control capabilities --agents "$DEMO_DIR/agents.json" > "$DEMO_DIR/capabilities.json"
node -e '
  const { selection, configHash } = require("./capabilities.json");
  console.log(JSON.stringify({ selection, configHash }));
' > "$DEMO_DIR/selection.json"
```

Once validation exits `0` and the selection file is ready, start the run:

```sh
node "$CCLOOP_DIR/dist/cli.js" run \
  --contract "$CCLOOP_DIR/examples/v1/first-run-contract.json" \
  --run-dir "$RUN_DIR" \
  --agents "$DEMO_DIR/agents.json" \
  --agent-selection "$DEMO_DIR/selection.json"
echo "exit=$?"
```

Inspect the result even if the run fails. An attempt that stops before verification may have only some of these files.

```sh
cat "$RUN_DIR/loop-state.json"
cat "$RUN_DIR/attempts/1/verify.json"
cat "$RUN_DIR/attempts/1/diff.patch"
git -C repo show --format= refs/ccloop/run-1/attempts/1
```

A successful run exits `0`, writes `"status": "succeeded"` in `loop-state.json`, and records `"approved": true` and the `greeting.txt matches exactly` check output in `verify.json`. `diff.patch` holds the change that git shows in the worktree, cut at 32 KiB; the Git commit is the whole change, from `Hello, world!` to `Hello, ccloop!`.

## What happens on disk

Each attempt runs in its own detached worktree, leaving the source checkout's files and branch as they were. ccloop normally removes the attempt worktree after publishing its commit under `refs/ccloop/<run-id>/attempts/<n>` in the source repository. The commit and the patch let you inspect the result after cleanup.

The run directory also keeps the contract, frozen agent selection, state, event log and per-attempt evidence. Use the state and lease records to diagnose an interrupted run. See the [run directory layout and recovery rules](docs/operations.md#the-run-directory).

## CLI summary

| Command | What it does | Exit codes |
|---|---|---|
| `run` | Start a loop from a contract | `0` succeeded, `2` other terminal state, `1` argument or load error |
| `resume` | Adopt an interrupted run with its frozen agent selection | Same as `run` |
| `ls` | List observed run state under a root | `0` scanned, `1` root unreadable |
| `sweep` | Look for resumable runs and attempt to adopt them up to a limit | `0` completed, `1` error |
| `unlock` | Handle a stuck owner-transfer lock | `0` no lock remains, `1` refused |
| `agents` | Detect or validate installed agent CLIs and list models | `0` answered, `1` error |
| `control` | Exchange JSON with an external controller | `0` answered, `2` named refusal, `1` input or handler error |

## Documentation

- [Operations](docs/operations.md) covers command syntax, recovery, stopping, worktrees and evidence.
- [Contract and adapter reference](docs/reference.md) covers the schema, agent setup, budgets, tool rules, multi-repo runs and development.
- [Control protocol](docs/control-protocol-v1.md) covers orchestration, envelopes, collection and evidence reads.
