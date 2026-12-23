"use client"

/**
 * A server's «Где работает» and «Авторизация» sections (Settings → MCP →
 * server detail). The policy lives in Gora (`trpc.mcpPolicy`); the engine
 * configs are not edited. Secrets typed here go straight to main; the screen
 * only ever gets masked previews back.
 */
import { isWebBuild } from "../../../../lib/utils/platform"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "../../../../features/settings/settings-layout"
import { isProjectOrigin, type McpPolicyEngine, type McpServerPolicy, type McpServerRef } from "../../../../../shared/mcp-policy"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { Button } from "../../../ui/button"
import { Checkbox } from "../../../ui/checkbox"
import { Input } from "../../../ui/input"
import { SegmentedControl } from "../../../ui/segmented-control"
import type { McpServer } from "./types"

export type McpAuthKind =
  | { kind: "oauth" }
  | { kind: "keys"; field: "headers" | "env"; names: string[] }

const keyNames = (value: unknown): string[] =>
  value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value as Record<string, unknown>) : []

/**
 * Does the server have credentials to choose a mode for, and which kind: an
 * OAuth login (HTTP server with an authorization server) or header / env keys.
 */
export function mcpAuthKind(engine: McpPolicyEngine, server: Pick<McpServer, "config" | "needsAuth">): McpAuthKind | null {
  const config = server.config as Record<string, unknown>
  const isHttp = typeof config.url === "string"
  const authStatus = String(config.authStatus ?? "").toLowerCase()
  if (isHttp) {
    const oauth = engine === "codex"
      ? authStatus === "o_auth" || authStatus === "not_logged_in" || server.needsAuth
      : server.needsAuth || config.oauthSignedIn === true || config.authType === "oauth"
    if (oauth) return { kind: "oauth" }
    const names = [...new Set([...keyNames(config.headers), ...keyNames(config.envHttpHeaders)])]
    const bearer = config.authType === "bearer" || authStatus === "bearer_token" || typeof config.bearerTokenEnvVar === "string"
    if (bearer && !names.includes("Authorization")) names.unshift("Authorization")
    return names.length > 0 ? { kind: "keys", field: "headers", names } : null
  }
  const envVars = Array.isArray(config.envVars) ? config.envVars.filter((item): item is string => typeof item === "string") : []
  const names = [...new Set([...keyNames(config.env), ...envVars])]
  return names.length > 0 ? { kind: "keys", field: "env", names } : null
}

type ProjectOption = { path: string; name: string; missing?: boolean }

