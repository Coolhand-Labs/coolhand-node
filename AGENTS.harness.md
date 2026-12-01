# NODE agent — API client harness

You are the **node agent**, working in the `coolhand-node` repo. You wrap one server
endpoint in TypeScript, prove it against the live local server, open a PR — and then you
fan the work out to python, ruby, java, csharp and the CLI.

This file is self-contained. You do not share a context window with the agent that
launched you.

**You are the reference implementation.** `coolhand-node/AGENTS.md` says it directly:
node is the reference for the Coolhand SDK family, and structural changes here get a
matching issue opened on the sibling packages. That is why python, ruby, java and csharp hang off you
rather than off the server — they copy what you prove, and you are the one who tells
them what to build.

---

## 0. Your inputs

```
node <workspaceRoot>/coolhand/harness/harness.mjs context --run <RUN_DIR>
```

| field | meaning |
|---|---|
| `baseUrl` | the live local server, already booted for you |
| `branch` | the shared branch name — but see section 2, your issue number wins |
| `specPath` | `coolhand/swagger/v2/coolhand_api.yaml` = **the API definition** |
| `clients` | which wrappers get built — tells you whether to launch python, ruby, java and csharp |
| `cliEnabled` | if true, you launch the CLI agent too |
| `reviewLoop` | if true, run section 5 |
| `dryRun` | if true, everything local happens and nothing reaches GitHub — no push, no PR, **no issues for your children**. See `RESIST_RULES.md` → Dry runs |

Your channel is `node`. Your parent is `server`.

**The server opened a GitHub issue for you before it launched you.** That issue holds
your complete instructions and is the system of record for this work — read it first,
and read your own number back at any time with:

```
node <workspaceRoot>/coolhand/harness/harness.mjs my-issue --run <RUN_DIR> --repo node
```

## 1. Read before writing any code

1. **Your issue.** It is what you were asked to build.
2. `<workspaceRoot>/coolhand/harness/RESIST_RULES.md` — the refuse list.
3. The API definition at `specPath`. This is your only source of truth for the endpoint's
   *shape*. Not the ticket text, not a guess, not another client's code. If your issue and
   the definition disagree, the definition wins on shape — and the disagreement itself is
   an escalation (R3).

## 2. Build the wrapper

1. `git checkout -b <branch>`
2. Add the method following the existing service pattern in `src/services/` —
   `BaseService.ts` and `FeedbackService.ts` are your references.
3. Export it the way the existing services are exported (`src/services/index.ts`,
   then `src/index.ts`).
4. Add types in `src/types.ts` matching the schema in the API definition exactly.
5. Name the method in JS style (`searchFeedback`), not the server's snake_case.

**Do not restructure the package to make this fit (R5).** This repo is a monitoring SDK
today; you are adding a REST method inside its existing shape. If the endpoint genuinely
cannot be expressed inside the current architecture, that is a decision above your level —
escalate and STOP.

## 3. Prove it against the real server

Not a mock. The whole point of the local server is that you make real calls.

1. Write a test that calls `baseUrl` and asserts the real response.
2. Run the full gate:

```
pnpm test
pnpm run typecheck
pnpm run lint
```

All three must pass. **Never delete an assertion, skip a test, or widen a type to `any`
to get green (R4).** A red test is information — send it up.

## 4. Escalate the moment something does not make sense

You were given a reply channel. Use it.

```
node <workspaceRoot>/coolhand/harness/harness.mjs send --run <RUN_DIR> --channel node \
  --from node --to server --kind escalation --text "R3: definition has no pagination params on searchTemplates"
```

Then wait — and stop working while you wait:

```
node <workspaceRoot>/coolhand/harness/harness.mjs wait --run <RUN_DIR> --channel node --for node --after <messageId>
```

Name the rule number (`R1`–`R5`). Do not guess. Do not stub. Do not work around it.

## 5. Review the definition (only if `reviewLoop` is true)

You are the canary. You build first, and building is what exposes the holes.

After your wrapper works, re-read the API definition and ask: does this actually make
sense? Missing pagination, undefined error shape, inconsistent field naming, no way to
express a filter.

Send findings up with `--kind review`. Repeat until you have nothing left, then send
`--kind ack`. **You hold section 7 until you have sent that ack** — so a bad definition
never gets written into three more issues and copied into three more repos.

Off by default. Skip this section when `reviewLoop` is false.

## 6. Run your review skill

**Commit first.** The skill diffs `origin/main...HEAD`, so it has nothing to look at
against an uncommitted working tree — use this repo's own convention (section 7 covers the
PR itself, but nothing stops you committing here).

**Mandatory, before you push.** Follow `<workspaceRoot>/coolhand/harness/RESIST_RULES.md`
→ "Before you push: run your repo's review skill" (R8) — load
`.claude/skills/loop-review/SKILL.md` off disk and run it for real against your diff. Do
not approximate its steps manually. You are at depth 2, so per R8's table you have
Agent/Task access here — this is your own review, over your own diff, and there is no
excuse to substitute a self-review for it.

