import { describe, expect, it, vi } from "vitest"
import { createHubProjectToolHandler, type HubProjectToolDependencies } from "../hub-project-tools"
function setup() {
 const deps: HubProjectToolDependencies = {
  isHub:vi.fn(async id => id === "hub"),
  projects:vi.fn(async () => [{id:"real",name:"App",path:"/synthetic/app",projectChatId:"project-chat"},{id:"new",name:"New",path:"/synthetic/new",projectChatId:null}]),
  providers:vi.fn(async () => ({providers:[{id:"kimi",available:true}]})),activities:vi.fn(async () => ({runs:[]})),
  ensure:vi.fn(async id => id === "real" ? "project-chat" : "new-project-chat"),
  run:vi.fn(async () => ({ok:true,task:{id:"task"}})),
  createProject:vi.fn(async (input: {name: string; gitUrl?: string}) => ({ok:true,created:true,projectId:"made",name:input.name})),
  question:vi.fn(async () => null),
 }
 return {deps,run:createHubProjectToolHandler("hub",deps)}
}
const body=(result: Awaited<ReturnType<ReturnType<typeof createHubProjectToolHandler>>>) => JSON.parse(result.content[0].text)
describe("Hub project manager trusted cross-project routing", () => {
 it("rejects ordinary/document/task chats before discovery or delegation", async () => {
  const {deps}=setup()
  for (const source of ["workspace","document","task","missing"]) {
   expect((await createHubProjectToolHandler(source,deps)({action:"projects"})).isError).toBe(true)
  }
  expect(deps.projects).not.toHaveBeenCalled();expect(deps.run).not.toHaveBeenCalled()
 })
 it("lists real projects, providers and runtime status without ensuring or starting chats",async()=>{
  const {deps,run}=setup()
  expect(body(await run({action:"projects"})).projects).toHaveLength(2)
  expect(body(await run({action:"providers"})).providers[0].id).toBe("kimi")
  expect(body(await run({action:"activities"})).runs).toEqual([])
  expect(body(await run({action:"list",projectId:"new"})).tasks).toEqual([])
  expect(deps.ensure).not.toHaveBeenCalled();expect(deps.run).not.toHaveBeenCalled()
 })
 it("requires explicit known non-service target and stable create identity before ensuring",async()=>{
  const {deps,run}=setup()
  for(const request of [{action:"create"},{action:"create",projectId:"internal"},{action:"create",projectId:"new",title:"Task",objective:"Work"}])expect((await run(request)).isError).toBe(true)
  expect(deps.ensure).not.toHaveBeenCalled();expect(deps.run).not.toHaveBeenCalled()
 })
 it("delegates in target context without forwarding Hub subChatId and preserves retry keys",async()=>{
  const {deps,run}=setup()
  const input={action:"create",projectId:"real",title:"Task",objective:"Work",provider:"kimi",idempotencyKey:"stable",subChatId:"hub-subchat"}
  await run(input);await run(input)
  expect(deps.run).toHaveBeenCalledTimes(2)
  expect(deps.run).toHaveBeenLastCalledWith({action:"create",title:"Task",objective:"Work",provider:"kimi",idempotencyKey:"stable"},{chatId:"project-chat"})
  expect(deps.ensure).toHaveBeenCalledWith("real", {provider:"kimi",model:undefined})
  const created=body(await run({...input,projectId:"new"}))
  expect(created.note).toContain("use project_manager list/get")
  expect(deps.ensure).toHaveBeenCalledWith("new",{provider:"kimi",model:undefined})
  expect(vi.mocked(deps.run).mock.lastCall?.[1]).toEqual({chatId:"new-project-chat"})
 })
 it("routes status/send/cancel through existing belongs-to guards and defaults integration to preview",async()=>{
  const {deps,run}=setup()
  for(const action of ["get","send","cancel"]) {
   vi.mocked(deps.run).mockResolvedValueOnce({ok:false,error:"Task not found."})
   const result=await run({action,projectId:"real",taskId:"foreign",message:"Follow up"})
   expect(result.isError).toBe(true)
   expect(vi.mocked(deps.run).mock.lastCall?.[1]).toEqual({chatId:"project-chat"})
  }
  await run({action:"integrate",projectId:"real",taskIds:["task"]})
  expect(vi.mocked(deps.run).mock.lastCall?.[0].dryRun).toBe(true)
  await run({action:"integrate",projectId:"real",taskIds:["task"],dryRun:false})
  expect(vi.mocked(deps.run).mock.lastCall?.[0].dryRun).toBe(false)
 })
 it("fails closed if source/profile changes during project discovery",async()=>{
  const {deps,run}=setup()
  vi.mocked(deps.isHub).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect((await run({action:"create",projectId:"new",title:"Task",objective:"Work",idempotencyKey:"one"})).isError).toBe(true)
  expect(deps.ensure).not.toHaveBeenCalled();expect(deps.run).not.toHaveBeenCalled()
 })
})
describe("Hub project manager create_project", () => {
 it("creates through the shared helper with name and optional gitUrl, only from the Hub", async () => {
  const {deps,run}=setup()
  expect(body(await run({action:"create_project",name:"Сайт студии"}))).toMatchObject({ok:true,projectId:"made"})
  expect(deps.createProject).toHaveBeenLastCalledWith({name:"Сайт студии"}, 20000)
  await run({action:"create_project",name:"Gora",gitUrl:" https://github.com/o/r.git "})
  expect(deps.createProject).toHaveBeenLastCalledWith({name:"Gora",gitUrl:"https://github.com/o/r.git"}, 20000)
  expect((await run({action:"create_project"})).isError).toBe(true)
  expect((await createHubProjectToolHandler("workspace",deps)({action:"create_project",name:"X"})).isError).toBe(true)
  expect(deps.createProject).toHaveBeenCalledTimes(2)
  expect(deps.ensure).not.toHaveBeenCalled()
 })
 it("reports a failed creation as a tool error", async () => {
  const {deps,run}=setup()
  vi.mocked(deps.createProject).mockResolvedValueOnce({ok:false,error:"Папка «x» уже есть"})
  const result=await run({action:"create_project",name:"x"})
  expect(result.isError).toBe(true)
  expect(body(result).error).toContain("уже есть")
 })
})

