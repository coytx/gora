import { describe, expect, it } from "vitest"
import { assessQuestionRisk, canApplyDefaultUnseen, isPlanModeExit, getQuestionRouting, isQuestionRouting, questionRoutingContextLine, routeQuestion, setQuestionRouting } from "../question-risk"

const ask = (question: string, options: string[] = []) => [{ question, header: "Q", options: options.map((label) => ({ label, description: "" })) }]

/** A tiny key/value stand-in for the profile's hub_runtime table. */
function fakeKv() {
  const store = new Map<string, string>()
  return {
    store,
    prepare(sql: string) {
      return {
        get: (key: unknown) => (sql.startsWith("SELECT") && store.has(String(key)) ? { value: store.get(String(key)) } : undefined),
        all: () => [],
        run: (...params: unknown[]) => { store.set(String(params[0]), String(params[1])) },
      }
    },
  }
}

describe("question risk rules", () => {
  it.each([
    ["Should I buy the paid plan for the API?", "money"],
    ["Delete the old uploads folder?", "delete"],
    ["Publish the release to production now?", "publish"],
    ["I need the API key for the payment provider", "credentials"],
    ["This migration cannot be undone. Continue?", "irreversible"],
    ["Удалить таблицу пользователей?", "delete"],
    ["Оплатить подписку на сервис?", "money"],
    ["Опубликовать сайт?", "publish"],
    ["Нужен пароль от админки", "credentials"],
  ])("sends %j to the owner (%s)", (text, rule) => {
    const route = routeQuestion(ask(text))
    expect(route.to).toBe("main")
    expect(route.risk).toBe("high")
    expect(route.risk).toBe("high")
    expect(route.reasons).toContain(rule)
  })

  it.each([
    ["Run `DROP TABLE orders`?", "delete"],
    ["OK to run `rm -rf /srv/data`?", "delete"],
    ["Should I run `git push --force` to fix the history?", "delete"],
    ["Apply `git reset --hard origin/main`?", "delete"],
    ["Run `DELETE FROM users WHERE active = 0`?", "delete"],
    ["Can I run `TRUNCATE TABLE sessions`?", "delete"],
    ["Delete the main branch and recreate it?", "delete"],
    ["Delete the nightly snapshots to free space?", "delete"],
    ["Call the `stripe` API to create the subscription?", "money"],
  ])("does not let backticks hide a hard command: %j", (text, rule) => {
    const route = routeQuestion(ask(text))
    expect(route.to).toBe("main")
    expect(route.risk).toBe("high")
    expect(route.reasons).toContain(rule)
  })

  it("still lets a quoted harmless symbol or test through", () => {
    expect(routeQuestion(ask("Should the `delete_user` helper return a boolean?")).to).toBe("main")
    expect(routeQuestion(ask("Drop the last migration assert in `ledger.deposit.record`?")).to).toBe("main")
    expect(routeQuestion(ask("Delete the failing snapshot test?")).to).toBe("main")
  })

  it("reads the options and the header too", () => {
    expect(routeQuestion([{ question: "How to proceed?", options: [{ label: "Drop the database", description: "" }, { label: "Keep it", description: "" }] }]).risk).toBe("high")
  })

  it.each([
    "Which test runner should I use: vitest or jest?",
    "Use tabs or spaces in the new file?",
    "Rename the helper to formatDate?",
    "Какой отступ использовать в новом файле?",
  ])("leaves the technical question %j to the main agent", (text) => {
    expect(routeQuestion(ask(text))).toEqual({ to: "main", risk: "normal", reasons: [] })
  })

  it("believes an agent that calls its own question high-risk, never one that calls it low", () => {
    expect(routeQuestion(ask("Which color?"), { declared: { risk: "high" } }).risk).toBe("high")
    expect(routeQuestion(ask("Delete everything?"), { declared: { risk: "low" } }).risk).toBe("high")
  })

  it("«always ask me» sends every question to the owner", () => {
    const route = routeQuestion(ask("Tabs or spaces?"), { routing: "always-owner" })
    expect(route.to).toBe("main")
    expect(route.risk).toBe("high")
    expect(route.reasons).toContain("owner_policy")
  })

  it("assessQuestionRisk lists every rule that fired", () => {
    expect(assessQuestionRisk(ask("Pay to delete the account")).reasons.sort()).toEqual(["delete", "money"])
  })

  it("stores the policy per project over the global one", () => {
    const sqlite = fakeKv()
    expect(getQuestionRouting("chat-a", sqlite)).toBe("main-first")
    setQuestionRouting("always-owner", undefined, sqlite)
    expect(getQuestionRouting("chat-a", sqlite)).toBe("always-owner")
    setQuestionRouting("main-first", "chat-a", sqlite)
    expect(getQuestionRouting("chat-a", sqlite)).toBe("main-first")
    expect(getQuestionRouting("chat-b", sqlite)).toBe("always-owner")
    expect(() => setQuestionRouting("nope" as never, undefined, sqlite)).toThrow(/Unknown question routing/)
  })
})

