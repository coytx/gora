/**
 * What the web build does with every procedure the gora-server does NOT publish (web version, phase 1).
 *
 * The renderer talks to ONE router type (RendererRouter = the desktop router). On the Mac the main process decides where a
 * procedure runs (src/shared/route-manifest.ts: "server" | "desktop-local" | "split"). A browser has no main process, so
 * the web link (./link.ts) resolves the same three classes itself:
 *
 *   server        published by gora-server (954 paths): sent as is over HTTP (queries, mutations) or WebSocket
 *                 (subscriptions). Not listed here.
 *   split + half  the 8 SPLIT_SERVER_HALVES (src/shared/route-manifest.ts) are published by the server: as is.
 *   desktop-local / split without a half / runtimeTarget.*: this table. Every such path MUST have an entry; the build
 *                 (`scripts/web-route-table.mjs`, run by dev:web and build:web) and a unit test fail on an unclassified one.
 *
 * Kinds:
 *   alias   the same thing exists on the server under another name (runtimeTarget.team.* is runtime.team.*).
 *   client  answered in the browser (./client-handlers.ts): the connection status, window.open, ...
 *   hide    not available on the web (needs the Mac, or a web substitute that phase 2/3 adds); the link answers with a
 *           PRECONDITION_FAILED whose data.cause is WEB_UNAVAILABLE and `data.phase` says when it comes (or null: never).
 */
import type { RouteClass } from "../shared/route-manifest"

export type WebDecision =
  | { kind: "alias"; to: string }
  | { kind: "client"; handler: string }
  | { kind: "hide"; reason: string; phase: 2 | 3 | null }

export const WEB_UNAVAILABLE = "WEB_UNAVAILABLE"

const mac = (reason: string): WebDecision => ({ kind: "hide", reason, phase: null })
const later = (reason: string, phase: 2 | 3): WebDecision => ({ kind: "hide", reason, phase })
const alias = (to: string): WebDecision => ({ kind: "alias", to })
const client = (handler: string): WebDecision => ({ kind: "client", handler })