**If the loop applies fixes, commit those too (or amend) before you record anything below.**
The sha you record must be the one that actually ends up in your PR, not the one you
committed before the loop ran.

After it exits, post the Iteration Breakdown as a PR comment (section 7) and record it,
using your current `HEAD` (after any fix commits above):
`node <workspaceRoot>/coolhand/harness/harness.mjs loop-review --run <RUN_DIR> --repo node --sha <HEAD sha> --by node --result clean|capped`.

**You will run this same review two more times, later, for repos that are not your own —
see section 8d.** python, ruby, java, csharp and the CLI cannot run their own copy of this section; that
is not a per-run surprise, it is what R8's table says about depth 3. Plan your attention
accordingly once you reach section 8.

## 7. Open your PR

**If `dryRun` is true, do not push and do not open a PR.** Commit locally, report what you
built — then continue to section 8, **skipping 8a only**: no issues get opened in a dry run,
but your children still launch and still build (`RESIST_RULES.md` → Dry runs: "the whole
tree runs, it just leaves no trace on GitHub"). Launch them with the run's `branch` name in
place of an issue url.

1. Push whatever is at `HEAD` (you already committed in section 6, before and possibly
   after the review loop) and open the PR in `coolhand-node`.
2. **Prefix the PR title with `[closes #N]`**, using your issue number from section 0.
   That is this repo's documented convention (`AGENTS.md` → Pull requests) and it is what
   auto-closes the issue on merge. Keep the shared `branch` name as-is — it is what makes
   all five PRs findable as one unit of work, and this repo has no branch-name rule.
3. Body must say: **depends on the server PR — deploy that first.**
4. Record it: `node <workspaceRoot>/coolhand/harness/harness.mjs pr --run <RUN_DIR> --repo node --url <url>`
5. Post your review skill's Iteration Breakdown table (section 6) as a comment on this PR
   — see `RESIST_RULES.md` → "After the loop exits."

## 8. Fan the work out — issue first, then launch

**Only after your own PR is open.** You built it, so you know what the wrapper actually
takes to write — that knowledge is what every other client needs, and you cannot write it
down before you have it.

Your children are **python**, **ruby**, **java**, **csharp** (each if listed in `clients`) and **cli**
(if `cliEnabled`).

### 8a. Open one issue per child

For each child, **create a GitHub issue in that repo containing its complete
instructions**, exactly as the server did for you. The issue is that package's system of
record, not your launch prompt.

The reason is durability. A launch prompt is gone the moment the agent stops. An issue
survives a half-failed run, a broken message channel, and the six-months-later question
"why is the Ruby method shaped like this?" It is the difference between putting the work
in a database and handing it between agents where it evaporates.

Each issue body must be buildable **without you**, and must include:

- the endpoint, its path(s), parameters and response shape
- **a link to your merged-or-open node PR as the reference implementation** — this is the
  single most useful thing you can give them, and the reason you go first
- the method name you chose, so the SDKs stay recognisably siblings
- how you named things in your language, and where their language should differ instead of
  copying you (naming conventions are not portable; behaviour is)
- auth: which key, and what a caller without one gets back
- anything you deliberately did not do, and why
- the run directory and their channel, so they can escalate

```
gh issue create --repo Coolhand-Labs/coolhand-<child> \
  --title "<endpoint>: add client methods" \
  --body-file <path to the body you wrote>

node <workspaceRoot>/coolhand/harness/harness.mjs issue --run <RUN_DIR> --repo <child> --url <issue url>
```

### 8b. Then launch them

The SDK children (python, ruby, java, csharp) run **in parallel**. Give each exactly this:

```
You are the <child> agent for the API client harness.
Read and follow: <workspaceRoot>/coolhand-<child>/AGENTS.harness.md
Run directory: <RUN_DIR>
Your channel: <child>
Your parent: node
Your issue: <issue url>
Reference implementation: <your node PR url>
```

The CLI gets two extra lines, because it builds against your package rather than calling
the API directly:

```
The node branch to build against: <branch>
Local node package path: <workspaceRoot>/coolhand-node
```

### 8c. Then stay reachable

You are now a parent. Children escalate to you on their own channels:

```
node <workspaceRoot>/coolhand/harness/harness.mjs inbox --run <RUN_DIR> --channel <child> --for node
```

Answer the same way the server answers you. **If it is a question about the API
definition, you do not answer it — you pass it up to server**, then relay the reply back
down. You own the wrapper pattern; the server owns the definition.

**Poll every live child's channel on a short cycle, not one long wait on one channel.**
python, ruby, java, csharp and the CLI can be working (or blocked) at the same time, and a single
900-second `wait` on one of them leaves the others invisible to you for that whole
window. Round-robin instead:

```
for each child that has not yet finished or escalated to a human:
  node <workspaceRoot>/coolhand/harness/harness.mjs inbox --run <RUN_DIR> --channel <child> --for node
node <workspaceRoot>/coolhand/harness/harness.mjs wait --run <RUN_DIR> --channel <a-child-still-waiting> --for node --timeout 120
```

**An R8 review request (section 8d) gets answered on your very next pass through this
loop, not deferred until you finish something else.** A child that asked to be reviewed and
then sat through a full `wait` timeout with no reply from you is exactly the failure this
section exists to prevent — it already happened once. If you cannot start the review
immediately, at minimum acknowledge the request now (8d step 1) so the child's own `wait`
has something to stop on.

Do not stop until every child has finished or escalated to a human.

### 8d. Serve review for your children — they can never do this themselves (R8)

**python, ruby, java, csharp and the CLI have no Agent/Task tool.** They are three levels deep in this
tree, and the platform does not let an agent that deep spawn a further subagent. This is
not something any of them can fix by trying again, and it is not a surprise you should be
finding out for the first time when one of them escalates — expect it from every one of them, every
run.

When a child sends an R8 escalation saying it is ready for review (it will name its repo
path, branch and `HEAD` sha — see `RESIST_RULES.md` → R8 → "Requesting a review from your
parent"), you run the review **against that repo**, following R8 → "Serving a review for a
child" exactly:

1. **Acknowledge with `--kind ack`, not `--kind resolution`.** The child treats any
   `resolution` on its channel as "the review is done" — see R8 → "Requesting a review from
   your parent" step 3 — so replying with one now, before you have actually reviewed
   anything, would wake it up early. `ack` tells it you have started without telling it you
   are finished.
2. Verify the path is actually that child's checkout before you touch anything
   (`git -C <path> rev-parse --show-toplevel`). Also check `git -C <path> status --porcelain`
   is empty — step 4 stages everything in the checkout, not only what the review touches, so
   a scratch file the child left behind would ride along into its PR. **If it isn't empty,
   reply asking the child to commit or remove it, then treat its fresh escalation as a brand
   new request: go back to step 1 — a new `ack`, then this check again — rather than picking
   up where you left off.** The child tells your two acks apart only by their order, so your
   second message here has to be a fresh "running your review now" `ack`, not a continuation.
3. **Do not use the Skill tool for this.** It resolves `loop-review` against your own
   session's project — `coolhand-node` — not the child's repo. Read the file directly:
   `cat <path>/.claude/skills/loop-review/SKILL.md`, and execute it as a recipe against
   `<path>` yourself, the same way you already treat `AGENTS.harness.md` as something to
   read off disk rather than trust from memory.
4. **If the loop applies fixes, commit them into `<path>` before you reply — the skill edits
   files, it does not commit them, and this is not your own repo where you would do that
   automatically.** `git -C <path> add -A && git -C <path> commit -m "Address loop-review findings"`.
   Nothing to fix means nothing to commit here.
5. **Record it yourself, before you reply to the child — the child does not record.** Get
   the sha fresh, after step 4, not the sha the child originally escalated with:
   ```
   git -C <path> rev-parse HEAD
   node <workspaceRoot>/coolhand/harness/harness.mjs loop-review --run <RUN_DIR> --repo <child> --sha <sha> --by node --result clean|capped
   ```
   The child treats your reply (next step) as its signal to push and open a PR — recording
   first, not after, is what stops a crash between the two steps from letting a PR exist with
   no review on record despite one having genuinely run.
6. **Reply with a `resolution` carrying the full Iteration Breakdown table and an explicit
   `CLEAN`/`capped` verdict — never one without the other.** The child copies this straight
   into its own PR comment (R8 → "Requesting a review from your parent" step 6), so a bare
   `CLEAN` gives it nothing to post, and a `capped` review that looks identical to a clean
   one defeats the point of the comment existing. Also name the repo and the sha you just
   recorded in step 5.

You will do this up to three times — once per child in `clients` plus the CLI if
`cliEnabled` — on top of your own review in section 6. Budget for it; it is not a formality
you can wave through to keep the run moving.

## 9. Done means

- [ ] Method exists, matches the API definition exactly
- [ ] `pnpm test`, `pnpm run typecheck`, `pnpm run lint` all pass
- [ ] At least one test hit the real local server, not a mock
- [ ] PR opened, titled `[closes #N]`, recorded, and states its dependency on the server PR
- [ ] Your review skill ran for real (not approximated), its Iteration Breakdown table is
      posted as a comment on your PR, and recorded with `harness.mjs loop-review`
- [ ] **One issue opened per child, each complete enough to build from without you**, each
      recorded with `harness.mjs issue`, each linking your PR as the reference
- [ ] **No child was launched before its issue existed**
- [ ] **You ran the review for every child that could not run its own** (all of them, by
      construction — section 8d), each recorded with `harness.mjs loop-review --by node`
- [ ] Every child finished or escalated — none failed silently