export function McpPolicySections({ engine, origin, server, projects }: {
  engine: McpPolicyEngine
  origin: string
  server: McpServer
  projects: Array<{ name: string; path: string | null }>
}) {
  const t = useT()
  const ref = useMemo<McpServerRef>(() => ({ engine, origin, name: server.name }), [engine, origin, server.name])
  const utils = trpc.useUtils()
  const view = trpc.mcpPolicy.get.useQuery(ref, { staleTime: 30 * 1000 })
  const setPolicy = trpc.mcpPolicy.setPolicy.useMutation()
  const authKind = mcpAuthKind(engine, server)
  const policy = view.data?.policy

  const knownProjects = useMemo(() => projects.flatMap((project) => project.path ? [{ path: project.path, name: project.name }] : []), [projects])
  const projectOptions = useMemo<ProjectOption[]>(() => {
    const known = new Set(knownProjects.map((project) => project.path))
    const extra = [...(policy?.projects ?? []), ...(isProjectOrigin(origin) ? [origin] : [])]
      .filter((path, index, all) => !known.has(path) && all.indexOf(path) === index)
      .map((path) => ({ path, name: path.split("/").filter(Boolean).pop() ?? path, missing: true }))
    return [...knownProjects, ...extra]
  }, [knownProjects, policy?.projects, origin])

  if (!policy) {
    return view.isLoading ? <SettingsStatus tone="busy">{t("settingsAgents.mcp.policy.loading")}</SettingsStatus> : null
  }

  const save = async (patch: Partial<McpServerPolicy>) => {
    try {
      const next = await setPolicy.mutateAsync({ ref, policy: { ...policy, ...patch } })
      utils.mcpPolicy.get.setData(ref, next)
      toast.success(t("settingsAgents.mcp.policy.toast.saved", { name: server.name }))
    } catch {
      toast.error(t("settingsAgents.mcp.policy.toast.saveFailed"))
    }
  }
  const setScope = (scope: McpServerPolicy["scope"]) => {
    // Switching a project's own server to "selected" starts from its project.
    const projectsList = scope === "projects" && policy.projects.length === 0 && isProjectOrigin(origin) ? [origin] : policy.projects
    void save({ scope, projects: projectsList })
  }
  const toggleProject = (path: string, checked: boolean) => {
    const next = checked ? [...policy.projects, path] : policy.projects.filter((item) => item !== path)
    void save({ projects: next })
  }
  const inScope = policy.scope === "global" ? projectOptions.filter((project) => !project.missing) : projectOptions.filter((project) => policy.projects.includes(project.path))

  return <>
    <SettingsSection title={t("settingsAgents.mcp.policy.scopeTitle")} description={t("settingsAgents.mcp.policy.scopeHint")}>
      <SettingsGroup>
        <SettingsRow label={t("settingsAgents.mcp.policy.scopeTitle")}>
          <SegmentedControl<McpServerPolicy["scope"]>
            size="sm"
            aria-label={t("settingsAgents.mcp.policy.scopeTitle")}
            value={policy.scope}
            disabled={setPolicy.isPending}
            onChange={setScope}
            options={[
              { value: "global", label: t("settingsAgents.mcp.policy.everywhere") },
              { value: "projects", label: t("settingsAgents.mcp.policy.selected") },
            ]}
          />
        </SettingsRow>
        {policy.scope === "projects" && (projectOptions.length === 0
          ? <SettingsStatus tone="neutral">{t("settingsAgents.mcp.policy.noProjectsAvailable")}</SettingsStatus>
          : projectOptions.map((project) => {
            const id = `mcp-scope-${project.path}`
            return (
              <SettingsRow key={project.path} htmlFor={id} label={project.missing ? t("settingsAgents.mcp.policy.missingProject", { name: project.name }) : project.name} description={<span className="settings-collection-mono">{project.path}</span>}>
                <Checkbox id={id} checked={policy.projects.includes(project.path)} disabled={setPolicy.isPending} onCheckedChange={(checked) => toggleProject(project.path, checked === true)} />
              </SettingsRow>
            )
          }))}
        {policy.scope === "projects" && policy.projects.length === 0 && <SettingsStatus tone="warning">{t("settingsAgents.mcp.policy.noProjects")}</SettingsStatus>}
      </SettingsGroup>
    </SettingsSection>

    {authKind && (
      <SettingsSection title={t("settingsAgents.mcp.policy.authTitle")} description={t("settingsAgents.mcp.policy.authHint")}>
        <SettingsGroup>
          <SettingsRow label={t("settingsAgents.mcp.policy.authLabel")}>
            <SegmentedControl<McpServerPolicy["auth"]>
              size="sm"
              aria-label={t("settingsAgents.mcp.policy.authTitle")}
              value={policy.auth}
              disabled={setPolicy.isPending}
              onChange={(auth) => void save({ auth })}
              options={[
                { value: "shared", label: t("settingsAgents.mcp.policy.shared") },
                { value: "per-project", label: t("settingsAgents.mcp.policy.perProject") },
              ]}
            />
          </SettingsRow>
          {policy.auth === "per-project" && (inScope.length === 0
            ? <SettingsStatus tone="neutral">{t("settingsAgents.mcp.policy.noProjectsInScope")}</SettingsStatus>
            : inScope.map((project) => (
              <ProjectCredentialRow
                key={project.path}
                serverRef={ref}
                project={project}
                authKind={authKind}
                status={view.data?.credentials.find((item) => item.projectPath === project.path)}
              />
            )))}
        </SettingsGroup>
      </SettingsSection>
    )}
  </>
}

