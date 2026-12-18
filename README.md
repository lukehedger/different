# mescal

Mechanically enforced software correctness.

- Decider - pure state transitions
- Rejections - normal error outcomes
- Assertions - throw on things that should never happen (corrupt state or event, or an unknown command type)
- Properties - property catalog and tests

## Parallel sessions

`claude -w <name>` starts Claude Code in `.claude/worktrees/<name>`. The worktree has a detached HEAD at `origin/main` and no branch. Hooks in `.claude/hooks/` create and remove these worktrees. Work still goes straight to `main`:

```sh
git fetch && git rebase origin/main   # sync (no upstream, so plain `git pull` won't work)
git push origin HEAD:main             # integrate (the pre-push `bun verify` still runs)
```

The remove hook refuses a worktree that has commits not on `origin/main`. It also refuses a worktree with uncommitted or untracked files. In a detached worktree, `HEAD` is the only ref that holds unpushed commits. Removing the worktree early loses them.

A rewrite before the push, such as a squash, leaves the original commits off `origin/main`. The hook then keeps the worktree. Remove it by hand with `git worktree remove`.

Claude Code keeps the worktrees that subagents create. Remove those by hand too.

## Rules

For information only. All rules are mechanically enforced.

### Domain

| Rule                                                                                                           | Enforced by                                                                                               |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Balance is never negative: a withdrawal larger than the balance is rejected `insufficient_funds`               | `withdrawBeyondBalanceRejectedInsufficient`, `commandSequenceMatchesModel`, `evolveAssertsOnCorruptEvent` |
| An amount must be a positive safe integer, otherwise `invalid_amount`                                          | `invalidAmountRejected`                                                                                   |
| An accepted command emits exactly one event carrying the command's amount                                      | `depositWithinLimitEmitsDeposited`, `withdrawWithinBalanceEmitsWithdrawn`                                 |
| A deposit adds, and a withdrawal subtracts, exactly the amount                                                 | `evolveDepositedAddsAmount`, `evolveWithdrawnSubtractsAmount`, `depositThenWithdrawRoundtrips`            |
| A new account starts at zero, and `initialState` cannot be altered                                             | `initialStateUnchangedByUse`                                                                              |
| An account balance has a maximum (`Number.MAX_SAFE_INTEGER`); a deposit past it is rejected `balance_overflow` | `depositBeyondLimitRejectedOverflow`                                                                      |

### Architecture

| Rule                                                                                                                                                                               | Enforced by                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Money is branded: `Balance` (non-negative safe integer) and `Amount` (positive) are distinct types that only the decider mints, through its checked `toBalance()` and `toAmount()` | lint `typeCheck` (`tests/brands.ts`), `bank/mint-cents-in-decider`, `typescript/no-unsafe-type-assertion`; `toBalanceMintsValidBalance`, `toBalanceAssertsOnNonBalance`, `toAmountMintsValidAmount`, `toAmountAssertsOnNonAmount` |
| The decider is pure: no imports, I/O, clock or randomness                                                                                                                          | lint `bank/self-contained`, `no-restricted-globals`, `no-restricted-properties`; `decideIsDeterministic`                                                                                                                          |
| The decider never mutates                                                                                                                                                          | lint `bank/immutable`; `decideDoesNotMutateInputs`                                                                                                                                                                                |
| Expected failures are returned as rejections; only `assert` throws                                                                                                                 | lint `bank/throw-only-in-assert`                                                                                                                                                                                                  |
| Corrupt state, events or commands are bugs and throw an assertion                                                                                                                  | `decideAssertsOnCorruptState`, `decideAssertsOnCorruptCommand`, `decideAssertsOnUnknownCommand`, `toCommandAssertsOnUnknownType`, `evolveAssertsOnCorruptState`, `evolveAssertsOnCorruptEvent`, `toEventAssertsOnCorruptData`     |
| Assertions are never swallowed: a corrupt event log makes every request return 500                                                                                                 | lint `bank/no-try`; `apiCorruptLogFailsLoudly`                                                                                                                                                                                    |
| Untrusted input becomes a `Command` only through `toCommand`, which rejects a bad amount `invalid_amount`; `decide` accepts only parsed commands                                   | lint `typeCheck` (`tests/brands.ts`), `bank/mint-cents-in-decider`; `toCommandParsesValidCommands`, `invalidAmountRejected`, `decideAssertsOnCorruptCommand`                                                                      |
| Untrusted data becomes an `Event` only through `toEvent`, never through a cast or an untyped `any`                                                                                 | lint `bank/mint-cents-in-decider`, `typescript/no-unsafe-assignment`, `typescript/no-unsafe-return`; `toEventRoundtripsValidEvents`                                                                                               |
| No `any` and no unchecked casts anywhere; the only sanctioned cast is `forge()` in test code, used to fabricate corrupt inputs                                                     | type-aware lint `typescript/no-explicit-any`, `no-unsafe-*`, `strict-boolean-expressions`, `switch-exhaustiveness-check`, `restrict-*`, `no-floating-promises`, `no-misused-promises`; unused disable directives are errors       |
| The API is a thin shell: no arithmetic, comparisons or event construction, and state comes only from `fold`                                                                        | lint `bank/no-domain-logic`, `no-restricted-imports`                                                                                                                                                                              |
| The event log is append-only, and rejected commands write nothing                                                                                                                  | lint `bank/append-only-log`; `apiEventLogAppendOnly`, `apiHostileBodyLeavesBalance`                                                                                                                                               |
| State is rebuilt from the event log alone                                                                                                                                          | `apiReplaysFromEventLog`                                                                                                                                                                                                          |

### API

| Rule                                                                                                                              | Enforced by              |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `GET /balance` returns 200 `{ balance }`                                                                                          | `apiMatchesModel`        |
| `POST /deposit` and `POST /withdraw` with `{ amount }` return 200 `{ balance }` or 422 `{ rejection }`, agreeing with the decider | `apiMatchesModel`        |
| A body that isn't JSON carrying a valid amount returns 422 `invalid_amount`                                                       | `apiHostileBodyRejected` |
