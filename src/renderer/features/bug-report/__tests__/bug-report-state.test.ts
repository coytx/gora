import { beforeEach, describe, expect, it } from "vitest"
import { appStore } from "../../../lib/jotai-store"
import { bugReportRequestAtom, installBugReportErrorCapture, lastBugReportError, noteBugReportError, openBugReport, resetBugReportStateForTest } from "../bug-report-state"

describe("bug report state", () => {
  beforeEach(() => { resetBugReportStateForTest(); appStore.set(bugReportRequestAtom, null) })
  it("remembers the latest error and offers it when the dialog opens", () => {
    noteBugReportError(new Error("boom"))
    expect(lastBugReportError()).toContain("boom")
    openBugReport()
    expect(appStore.get(bugReportRequestAtom)?.error).toContain("boom")
  })
  it("prefers the error of the screen that opened it", () => {
    noteBugReportError("old")
    openBugReport("screen error")
    expect(appStore.get(bugReportRequestAtom)).toEqual({ error: "screen error" })
  })
  it("captures uncaught errors and rejections once", () => {
    const handlers: Record<string, (e: unknown) => void> = {}
    let adds = 0
    const target = { addEventListener: (type: string, fn: (e: unknown) => void) => { adds++; handlers[type] = fn } } as unknown as Window
    installBugReportErrorCapture(target)
    installBugReportErrorCapture(target)
    expect(adds).toBe(2)
    handlers.unhandledrejection!({ reason: new Error("rejected") })
    expect(lastBugReportError()).toContain("rejected")
    handlers.error!({ message: "script error" })
    expect(lastBugReportError()).toBe("script error")
  })
})
