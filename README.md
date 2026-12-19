# mescal

Mechanically enforced software correctness.

- **Decider**: pure state transitions
- **Rejections**: the expected failures, returned as values
- **Assertions**: throw on a state, event or command that should never exist
- **Properties**: the property catalogue and its tests
- **Mutants**: the mutation catalogue, which tests the properties and the fitness functions

## Parallel sessions

`claude -w <name>` starts Claude Code in `.claude/worktrees/<name>`. The worktree has a detached HEAD at `origin/main` and no branch. Hooks in `.claude/hooks/` create and remove these worktrees.

A plain `claude` session also moves into a worktree. `AGENTS.md` tells the agent to call `EnterWorktree` before it changes any files. That tool runs the same hooks. The first turns of the session still run in the main checkout.

Work still goes straight to `main`:

```sh
git fetch && git rebase origin/main   # sync (no upstream, so plain `git pull` won't work)
git push origin HEAD:main             # integrate (the pre-push `bun verify` still runs)
```

The remove hook refuses a worktree that has commits not on `origin/main`. It also refuses a worktree with uncommitted or untracked files. In a detached worktree, `HEAD` is the only ref that holds unpushed commits. Removing the worktree early loses them.

A rewrite before the push, such as a squash, leaves the original commits off `origin/main`. The hook then keeps the worktree. Remove it by hand with `git worktree remove`.

Claude Code keeps the worktrees that subagents create. Remove those by hand too.

## Mutation testing

`bun mutate` checks that the properties and the fitness functions catch what they claim to catch. `bun verify` runs it, so the pre-push hook runs it too. It takes about 30 seconds.

- **Mutants**: `mutants.ts` changes `decider.ts` one small edit at a time, such as `>` to `>=` or a deleted statement. Each mutant that passes the type check must make a property fail.
- **Probes**: `mutants.ts` also adds forbidden code to `decider.ts` and `api.ts`, such as `es.push(e)` or `Math.max(...)`. Each probe must trip the lint rule it names.

A mutant that no test can kill is an equivalent mutant. Add it to `equivalents` in `mutants.ts` with the reason. The run fails on an entry that matches no surviving mutant.

`bun mutate --matrix` runs every test on every mutant. It prints how many mutants each property kills and how many only that property kills. It takes about 3 minutes.

Each job runs in a scratch copy of the repo in the temp directory. A mutant never touches the checkout or its `.hegel` database.

## Rules

For information only. A lint rule, a property or `bun mutate` enforces every rule.

### Domain

| Rule                                                                                                                | Enforced by                                                                                               |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| A balance is never negative. The decider rejects a withdrawal larger than the balance with `insufficient_funds`     | `withdrawBeyondBalanceRejectedInsufficient`, `commandSequenceMatchesModel`, `evolveAssertsOnCorruptEvent` |
| An amount is a positive safe integer. `toCommand` rejects any other amount with `invalid_amount`                    | `invalidAmountRejected`                                                                                   |
| An accepted command emits exactly one event carrying the command's amount                                           | `depositWithinLimitEmitsDeposited`, `withdrawWithinBalanceEmitsWithdrawn`                                 |
| A deposit adds exactly the amount. A withdrawal subtracts exactly the amount                                        | `evolveDepositedAddsAmount`, `evolveWithdrawnSubtractsAmount`, `depositThenWithdrawRoundtrips`            |
| A new account starts at zero. Nothing can alter `initialState`                                                      | `initialStateUnchangedByUse`                                                                              |
| A balance has a maximum of `Number.MAX_SAFE_INTEGER`. The decider rejects a deposit past it with `balance_overflow` | `depositBeyondLimitRejectedOverflow`                                                                      |

### Architecture