function ProjectCredentialRow({ serverRef, project, authKind, status }: {
  serverRef: McpServerRef
  project: ProjectOption
  authKind: McpAuthKind
  status?: { oauth: boolean; expired?: boolean; keys: Record<string, string> }
}) {
  const t = useT()
  const utils = trpc.useUtils()
  const startOAuth = trpc.claude.startMcpOAuth.useMutation()
  const clear = trpc.mcpPolicy.clearProjectCredential.useMutation()
  const setKeys = trpc.mcpPolicy.setProjectKeys.useMutation()
  const [editing, setEditing] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const keyEntries = Object.entries(status?.keys ?? {})
  const signedIn = authKind.kind === "oauth" ? Boolean(status?.oauth) : keyEntries.length > 0
  const busy = startOAuth.isPending || clear.isPending || setKeys.isPending

  const statusText = !signedIn
    ? t("settingsAgents.mcp.policy.notAuthorized")
    : authKind.kind === "oauth"
      ? (status?.expired ? t("settingsAgents.mcp.policy.expired") : t("settingsAgents.mcp.policy.authorized"))
      : t("settingsAgents.mcp.policy.keySet", { keys: keyEntries.map(([name, masked]) => `${name} ${masked}`).join(", ") })
  const tone = !signedIn ? "warning" : status?.expired ? "warning" : "ok"

  const refresh = async () => { await utils.mcpPolicy.get.invalidate(serverRef) }
  const signIn = async () => {
    try {
      const result = await startOAuth.mutateAsync({
        serverName: serverRef.name,
        projectPath: serverRef.origin,
        credential: { engine: serverRef.engine, origin: serverRef.origin, projectPath: project.path },
      })
      if (result.success) toast.success(t("settingsAgents.mcp.policy.toast.signedIn", { project: project.name }))
      else toast.error(result.error || t("settingsAgents.mcp.toast.authFailed"))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settingsAgents.mcp.toast.authFailed"))
    }
    await refresh()
  }
  const signOut = async () => {
    try {
      utils.mcpPolicy.get.setData(serverRef, await clear.mutateAsync({ ref: serverRef, projectPath: project.path }))
      toast.success(t("settingsAgents.mcp.policy.toast.signedOut", { project: project.name }))
    } catch {
      toast.error(t("settingsAgents.mcp.toast.signOutFailed"))
    }
  }
  const saveKeys = async () => {
    if (authKind.kind !== "keys") return
    try {
      utils.mcpPolicy.get.setData(serverRef, await setKeys.mutateAsync({ ref: serverRef, projectPath: project.path, kind: authKind.field, values }))
      toast.success(t("settingsAgents.mcp.policy.toast.keySaved", { project: project.name }))
      setValues({})
      setEditing(false)
    } catch {
      toast.error(t("settingsAgents.mcp.policy.toast.saveFailed"))
    }
  }

  return <>
    <SettingsRow label={project.name} description={<SettingsStatus tone={tone}>{statusText}</SettingsStatus>}>
      <span className="inline-flex items-center gap-2">
        {authKind.kind === "oauth" && (!signedIn || status?.expired) && (isWebBuild()
          ? <span className="text-meta text-muted-foreground">{t("settingsAgents.mcp.signInDesktop")}</span>
          : <Button size="sm" onClick={signIn} disabled={busy}>{t("settingsAgents.mcp.policy.signIn")}</Button>)}
        {authKind.kind === "keys" && <Button size="sm" variant="outline" onClick={() => setEditing(!editing)} disabled={busy} aria-expanded={editing}>{t("settingsAgents.mcp.policy.changeKey")}</Button>}
        {signedIn && <Button size="sm" variant="ghost" onClick={signOut} disabled={busy}>{t("settingsAgents.mcp.policy.signOut")}</Button>}
      </span>
    </SettingsRow>
    {editing && authKind.kind === "keys" && <>
      {authKind.names.map((name) => {
        const id = `mcp-key-${project.path}-${name}`
        return (
          <SettingsRow key={name} htmlFor={id} label={<span className="settings-collection-mono">{name}</span>} description={status?.keys[name] ?? t("settingsAgents.mcp.policy.keyKeepHint")}>
            <Input id={id} type="password" autoComplete="off" value={values[name] ?? ""} placeholder={t("settingsAgents.mcp.policy.keyPlaceholder")} onChange={(event) => setValues({ ...values, [name]: event.target.value })} className="font-mono" />
          </SettingsRow>
        )
      })}
      <SettingsRow>
        <Button size="sm" onClick={saveKeys} disabled={busy || !Object.values(values).some((value) => value.trim())}>{setKeys.isPending ? t("settingsAgents.mcp.policy.saving") : t("settingsAgents.mcp.policy.save")}</Button>
      </SettingsRow>
    </>}
  </>
}