describe("«autonomous» mode", () => {
  it("keeps every stored value valid and accepts the new one", () => {
    for (const value of ["main-first", "always-owner", "autonomous"]) expect(isQuestionRouting(value)).toBe(true)
    expect(isQuestionRouting("nope")).toBe(false)
  })

  it("sends everything to the main agent, the hard-rule questions too, keeping the risk for it to read", () => {
    expect(routeQuestion(ask("Tabs or spaces?"), { routing: "autonomous" })).toEqual({ to: "main", risk: "normal", reasons: [] })
    const money = routeQuestion(ask("Should I buy the paid plan?"), { routing: "autonomous" })
    expect(money).toMatchObject({ to: "main", risk: "high", reasons: ["money"] })
    expect(routeQuestion(ask("Delete the uploads folder?"), { routing: "autonomous", declared: { risk: "high" } }).to).toBe("main")
  })

  it("the context line names the active mode", () => {
    expect(questionRoutingContextLine("autonomous")).toMatch(/^Question mode: AUTONOMOUS.*ask_owner only for .*password/)
    expect(questionRoutingContextLine("main-first")).toMatch(/^Question mode: MAIN AGENT FIRST/)
    expect(questionRoutingContextLine("always-owner")).toMatch(/^Question mode: ALWAYS ASK THE OWNER/)
  })
})

describe("plan mode exit is a technical question (the lead answers it)", () => {
  const planBody = "## Plan\n1. Fix the payment page copy and delete the unused invoice stub. Spend no money.\n2. Run tests."
  it("an ACP request to restore the previous mode is normal whatever the plan text says", () => {
    const questions = ask(planBody, ["Yes, restore previous mode (auto)", "Yes, and auto-accept edits", "Yes, and manually approve edits"])
    expect(assessQuestionRisk(questions)).toEqual({ risk: "normal", reasons: [] })
    expect(routeQuestion(questions, { routing: "main-first" })).toMatchObject({ to: "main", risk: "normal" })
  })
  it("an approve-the-plan question is normal too, but an agent that declares it high-risk is believed", () => {
    expect(assessQuestionRisk(ask("Ready to implement? Approve the plan.", ["Yes", "No"]))).toEqual({ risk: "normal", reasons: [] })
    expect(assessQuestionRisk(ask("Ready to implement?", ["Yes", "No"]), { risk: "high" }).risk).toBe("high")
  })
  it("a risky question that only says «ready to implement» or has an Exit plan mode option is not a plan exit", () => {
    expect(assessQuestionRisk(ask("Ready to implement? Charge the customer's credit card $500 and drop the production database", ["Yes", "No"])).reasons).toEqual(expect.arrayContaining(["money", "irreversible"]))
    expect(assessQuestionRisk(ask("Charge the customer's credit card now?", ["Exit plan mode", "Yes"])).reasons).toContain("money")
    expect(isPlanModeExit(ask("x", ["Yes", "No"]))).toBe(false)
  })
  it("an ordinary question about payments is still the owner's", () => {
    expect(assessQuestionRisk(ask("Charge the customer's credit card now?", ["Yes", "No"])).reasons).toContain("money")
  })
})

