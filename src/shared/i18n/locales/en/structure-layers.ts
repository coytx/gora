import type { Messages } from "../../index"
import type { structureLayers as source } from "../ru/structure-layers"

export const structureLayers: Messages<typeof source> = {
  layers: {
    label: "Blueprint layers",
    server: "Server",
    interface: "Interface",
    links: "Links",
    mode: { screens: "Mockups", layout: "Layout", links: "Links" },
    askPrompt: "Describe the interface of this project: find the client app and its screens in the code, then write the brand, screens and journeys into .gora/design with the design tool, and do not approve them yourself.",
    modeLabel: "Layer views",
    rail: "Blueprint sections",
    views: "Views",
    more: "More",
    showPanel: "Show panel",
    hidePanel: "Hide panel",
    showRail: "Show sections",
    hideRail: "Hide sections",
    note: { deviations: "deviations: {count}", todo: "not started yet", screens: "screens: {count}", links: "links: {count}" },
    stage: {
      label: "Interface stages",
      brand: "Brand",
      screens: "Screens",
      layout: "Layout",
      approved: "approved",
      proposed: "awaiting approval",
      changed: "changed",
      progress: "{built}/{total}",
    },
    empty: {
      interfaceTitle: "No interface yet",
      interfaceHint: "It appears once a client app is found in the code or the orchestrator creates design files in .gora/design. You can ask the agent to describe the interface.",
      linksTitle: "No links yet",
      linksHint: "Links appear once screens are bound to server requests: screen, request, data.",
      askAgent: "Ask the agent to describe the interface",
    },
    info: {
      title: "Blueprint layers",
      server: "Server: the requests, tables, services and processes of the backend.",
      interface: "Interface: the brand, screens and layout of the client app.",
      links: "Links: which screen calls which request and which data it touches.",
    },
  },
}