describe("Hub work inherits the Hub's engine", () => {
 it("a create that names no engine passes the Hub turn's engine to ensure and to the runner; a named one does not", async () => {
  const {deps}=setup()
  deps.hubEngine=vi.fn(async () => ({provider:"kimi",model:"kimi-code/k3.1-pro"}))
  const run=createHubProjectToolHandler("hub",deps)
  await run({action:"create",projectId:"new",title:"Task",objective:"Work",idempotencyKey:"k1"})
  expect(deps.ensure).toHaveBeenLastCalledWith("new",{provider:"kimi",model:"kimi-code/k3.1-pro"})
  expect(vi.mocked(deps.run).mock.lastCall?.[1]).toEqual({chatId:"new-project-chat",hubEngine:{provider:"kimi",model:"kimi-code/k3.1-pro"}})
  vi.mocked(deps.hubEngine).mockClear()
  await run({action:"create",projectId:"new",title:"Task",objective:"Work",idempotencyKey:"k2",provider:"codex"})
  expect(deps.hubEngine).not.toHaveBeenCalled()
  expect(vi.mocked(deps.run).mock.lastCall?.[1]).toEqual({chatId:"new-project-chat"})
 })
 it("without a Hub engine (or on a failing lookup) nothing is inherited", async () => {
  const {deps}=setup()
  deps.hubEngine=vi.fn(async () => { throw new Error("no registry") })
  await createHubProjectToolHandler("hub",deps)({action:"create",projectId:"real",title:"Task",objective:"Work",idempotencyKey:"k3"})
  expect(deps.ensure).toHaveBeenLastCalledWith("real",{})
  expect(vi.mocked(deps.run).mock.lastCall?.[1]).toEqual({chatId:"project-chat"})
 })
})

