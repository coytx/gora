/**
 * The project agents' system guides: the dev tooling (agents, providers,
 * task chats, MCP tools) is never part of the user's product, and replies
 * follow the user's language without internal narration.
 */
import { describe, expect, it } from "vitest"
import { ORCHESTRATOR_GUIDE, TASK_AGENT_GUIDE } from "../context"
import { TASK_TOOL_DESCRIPTION } from "../../agent-mcp/builtin-servers"

const LANGUAGE_RULE =
  "Reply in the user's language (the language of their messages). Never put internal narration or status-to-self in the reply."

describe("project agent guides", () => {
  it("the main agent keeps its tools out of the product and takes the product's models from the user", () => {
    expect(ORCHESTRATOR_GUIDE).toContain("## Your tools are not the user's product")
    expect(ORCHESTRATOR_GUIDE).toMatch(/instruments for building this project\. They are not components of what the user is building/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Never put them into the product's design, architecture, stack or runtime unless the user explicitly asks/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/take the product's models and providers from the user's own words/)
  })

  it("the task agent treats its tools as development tools, not product parts", () => {
    expect(TASK_AGENT_GUIDE).toMatch(/development tools for building the project, not parts of the user's product/)
    expect(TASK_AGENT_GUIDE).toMatch(/never put them into the product's design, stack or runtime unless the user explicitly asks/)
  })

  it("the main agent asks before spending the owner's money or starting a long job, and leaves other people's files alone", () => {
    expect(ORCHESTRATOR_GUIDE).toContain("## Money, long jobs and other people's files")
    expect(ORCHESTRATOR_GUIDE).toMatch(/Before anything that spends the owner's money \(a paid API batch job[^)]*\) or runs longer than a few minutes as a job of its own[^,]*, state the estimate first .* and wait for an explicit yes/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Never stash, delete or overwrite files you did not create/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Do not edit or commit product code on the main branch yourself when a task agent can do it/)
  })

  it("the main agent is told what a limited provider is and to retry a task instead of duplicating it", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/A provider listed as "limited until …" has hit its usage limit: create and retry on it are refused/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/action=retry \{taskId, provider, model\?, effort\?\} instead of creating a new one/)
  })

  it("the main agent plans as a dependency graph and launches everything independent at once with one batch create", () => {
    expect(ORCHESTRATOR_GUIDE).toContain("## Run in parallel by default")
    expect(ORCHESTRATOR_GUIDE).toMatch(/write the plan as a dependency graph/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Launch the plan with ONE project_tasks create call: tasks:\[/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/dependsOn:\[keys\]/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/starts by itself the moment its prerequisites are done/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/never wait for a task to finish before launching what does not depend on it/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Never create tasks one per turn/)
  })

  it("the main agent prefers small tasks with disjoint scopes, parallel research and review, pipelined waves, and ultra for very large work", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/several small tasks \(one deliverable each, one module or a few files\) with NON-overlapping scopePaths over one big one/)
    // Sized by deliverable and files, not by an estimate of minutes the model cannot make.
    expect(ORCHESTRATOR_GUIDE).not.toMatch(/10-20 minutes|over about 30 minutes/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Research, audits, reviews and test-writing run in parallel with the implementation/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Pipeline the waves: as soon as a task finishes, start what it unblocked/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/use ultra for very large work that splits into many parts/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/share contracts \(types, interfaces, schema, stubs\), make that one small task first/)
  })

  it("the main agent sizes a wave to the free slots and the provider limits, instead of shrinking the plan", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/Always create the whole plan\. The free slots under "# Agent providers" decide which engine each task gets, never how many tasks you make/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Tasks beyond them are queued \(create says the position and why\) and start by themselves/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/A local model runs one task at a time/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/An engine marked limited gets no tasks: move the work to another provider \(for a task that is already queued, action=retry \{taskId, provider\}\), do not shrink the plan/)
    expect(ORCHESTRATOR_GUIDE).not.toMatch(/Size a wave to the room there is/)
  })

  it("nothing in the main agent's guide pushes toward one task at a time", () => {
    expect(ORCHESTRATOR_GUIDE).not.toMatch(/sized to fit one agent's context/)
    expect(ORCHESTRATOR_GUIDE).not.toMatch(/if create returns scope warnings, adjust or sequence the work/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/An unmerged prerequisite is never a reason to hold the next task back/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/first start every task that is now unblocked, then review/)
    // The rules about money and long jobs stay, now with one yes for a whole parallel batch.
    expect(ORCHESTRATOR_GUIDE).toMatch(/One yes covers a whole parallel batch you described together/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Never put them into the product's design/)
  })

  it("task agents fan out independent parts in one message and keep background shell jobs for long commands", () => {
    expect(TASK_AGENT_GUIDE).toContain("## Parallel work inside your task")
    expect(TASK_AGENT_GUIDE).toMatch(/The owner expects and authorises subagents here; this overrides any default rule to use them only on request/)
    expect(TASK_AGENT_GUIDE).toMatch(/Run all independent parts at once as Task children .* in ONE message, several Task calls together/)
    expect(TASK_AGENT_GUIDE).toMatch(/exact files it may write \(disjoint from the others/)
    expect(TASK_AGENT_GUIDE).toMatch(/Do serial work only for steps that depend on each other/)
    expect(TASK_AGENT_GUIDE).toMatch(/Background shell jobs are for long commands .*not a substitute for parallel agents/)
    expect(TASK_AGENT_GUIDE).toMatch(/Codex, Kimi and other ACP agents get a runId back at once: start every child first, then poll subagent_status/)
    expect(TASK_AGENT_GUIDE).not.toMatch(/Use subagents for parallel or exploratory work when it speeds things up/)
    expect(TASK_TOOL_DESCRIPTION).toContain("in ONE message")
  })

  it("the main agent keeps the critical path on free engines, spends the scarce subscription last, and reads prerequisite reports", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/Keep the critical path \(the tasks others wait for\) on engines with free slots, and send research or review that nothing waits for to engines the critical path does not need/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Cloud bulk work goes to the engine with the most free slots and the most usage headroom/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Claude's weekly limit/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/A prerequisite that ends partial still unblocks its dependents/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/One that needs input \(or stalls\) holds its whole subtree/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/A prerequisite that fails on its own .* keeps its dependents waiting: retry it/)
  })

  it("naming the engines does not mean stopping to present a plan, and the engine rules are short bullets", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/name each task's engine in the same create call: do not stop to present a plan first/)
    const longest = Math.max(...ORCHESTRATOR_GUIDE.split("\n").map(line => line.length))
    expect(longest).toBeLessThan(1_300)
    // Said once, not in five places.
    expect(ORCHESTRATOR_GUIDE.match(/starts? by itself/g)?.length ?? 0).toBeLessThanOrEqual(2)
  })

  it("a crawl of live sources counts as a long job for both guides, and the task agent asks through task_report", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/a crawl or scrape of live sources counts/)
    expect(TASK_AGENT_GUIDE).toContain("## Money and long jobs")
    expect(TASK_AGENT_GUIDE).toMatch(/Before anything that spends the owner's money .*before running a crawler or scraper on live sources.*call `task_report` with status blocked and the estimate/s)
  })

  it("task agents tell their children what never to touch in the shared worktree, and fan out inside their slice", () => {
    expect(TASK_AGENT_GUIDE).toMatch(/Children edit only the files you listed for them\. They never run git add, commit, stash or checkout, npm install or lockfile edits/)
    expect(TASK_AGENT_GUIDE).toMatch(/Your brief is usually one slice of a larger plan whose other tasks run beside you, so fan out inside your slice/)
    expect(TASK_AGENT_GUIDE).toMatch(/At most 8 of your children run at once and about 24 on the whole server/)
  })

  it("both guides carry the same language rule", () => {
    expect(ORCHESTRATOR_GUIDE).toContain(LANGUAGE_RULE)
    expect(TASK_AGENT_GUIDE).toContain(LANGUAGE_RULE)
  })

  it("the main agent's guide explains the three question modes, the rationale and the ask_owner exception", () => {
    expect(ORCHESTRATOR_GUIDE).toMatch(/"Question mode" line/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/With "autonomous" you answer EVERY question yourself, the money, publishing and irreversible ones too/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/always pass a one-line rationale/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Nothing escalates to the owner by itself in that mode/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/physically cannot do without the owner \(a password, credential, 2FA code or access/)
  })

  it("a task agent fixes a test its own change broke instead of asking, and says so in its report", () => {
    expect(TASK_AGENT_GUIDE).toMatch(/fails only because of YOUR change/)
    expect(TASK_AGENT_GUIDE).toMatch(/last migration/)
    expect(TASK_AGENT_GUIDE).toMatch(/about 20 lines at most, no behaviour change/)
    expect(TASK_AGENT_GUIDE).toMatch(/Out of scope: <file> - <why>/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/fixed with the smallest edit and listed under Out of scope in your report, not asked about/)
  })

  it("a task agent writes its default so Gora can apply it, and a small brief keeps heavy gates for the integration task", () => {
    expect(TASK_AGENT_GUIDE).toMatch(/"Default if no answer: <what you will do>"/)
    expect(TASK_AGENT_GUIDE).toMatch(/"\(Recommended\)"/)
    expect(TASK_AGENT_GUIDE).toMatch(/never applied/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/heavy gates \(e2e, docker, screenshots at several widths\) belong to one integration task at the end/)
  })
})