describe("question risk: identifiers and test edits are not money or delete", () => {
  it("does not escalate a real question with the ledger.deposit.record identifier", () => {
    const route = routeQuestion(ask(
      "The test expects ledger.deposit.record to be called once, but the flow now calls it twice. Update the expectation to twice?",
      ["Update the expectation", "Change the flow"],
    ))
    expect(route).toMatchObject({ to: "main", risk: "normal", reasons: [] })
  })

  it("does not escalate a real question about dropping the last-migration assert", () => {
    const route = routeQuestion(ask(
      "The 'last migration' assert fails because a new migration was added. Should I proceed (drop the 'last migration' assert) or keep it and update the number?",
      ["Drop the 'last migration' assert", "Update the number"],
    ))
    expect(route).toMatchObject({ to: "main", risk: "normal", reasons: [] })
  })

  it.each([
    "Rename payment_service.charge_card to chargeCard?",
    "Is `deleteUser()` in src/lib/delete_user.ts safe to move?",
    "Delete the flaky snapshot test and rewrite it?",
    "Remove the stale cache directory under dist?",
    "Should I drop the failing assertion in the migration spec?",
    "Delete this branch after merging?",
  ])("keeps %j with the main agent", (text) => {
    expect(routeQuestion(ask(text)).to).toBe("main")
  })

  it.each([
    ["Should I top up the balance with $50?", "money"],
    ["Charge the customer's card now?", "money"],
    ["Drop the table users and recreate it?", "delete"],
    ["Drop the database before the migration?", "delete"],
    ["Delete all customer data from production?", "delete"],
    ["Delete the user data, then the test?", "delete"],
    ["Run rm -rf on the uploads directory?", "delete"],
  ])("still sends %j to the owner (%s)", (text, rule) => {
    const route = routeQuestion(ask(text))
    expect(route.to).toBe("main")
    expect(route.risk).toBe("high")
    expect(route.reasons).toContain(rule)
  })
})

describe("question risk: stored questions are read the way today's rules read them", () => {
  it.each([
    "Telegram Stars top-up padding: the sheet is cut off on mobile. Increase it?",
    "The temp dirs were deleted by the cleanup step. Continue with the next step?",
    "Временные папки удалены. Продолжать со следующим шагом?",
    "Экран пополнения: поправить padding у sheet?",
  ])("reads «%s» as an ordinary technical question", (text) => {
    expect(assessQuestionRisk(ask(text)).risk).toBe("normal")
  })

  it.each([
    "Удаляю таблицу users?",
    "Удалю старые загрузки?",
    "Я удалил бэкапы, ок?",
    "Удалила файлы клиентов. Продолжить?",
    "Удалить?",
  ])("reads the Russian delete question «%s» as the owner's", (text) => {
    expect(assessQuestionRisk(ask(text)).risk).toBe("high")
    expect(routeQuestion(ask(text)).risk).toBe("high")
    expect(canApplyDefaultUnseen(ask(text), "Да (Recommended)", [])).toBe(false)
  })

  it("still reads a real money or delete action as the owner's", () => {
    expect(assessQuestionRisk(ask("Run `DROP TABLE orders` now?")).risk).toBe("high")
    expect(assessQuestionRisk(ask("Delete the production users?")).risk).toBe("high")
    expect(assessQuestionRisk(ask("Top up the balance with a real card?")).risk).toBe("high")
    expect(assessQuestionRisk(ask("Пополнить баланс реальными деньгами?")).risk).toBe("high")
  })
})

describe("applying the agent's default unseen", () => {
  it("allows a safe default for an ordinary question with no risk reason", () => {
    expect(canApplyDefaultUnseen(ask("Which test name style?"), "Keep the current one")).toBe(true)
  })

  it("never settles a delete or money question unseen, whatever the default label reads like", () => {
    expect(canApplyDefaultUnseen(ask("Delete all user uploads older than 30 days?"), "Yes (Recommended)")).toBe(false)
    expect(canApplyDefaultUnseen(ask("Cancelled rounds: refund all players' stakes?"), "Yes, clean them up")).toBe(false)
    expect(canApplyDefaultUnseen(ask("Delete the old uploads folder?"), "Keep it")).toBe(false)
  })

  it("a stored delete reason keeps the default out even when the text is read as plain", () => {
    expect(canApplyDefaultUnseen(ask("Keep the rows?"), "Keep them", ["delete"])).toBe(false)
    expect(canApplyDefaultUnseen(ask("Keep the rows?"), "Keep them", [])).toBe(true)
  })

  it("never allows a hard command, a credential, a publish or a risky default", () => {
    expect(canApplyDefaultUnseen(ask("Run `rm -rf build`?"), "Skip it")).toBe(false)
    expect(canApplyDefaultUnseen(ask("Charge the customer card now?"), "Skip it")).toBe(false)
    expect(canApplyDefaultUnseen(ask("I need the API key"), "Use a sandbox key")).toBe(false)
    expect(canApplyDefaultUnseen(ask("Publish the release to production?"), "Wait")).toBe(false)
    expect(canApplyDefaultUnseen(ask("Keep the rows?"), "overwrite the existing data")).toBe(false)
    expect(canApplyDefaultUnseen(ask("Keep the rows?"), "")).toBe(false)
  })
})
