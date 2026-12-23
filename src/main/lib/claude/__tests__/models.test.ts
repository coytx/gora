import { expect,it,vi } from "vitest"
import { createClaudeModelCatalog } from "../models"
it("discovers exact account models without submitting an inference prompt and closes runtime",async()=>{
 const close=vi.fn(),supportedModels=vi.fn(async()=>[{value:"claude-new-account-model",displayName:"Account model",description:"Included"}]);let config:any
 const catalog=createClaudeModelCatalog((value:any)=>{config=value;return {supportedModels,close}})
 expect(await catalog.get({scope:"account-a",options:{env:{TEST:"safe"}}})).toEqual({models:[{id:"claude-new-account-model",name:"Account model",description:"Included"}],defaultModelId:null})
 expect(config.options).toMatchObject({tools:[],mcpServers:{},strictMcpConfig:true,settingSources:[],persistSession:false})
 expect(await config.prompt[Symbol.asyncIterator]().next()).toEqual({done:true,value:undefined})
 expect(close).toHaveBeenCalledOnce()
})
it("caches only the same account, refreshes explicitly, and propagates failures",async()=>{
 const supportedModels=vi.fn(async()=>[{value:"m",displayName:"M",description:""}]),close=vi.fn()
 const catalog=createClaudeModelCatalog(()=>({supportedModels,close}),15000,{refreshFloorMs:0})
 await catalog.get({scope:"a",options:{}});await catalog.get({scope:"a",options:{}})
 expect(supportedModels).toHaveBeenCalledTimes(1)
 await catalog.get({scope:"b",options:{}});await catalog.get({scope:"b",options:{},refresh:true})
 expect(supportedModels).toHaveBeenCalledTimes(3)
 supportedModels.mockRejectedValueOnce(new Error("Account unavailable"))
 await expect(catalog.get({scope:"c",options:{}})).rejects.toThrow("Account unavailable")
 expect(close).toHaveBeenCalledTimes(4)
})
it("rejects empty discovery instead of supplying static models",async()=>{
 const catalog=createClaudeModelCatalog(()=>({supportedModels:async()=>[],close:vi.fn()}))
 await expect(catalog.get({scope:"a",options:{}})).rejects.toThrow("No Claude models")
})

it("times out without masking errors and always closes the discovery process",async()=>{
 vi.useFakeTimers()
 try {
  const close=vi.fn(),catalog=createClaudeModelCatalog(()=>({supportedModels:()=>new Promise(()=>{}),close}),50)
  const promise=catalog.get({scope:"timeout",options:{}})
  const assertion=expect(promise).rejects.toThrow("timed out")
  await vi.advanceTimersByTimeAsync(51);await assertion
  expect(close).toHaveBeenCalledOnce()
 }finally{vi.useRealTimers()}
})

it("waits for asynchronous runtime shutdown before returning discovery results",async()=>{
 let finish!:()=>void
 const close=vi.fn(()=>new Promise<void>(resolve=>{finish=resolve}))
 const catalog=createClaudeModelCatalog(()=>({supportedModels:async()=>[{value:"m",displayName:"M",description:""}],close}))
 let settled=false
 const pending=catalog.get({scope:"async-close",options:{}}).then(()=>{settled=true})
 await vi.waitFor(()=>expect(close).toHaveBeenCalledOnce())
 expect(settled).toBe(false)
 finish();await pending;expect(settled).toBe(true)
})

it("keeps the CLI's effort levels per model and asks once whether ultracode works for the account",async()=>{
 const { claudeUltracodeAvailable } = await import("../models")
 const rows=[
  {value:"opus",displayName:"Opus",description:"",resolvedModel:"claude-opus-5-5",supportsEffort:true,supportedEffortLevels:["low","medium","high","xhigh","max"],supportsAdaptiveThinking:true,supportsThinkingOff:false},
  {value:"claude-haiku-4-5",displayName:"Haiku 4.5",description:"",supportsThinkingOff:true},
 ]
 const ultracodeAvailable=vi.fn(async()=>true)
 const catalog=createClaudeModelCatalog(()=>({supportedModels:async()=>rows,ultracodeAvailable,close:vi.fn()}))
 const result=await catalog.get({scope:"effort",options:{}})
 expect(result.ultracodeAvailable).toBe(true)
 expect(result.models[0]!.reasoning).toEqual({levels:["low","medium","high","xhigh","max"],defaultLevel:"medium",ultra:"native",adaptive:true})
 expect(result.models[1]!.reasoning).toEqual({levels:["off","on"],defaultLevel:"on",ultra:null,adaptive:false})
 expect(claudeUltracodeAvailable()).toBe(true)
 // A CLI that refuses get_settings only means «not available»: Gora fans out instead.
 const refused=createClaudeModelCatalog(()=>({supportedModels:async()=>rows,ultracodeAvailable:async()=>{throw new Error("unknown subtype")},close:vi.fn()}))
 const second=await refused.get({scope:"effort-2",options:{}})
 expect(second.ultracodeAvailable).toBe(false)
 expect(second.models[0]!.reasoning?.ultra).toBe("fanout")
 expect(claudeUltracodeAvailable()).toBe(false)
})