describe("Hub project manager board and task-power parity", () => {
 const task=(over: Record<string, unknown>={})=>({id:"t1",projectId:"real",title:"Fix login",status:"running",provider:"kimi",model:"k3",updatedAt:Date.now()-60_000,finishedAt:null,waitingReason:null,waitingFor:null,pendingQuestions:0,...over})
 const withBoard=(data: {tasks: unknown[]; questions?: unknown[]})=>{const s=setup();s.deps.board=vi.fn(async()=>({tasks:data.tasks,questions:data.questions??[]}) as never);return s}
 it("one call lists unfinished and recently finished tasks of every visible project, and nothing else",async()=>{
  const h=3_600_000,now=Date.now()
  const {deps,run}=withBoard({tasks:[
   task({id:"run"}),task({id:"que",status:"queued"}),task({id:"inp",status:"needs_input",waitingReason:"waits for deploy"}),task({id:"stl",status:"stalled"}),
   task({id:"old-run",status:"running",updatedAt:now-100*h}),
   task({id:"fresh",status:"done",finishedAt:now-2*h,updatedAt:now-2*h}),task({id:"stale",status:"failed",finishedAt:now-20*h,updatedAt:now-20*h}),
   task({id:"secret",projectId:"private-project"}),
  ]})
  const result=body(await run({action:"board"}))
  const ids=result.tasks.map((row: {taskId: string})=>row.taskId)
  expect(ids).toEqual(expect.arrayContaining(["run","que","inp","stl","old-run","fresh"]))
  expect(ids).not.toContain("stale");expect(ids).not.toContain("secret")
  expect(result.tasks[0]).toMatchObject({projectId:"real",projectName:"App",status:"needs_input",waiting:"waits for deploy"})
  expect(result.counts).toMatchObject({running:2,queued:1,done:1})
  expect(deps.board).toHaveBeenCalledWith(expect.any(Array),expect.any(Number))
  expect(deps.run).not.toHaveBeenCalled();expect(deps.ensure).not.toHaveBeenCalled()
  const wide=body(await run({action:"board",sinceHours:48}))
  expect(wide.tasks.map((row: {taskId: string})=>row.taskId)).toContain("stale")
  expect((await run({action:"board",sinceHours:500})).isError).toBe(true)
 })
 it("caps the rows, says how many were omitted and keeps unfinished tasks first",async()=>{
  const tasks=Array.from({length:150},(_,i)=>task({id:`d${i}`,status:"done",finishedAt:Date.now()-1000,updatedAt:Date.now()-i}))
  tasks.push(task({id:"live"}))
  const {run}=withBoard({tasks})
  const result=body(await run({action:"board"}))
  expect(result.shown).toBe(120);expect(result.total).toBe(151);expect(result.omitted).toBe(31)
  expect(result.tasks[0].taskId).toBe("live")
 })
 it("reports open questions with whom they wait for, and drops those of hidden projects",async()=>{
  const {run}=withBoard({tasks:[task({id:"inp",status:"needs_input",pendingQuestions:1})],questions:[
   {id:"q1",taskId:"inp",projectId:"real",task:"Fix login",forOwner:true,preview:"Which provider?",createdAt:Date.now()},
   {id:"q2",taskId:"x",projectId:"private-project",task:"Hidden",forOwner:false,preview:"nope",createdAt:Date.now()},
  ]})
  const result=body(await run({action:"board"}))
  expect(result.questions).toHaveLength(1)
  expect(result.questions[0]).toMatchObject({questionId:"q1",taskId:"inp",forOwner:true,preview:"Which provider?"})
  expect(result.tasks[0]).toMatchObject({question:"Which provider?",forOwner:true})
 })
 it("is Hub-only",async()=>{
  const {deps}=withBoard({tasks:[]})
  expect((await createHubProjectToolHandler("workspace",deps)({action:"board"})).isError).toBe(true)
  expect(deps.board).not.toHaveBeenCalled()
 })
 it("passes retry, reassign, update, monitor, questions and answer through to the target project's orchestrator unchanged",async()=>{
  const {deps,run}=setup()
  const calls: Array<Record<string, unknown>>=[
   {action:"retry",projectId:"real",taskId:"t",provider:"codex",model:"m",effort:"high",ownerApproved:true},
   {action:"reassign",projectId:"real",taskId:"t",provider:"kimi",effort:"ultra",handover:"half done"},
   {action:"update",projectId:"real",taskId:"t",dependsOn:["a"],addDependsOn:["b"],removeDependsOn:["c"],notes:"first turn note"},
   {action:"monitor",projectId:"real",taskId:"t"},
   {action:"questions",projectId:"real",taskId:"t",query:"deploy"},
   {action:"answer",projectId:"real",questionId:"q1",text:"approve",answers:{"1":"yes"},rationale:"reversible"},
   {action:"send",projectId:"real",taskId:"t",message:"stop",delivery:"interrupt"},
  ]
  for(const {projectId,...expected} of calls){
   expect(body(await run({...expected,projectId})).ok).toBe(true)
   expect(deps.run).toHaveBeenLastCalledWith(expected,{chatId:"project-chat"})
  }
  expect(deps.ensure).not.toHaveBeenCalled()
 })
 it("a refusal of the orchestrator (owner-cancelled retry, foreign question) comes back as a tool error",async()=>{
  const {deps,run}=setup()
  vi.mocked(deps.run).mockResolvedValueOnce({ok:false,error:"The owner cancelled (or hid) this task"})
  const result=await run({action:"retry",projectId:"real",taskId:"t"})
  expect(result.isError).toBe(true);expect(body(result).error).toContain("owner cancelled")
  expect((await run({action:"answer",questionId:"q"})).isError).toBe(true)
 })
})