export const WEB_ROUTE_DECISIONS: Readonly<Record<string, WebDecision>> = {
  // ── runtimeTarget.*: the desktop's own connection management ──────────────────────────────────────────────
  "runtimeTarget.getTarget": client("target.get"),
  "runtimeTarget.onTargetChanged": client("target.subscribe"),
  "runtimeTarget.getCapabilities": client("target.capabilities"),
  "runtimeTarget.reconnect": client("target.reconnect"),
  "runtimeTarget.connect": mac("the browser is signed in by the login page, not by an SSH tunnel"),
  "runtimeTarget.disconnect": mac("the browser keeps one server"),
  "runtimeTarget.restart": mac("nothing to relaunch in a browser"),
  "runtimeTarget.previewOpen": client("preview.open"),
  "runtimeTarget.previewRelease": client("preview.release"),
  "runtimeTarget.whoami": alias("runtime.whoami"),
  "runtimeTarget.listDevices": alias("runtime.listDevices"),
  "runtimeTarget.revokeDevice": alias("runtime.revokeDevice"),
  "runtimeTarget.access.me": alias("runtime.access.me"),
  "runtimeTarget.access.overview": alias("runtime.access.overview"),
  "runtimeTarget.access.setRole": alias("runtime.access.setRole"),
  "runtimeTarget.access.rename": alias("runtime.access.rename"),
  "runtimeTarget.access.disconnect": alias("runtime.access.disconnect"),
  "runtimeTarget.access.revokeDevice": alias("runtime.access.revokeDevice"),
  "runtimeTarget.access.revokeLockedAssistant": alias("runtime.access.revokeLockedAssistant"),
  "runtimeTarget.team.overview": alias("runtime.team.overview"),
  "runtimeTarget.team.createInvite": alias("runtime.team.createInvite"),
  "runtimeTarget.team.revokeInvite": alias("runtime.team.revokeInvite"),
  "runtimeTarget.team.updateMember": alias("runtime.team.updateMember"),
  "runtimeTarget.team.disableMember": alias("runtime.team.disableMember"),
  "runtimeTarget.team.enableMember": alias("runtime.team.enableMember"),
  "runtimeTarget.team.setProjectAccess": alias("runtime.team.setProjectAccess"),
  "runtimeTarget.team.dismissTelegramBanner": alias("runtime.team.dismissTelegramBanner"),
  "runtimeTarget.agentTokens.revoke": alias("runtime.agentTokens.revoke"),
  "runtimeTarget.modelApi.overview": alias("runtime.modelApi.overview"),
  "runtimeTarget.modelApi.create": alias("runtime.modelApi.create"),
  "runtimeTarget.modelApi.update": alias("runtime.modelApi.update"),
  "runtimeTarget.webAccess.status": alias("runtime.webAccess.status"),
  "runtimeTarget.webAccess.requests": alias("runtime.webAccess.requests"),
  "runtimeTarget.webAccess.devices": alias("runtime.webAccess.devices"),
  "runtimeTarget.webAccess.approve": alias("runtime.webAccess.approve"),
  "runtimeTarget.webAccess.deny": alias("runtime.webAccess.deny"),
  "runtimeTarget.webAccess.createCode": alias("runtime.webAccess.createCode"),
  "runtimeTarget.webAccess.createInvite": alias("runtime.webAccess.createInvite"),
  "runtimeTarget.webAccess.setTerminal": alias("runtime.webAccess.setTerminal"),
  "runtimeTarget.serverEvents": alias("runtime.events"),

  // ── desktop-local: the Mac itself ──────────────────────────────────────────────────────────────────────────
  "agentToolsLocal.remove": mac("agent tools are installed on the Mac"),
  "agentToolsLocal.setAuto": mac("agent tools are installed on the Mac"),
  "agentToolsLocal.status": mac("agent tools are installed on the Mac"),
  "agentToolsLocal.update": mac("agent tools are installed on the Mac"),
  "debug.openUserDataFolder": mac("opens a Finder folder"),
  "external.copyPath": mac("a Mac path"),
  "external.openExternal": client("external.openExternal"),
  "external.openFileInEditor": mac("opens a Mac editor"),
  "external.openInApp": mac("opens a Mac application"),
  "external.openInFinder": mac("opens Finder"),
  "finder.driveConnect": mac("Gora Drive mounts on the Mac"),
  "finder.driveDisconnect": mac("Gora Drive mounts on the Mac"),
  "finder.driveOpen": mac("Gora Drive mounts on the Mac"),
  "finder.driveStatus": mac("Gora Drive mounts on the Mac"),
  "finder.loginItem": mac("a Mac login item"),
  "finder.setLoginItem": mac("a Mac login item"),
  "finder.privateMount": mac("the private volume mounts on the Mac"),
  "finder.privateResume": mac("the private volume mounts on the Mac"),
  "finder.privateReveal": mac("the private volume mounts on the Mac"),
  "finder.privateStatus": mac("the private volume mounts on the Mac"),
  "finder.privateUnmount": mac("the private volume mounts on the Mac"),
  "macExecutorLocal.filesSelfTest": mac("the Mac executor"),
  "macExecutorLocal.pauseForVault": mac("the Mac executor"),
  "macExecutorLocal.resumeAfterVault": mac("the Mac executor"),
  "macExecutorLocal.setStanding": mac("the Mac executor"),
  "macExecutorLocal.status": mac("the Mac executor"),
  "previewHost.agentEvents": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.attach": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.captureGate": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.clear": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.clearData": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.counts": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.detach": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.entries": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.events": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.openDevTools": mac("devtools of the preview webview"),
  "previewHost.reload": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.screenshot": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.setFeed": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.setProxy": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.setViewport": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.snap": later("the preview host is an Electron webview; web uses an iframe", 3),
  "previewHost.snapOne": later("the preview host is an Electron webview; web uses an iframe", 3),
  "projects.getLaunchDirectory": mac("the directory the Mac app was launched from"),

  // ── split without a server half: the Mac half is a native dialog or a file transfer ──────────────────────────
  "claude.startMcpOAuth": later("the OAuth callback comes back to the Mac; web needs the server relay", 2),
  "diary.markdownExport": client("diary.markdownExport"),
  "diary.markdownImport": client("diary.markdownImport"),
  "fileManager.download": mac("the tray's download goes through window.goraFiles (src/web/files), a browser download"),
  "fileManager.pickUploads": mac("the tray picks with <input type=file> through window.goraFiles (src/web/files)"),
  "fileManager.upload": client("fileManager.upload"),
  "fileManager.uploadProgress": client("fileManager.uploadProgress"),
  "macMirror.approve": mac("copies from the Mac disk"),
  "macMirror.scan": mac("scans the Mac disk"),
  "projects.importFromMac": mac("imports a Mac folder"),
  "projects.importProgress": mac("imports a Mac folder"),
  "projects.openFolder": client("projects.openFolder"),
  "projects.pickCloneDestination": client("projects.pickCloneDestination"),
  "providerConnect.openUrl": client("providerConnect.openUrl"),
  "studio.uploadAudioInput": client("studio.uploadAudioInput"),
}

/** Route classes of the manifest that this table has to cover (everything the server does not publish). */
export const WEB_TABLE_CLASSES: readonly RouteClass[] = ["desktop-local", "split"]