| Rule                                                                                                                                                                                        | Enforced by                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Money is branded. `Balance` (a non-negative safe integer) and `Amount` (a positive one) are distinct types. Only the decider mints them, through its checked `toBalance()` and `toAmount()` | lint `typeCheck` (`tests/brands.ts`), `bank/mint-cents-in-decider`, `typescript/no-unsafe-type-assertion`; `toBalanceMintsValidBalance`, `toBalanceAssertsOnNonBalance`, `toAmountMintsValidAmount`, `toAmountAssertsOnNonAmount` |
| The decider is pure: no imports, I/O, clock or randomness                                                                                                                                   | lint `bank/self-contained`, `no-restricted-globals`, `no-restricted-properties`; `decideIsDeterministic`                                                                                                                          |
| The decider never mutates                                                                                                                                                                   | lint `bank/immutable`; `decideDoesNotMutateInputs`                                                                                                                                                                                |
| The decider returns an expected failure as a rejection. Only `assert` throws                                                                                                                | lint `bank/throw-only-in-assert`                                                                                                                                                                                                  |
| A corrupt state, event or command is a bug. It throws an assertion                                                                                                                          | `decideAssertsOnCorruptState`, `decideAssertsOnCorruptCommand`, `decideAssertsOnUnknownCommand`, `toCommandAssertsOnUnknownType`, `evolveAssertsOnCorruptState`, `evolveAssertsOnCorruptEvent`, `toEventAssertsOnCorruptData`     |
| No code catches an assertion. A corrupt event log makes every request return 500                                                                                                            | lint `bank/no-try`; `apiCorruptLogFailsLoudly`                                                                                                                                                                                    |
| Untrusted input becomes a `Command` only through `toCommand`. It rejects a bad amount with `invalid_amount`. `decide` accepts only parsed commands                                          | lint `typeCheck` (`tests/brands.ts`), `bank/mint-cents-in-decider`; `toCommandParsesValidCommands`, `invalidAmountRejected`, `decideAssertsOnCorruptCommand`                                                                      |
| Untrusted data becomes an `Event` only through `toEvent`, never through a cast or an untyped `any`. `toEvent` keeps only `type` and `amount`                                                | lint `bank/mint-cents-in-decider`, `typescript/no-unsafe-assignment`, `typescript/no-unsafe-return`; `toEventRoundtripsValidEvents`                                                                                               |
| No code uses `any` or an unchecked cast. The one sanctioned cast is `forge()` in test code, which fabricates corrupt inputs                                                                 | type-aware lint `typescript/no-explicit-any`, `no-unsafe-*`, `strict-boolean-expressions`, `switch-exhaustiveness-check`, `restrict-*`, `no-floating-promises`, `no-misused-promises`; unused disable directives are errors       |
| The API is a thin shell with no arithmetic, comparisons or event construction. State comes only from `fold`                                                                                 | lint `bank/no-domain-logic`, `no-restricted-imports`                                                                                                                                                                              |
| The event log is append-only. A rejected command writes nothing                                                                                                                             | lint `bank/append-only-log`; `apiEventLogAppendOnly`, `apiHostileBodyLeavesBalance`                                                                                                                                               |
| The API rebuilds state from the event log alone                                                                                                                                             | `apiReplaysFromEventLog`                                                                                                                                                                                                          |
| Every mutant of the decider that passes the type check fails a property. `mutants.ts` lists each equivalent mutant with the reason                                                          | `bun mutate`                                                                                                                                                                                                                      |
| Every fitness probe trips the lint rule it names                                                                                                                                            | `bun mutate`                                                                                                                                                                                                                      |

### API

| Rule                                                                                                                                         | Enforced by              |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `GET /balance` returns 200 `{ balance }`                                                                                                     | `apiMatchesModel`        |
| `POST /deposit` and `POST /withdraw` with `{ amount }` return 200 `{ balance }` or 422 `{ rejection }`. The response agrees with the decider | `apiMatchesModel`        |
| A body that is not JSON with a valid amount returns 422 `invalid_amount`                                                                     | `apiHostileBodyRejected` |