describe("Hub answering a question that is the owner's", () => {
 const withQuestion = (routedTo: string, orchestratorChatId = "project-chat") => {
  const {deps}=setup()
  deps.question = vi.fn(async () => ({routedTo, orchestratorChatId}))
  return {deps,run:createHubProjectToolHandler("hub",deps)}
 }
 it("refuses an owner-routed answer without ownerApproved, and says what to do", async () => {
  const {deps,run}=withQuestion("owner")
  const refused=await run({action:"answer",projectId:"real",questionId:"q1",text:"да"})
  expect(refused.isError).toBe(true)
  expect(body(refused).error).toContain("ownerApproved:true")
  expect(deps.run).not.toHaveBeenCalled()
 })
 it("passes it on with ownerApproved, noting in the rationale that it came through the Hub", async () => {
  const {deps,run}=withQuestion("owner")
  await run({action:"answer",projectId:"real",questionId:"q1",text:"да",ownerApproved:true,rationale:"владелец согласился"})
  expect(vi.mocked(deps.run).mock.lastCall?.[0]).toMatchObject({action:"answer",questionId:"q1",rationale:"via Hub, owner-approved: владелец согласился"})
 })
 it("answers the main agent's own questions without the flag, and refuses a question of another project", async () => {
  const {deps,run}=withQuestion("main")
  expect((await run({action:"answer",projectId:"real",questionId:"q1",text:"да"})).isError).toBeUndefined()
  expect(deps.run).toHaveBeenCalledOnce()
  const other=withQuestion("main","another-chat")
  expect((await other.run({action:"answer",projectId:"real",questionId:"q1",text:"да"})).isError).toBe(true)
  expect(other.deps.run).not.toHaveBeenCalled()
 })
 it("can hand a question to the owner (ask_owner is in the Hub action list)", async () => {
  const {deps,run}=withQuestion("owner")
  await run({action:"ask_owner",projectId:"real",questionId:"q1",question:"Выбрать A или B?",whyBlocking:"нужно решение"})
  expect(vi.mocked(deps.run).mock.lastCall?.[0]).toMatchObject({action:"ask_owner",questionId:"q1",question:"Выбрать A или B?"})
 })
})