it("gives the engine each model's own «Ультракод»: native only on a model with xhigh",async()=>{
 const { claudeModelReasoning, resetClaudeModelReasoningForTests } = await import("../models")
 resetClaudeModelReasoningForTests()
 const rows=[
  {value:"default",displayName:"Default",description:"",resolvedModel:"claude-opus-5-5",supportsEffort:true,supportedEffortLevels:["low","medium","high","xhigh","max"],supportsAdaptiveThinking:true,supportsThinkingOff:false},
  {value:"claude-opus-4-6",displayName:"Opus 4.6",description:"",supportsEffort:true,supportedEffortLevels:["low","medium","high","max"],supportsAdaptiveThinking:true,supportsThinkingOff:false},
 ]
 const catalog=createClaudeModelCatalog(()=>({supportedModels:async()=>rows,ultracodeAvailable:async()=>true,close:vi.fn()}))
 await catalog.get({scope:"per-model",options:{}})
 expect(claudeModelReasoning(undefined)?.ultra).toBe("native")
 expect(claudeModelReasoning("claude-opus-5-5")?.ultra).toBe("native")
 // Opus 4.6 has no xhigh: the CLI never turns ultracode on for it.
 expect(claudeModelReasoning("claude-opus-4-6")?.ultra).toBe("fanout")
 // Not in the last discovery: the built-in table, with the account's probe.
 expect(claudeModelReasoning("claude-sonnet-5-5")?.ultra).toBe("native")
 expect(claudeModelReasoning("claude-sonnet-4-6")?.ultra).toBe("fanout")
 expect(claudeModelReasoning("some-alias")).toBeNull()
 resetClaudeModelReasoningForTests()
 expect(claudeModelReasoning("claude-sonnet-5-5")?.ultra).toBe("fanout")
})

it("ignores a refresh asked again within the floor (the desktop asks on every mount) but honours it later",async()=>{
 vi.useFakeTimers()
 try {
  const supportedModels=vi.fn(async()=>[{value:"m",displayName:"M",description:""}])
  const catalog=createClaudeModelCatalog(()=>({supportedModels,close:vi.fn()}),15000,{ttlMs:5*60_000,refreshFloorMs:60_000})
  await catalog.get({scope:"a",options:{},refresh:true})
  for(let i=0;i<20;i++) await catalog.get({scope:"a",options:{},refresh:true})
  expect(supportedModels).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(61_000)
  await catalog.get({scope:"a",options:{},refresh:true})
  expect(supportedModels).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(6*60_000)
  await catalog.get({scope:"a",options:{}})
  expect(supportedModels).toHaveBeenCalledTimes(3)
 } finally { vi.useRealTimers() }
})

it("keeps the account's last list when a refresh runs out of time, and does not start the CLI again within the floor",async()=>{
 vi.useFakeTimers()
 try {
  const slow=()=>new Promise<never>(()=>{})
  const supportedModels=vi.fn<()=>Promise<any[]>>(async()=>[{value:"m",displayName:"M",description:""}])
  const catalog=createClaudeModelCatalog(()=>({supportedModels,close:vi.fn()}),50,{refreshFloorMs:1000})
  const good=await catalog.get({scope:"a",options:{}})
  await vi.advanceTimersByTimeAsync(1001)
  supportedModels.mockImplementation(slow)
  const late=catalog.get({scope:"a",options:{},refresh:true})
  await vi.advanceTimersByTimeAsync(51)
  expect(await late).toBe(good)
  expect(await catalog.get({scope:"a",options:{},refresh:true})).toBe(good)
  expect(supportedModels).toHaveBeenCalledTimes(2)
  const other=expect(catalog.get({scope:"b",options:{}})).rejects.toThrow("timed out")
  await vi.advanceTimersByTimeAsync(51);await other
  await vi.advanceTimersByTimeAsync(1001)
  supportedModels.mockRejectedValueOnce(new Error("Account unavailable"))
  await expect(catalog.get({scope:"a",options:{},refresh:true})).rejects.toThrow("Account unavailable")
 }finally{vi.useRealTimers()}
})