describe("Hub hands work to a project's main agent", () => {
 const delegateDeps = () => {
  const {deps,run}=setup()
  deps.hubSubChat=vi.fn(async () => "hub-sub")
  deps.delegate=vi.fn(async () => ({ok:true,delivered:"starting",deliveryId:"d1"}))
  deps.existingFiles=vi.fn(async (paths: string[]) => paths.filter(path => path !== "/gone.png"))
  return {deps,run}
 }
 it("delegate reports to the sub-chat the call came from, not the Hub's latest one", async () => {
  const {deps}=delegateDeps()
  deps.delegate=vi.fn(async () => ({ok:true,delivered:"starting",deliveryId:"d1"}))
  await createHubProjectToolHandler("hub",deps,"caller-sub")({action:"delegate",projectId:"real",message:"x"})
  expect(deps.hubSubChat).not.toHaveBeenCalled()
  expect(vi.mocked(deps.delegate).mock.lastCall?.[0]).toMatchObject({hubSubChatId:"caller-sub"})
 })
 it("delegate posts the owner's words, the files that exist and the Hub sub-chat to the project's main chat, and answers with the real state", async () => {
  const {deps,run}=delegateDeps()
  const answer=body(await run({action:"delegate",projectId:"real",message:"Пройтись по интерфейсу",inputFiles:["/shots/a.png","/gone.png"]}))
  expect(deps.ensure).toHaveBeenCalledWith("real",{})
  expect(deps.delegate).toHaveBeenCalledWith({orchestratorChatId:"project-chat",projectName:"App",message:"Пройтись по интерфейсу",files:["/shots/a.png"],hubSubChatId:"hub-sub"})
  expect(deps.run).not.toHaveBeenCalled()
  expect(answer).toMatchObject({ok:true,delivered:"starting",deliveryId:"d1",projectId:"real",files:["/shots/a.png"],missingFiles:["/gone.png"]})
  expect(answer.note).toContain("do not say it is running or done")
 })
 it("delegate creates the project's main chat only the way create does, and refuses an empty message or an unknown project", async () => {
  const {deps,run}=delegateDeps()
  await run({action:"delegate",projectId:"new",message:"Сделай"})
  expect(deps.ensure).toHaveBeenCalledWith("new",{})
  expect((await run({action:"delegate",projectId:"real"})).isError).toBe(true)
  expect((await run({action:"delegate",projectId:"nope",message:"x"})).isError).toBe(true)
 })
 it("a delegation that the runner refuses is an error, not «передал»", async () => {
  const {deps,run}=delegateDeps()
  vi.mocked(deps.delegate!).mockResolvedValueOnce({ok:false,error:"main chat is archived"})
  const result=await run({action:"delegate",projectId:"real",message:"x"})
  expect(result.isError).toBe(true)
  expect(body(result).note).toBeUndefined()
 })
 it("create records the Hub sub-chat as the creator and tells the Hub which engine ran, and that it reports back by itself", async () => {
  const {deps,run}=delegateDeps()
  vi.mocked(deps.run).mockResolvedValueOnce({ok:true,task:{id:"t",provider:"claude-code",model:"opus",status:"running"}})
  const answer=body(await run({action:"create",projectId:"real",title:"T",objective:"O",idempotencyKey:"k"}))
  expect(vi.mocked(deps.run).mock.lastCall?.[1]).toMatchObject({chatId:"project-chat",hubSubChatId:"hub-sub"})
  expect(answer.engine).toBe("claude-code / opus")
  expect(answer.note).toContain("reports back to you by itself")
  expect(answer.note).toContain("action=delegate")
 })
 it("send to a failed, cancelled or finished task is an error that points at retry and delegate; a running one goes through", async () => {
  const {deps,run}=delegateDeps()
  for (const status of ["failed","cancelled","done"]) {
   deps.taskState=vi.fn(async () => ({status,title:"Обход",orchestratorChatId:"project-chat"}))
   const result=await run({action:"send",projectId:"real",taskId:"t1",message:"ещё скрин"})
   expect(result.isError).toBe(true)
   expect(body(result).error).toContain(`is ${status}`)
   expect(body(result).error).toContain("action=retry")
   expect(body(result).error).toContain("action=delegate")
  }
  expect(deps.run).not.toHaveBeenCalled()
  deps.taskState=vi.fn(async () => ({status:"running",title:"Обход",orchestratorChatId:"project-chat"}))
  expect((await run({action:"send",projectId:"real",taskId:"t1",message:"ещё скрин"})).isError).toBeUndefined()
  expect(deps.run).toHaveBeenCalledTimes(1)
 })
 it("the tool description sends «give work to X» to the main agent and keeps create for an explicit task", async () => {
  const { HUB_PROJECT_TOOL_DESCRIPTION } = await import("../hub-project-tools")
  expect(HUB_PROJECT_TOOL_DESCRIPTION).toContain("delegate {projectId, message, inputFiles?}")
  expect(HUB_PROJECT_TOOL_DESCRIPTION).toContain("MAIN AGENT")
  expect(HUB_PROJECT_TOOL_DESCRIPTION).toContain("Use create (a standalone task) only when the owner asks for a specific direct task or names an engine/model")
 })
})
