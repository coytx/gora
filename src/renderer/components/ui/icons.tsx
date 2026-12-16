"use client"

import { LucideProps } from "../../icons/gora"
import * as React from "react"
import { SnakeAnim } from "./snake"
import * as GoraIcons from "../../icons/gora"
import type { LucideIcon } from "lucide-react"

// Preserve the legacy 16px default and SVG/ref contract while sharing Gora's drawings.
function legacyGlyph(Icon: LucideIcon): LucideIcon {
  return React.forwardRef<SVGSVGElement, LucideProps>(function LegacyGoraGlyph({ size = 16, ...props }, ref) {
    return <Icon ref={ref} size={size} {...props} />
  })
}

type IconProps = React.SVGProps<SVGSVGElement> & { className?: string }

export function AnthropicLogoIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 92.2 65"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <use
        href="/anthropic-logo.svg#Layer_1"
        xlinkHref="/anthropic-logo.svg#Layer_1"
      />
    </svg>
  )
}

export function IconGap(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M2.5 4.75C1.80964 4.75 1.25 4.19036 1.25 3.5V1H2.75V3.25H13.25V1H14.75V3.5C14.75 4.19036 14.1904 4.75 13.5 4.75H2.5ZM3 7.25H13V8.75H3V7.25ZM13.25 15V12.75H2.75V15H1.25V12.5C1.25 11.8096 1.80964 11.25 2.5 11.25H13.5C14.1904 11.25 14.75 11.8096 14.75 12.5V15H13.25Z" />
    </svg>
  )
}

export const IconDoubleChevronRight = legacyGlyph(GoraIcons.ChevronsRight)

export const IconArrowRight = legacyGlyph(GoraIcons.ArrowRight)

export const IconDoubleChevronLeft = legacyGlyph(GoraIcons.ChevronsLeft)

/** @deprecated Use IconDoubleChevronRight instead */
export const IconCloseSidebarRight = legacyGlyph(GoraIcons.PanelRightClose)

export const IconOpenSidebarRight = legacyGlyph(GoraIcons.PanelRightOpen)

export const IconForcePush = legacyGlyph(GoraIcons.GitForcePush)

export const IconFetch = legacyGlyph(GoraIcons.GitFetch)

export const DiffIcon = legacyGlyph(GoraIcons.FileDiff)

export const ClockIcon = legacyGlyph(GoraIcons.Clock)

export const GitBranchFilledIcon = legacyGlyph(GoraIcons.GitBranch)

export const FolderFilledIcon = legacyGlyph(GoraIcons.Folder)

export const GitPullRequestFilledIcon = legacyGlyph(GoraIcons.GitPullRequest)

export const IconChatBubble = legacyGlyph(GoraIcons.MessageSquare)

export const CopyCodeIcon = legacyGlyph(GoraIcons.Copy)

export const GitApplyIcon = legacyGlyph(GoraIcons.GitMerge)

export const CopyPatchIcon = legacyGlyph(GoraIcons.Clipboard)

// Plan badges icons
export const PlanFreeIcon = legacyGlyph(GoraIcons.CircleCheck)

export const PlanNearingIcon = legacyGlyph(GoraIcons.Activity)

export const CaretRightIcon = legacyGlyph(GoraIcons.ChevronRight)

export function IconTextAlignLeft(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M4.46967 9.09099L5 9.62132L6.06066 8.56066L5.53033 8.03033L3.56063 6.06063H10.125C11.989 6.06063 13.5 7.57167 13.5 9.43563C13.5 11.2996 11.989 12.8106 10.125 12.8106H4.5H3.75V14.3106H4.5H10.125C12.8174 14.3106 15 12.128 15 9.43563C15 6.74324 12.8174 4.56063 10.125 4.56063H3.56069L5.53033 2.59099L6.06066 2.06066L5 1L4.46967 1.53033L1.21967 4.78033C0.926777 5.07322 0.926777 5.5481 1.21967 5.84099L4.46967 9.09099Z" />
    </svg>
  )
}

export function IconTextAlignCenter(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M1.75 2H1V3.5H1.75H14.25H15V2H14.25H1.75ZM1 7H1.75H9.25H10V8.5H9.25H1.75H1V7ZM1 12H1.75H11.25H12V13.5H11.25H1.75H1V12Z" />
    </svg>
  )
}

export function IconTextAlignJustify(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M1.75 2H1V3.5H1.75H14.25H15V2H14.25H1.75ZM3.5 7.25H4.25H11.75H12.5V8.75H11.75H4.25H3.5V7.25ZM2.5 12.5H3.25H12.75H13.5V14H12.75H3.25H2.5V12.5Z" />
    </svg>
  )
}

export function IconTextAlignRight(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M1.75 2H1V3.5H1.75H14.25H15V2H14.25H1.75ZM6 7.25H6.75H14.25H15V8.75H14.25H6.75H6V7.25ZM4 12.5H4.75H14.25H15V14H14.25H4.75H4V12.5Z" />
    </svg>
  )
}

export function IconItalic(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M4.25 1H5H13.75H14.5V2.5H13.75H10.5475L7.02746 13.5H11H11.75V15H11H2.25H1.5V13.5H2.25H5.45254L8.97254 2.5H5H4.25V1Z" />
    </svg>
  )
}

export function IconUnderline(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M13.75 14.7504H2.25V13.2504H13.75V14.7504ZM5.25 8.00037C5.25009 8.8024 5.54638 9.4272 6.00977 9.85583C6.47885 10.2896 7.16404 10.5629 8 10.5629C8.83596 10.5629 9.52115 10.2896 9.99023 9.85583C10.4536 9.4272 10.7499 8.8024 10.75 8.00037V1.00037H12.25V8.00037C12.2499 9.19792 11.7961 10.2299 11.0098 10.9574C10.2289 11.6796 9.16375 12.0629 8 12.0629C6.83625 12.0629 5.77113 11.6796 4.99023 10.9574C4.20387 10.2299 3.75009 9.19792 3.75 8.00037V1.00037H5.25V8.00037Z" />
    </svg>
  )
}

export function IconStrikethrough(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M15 14.5H1V9.5H15V14.5ZM2.5 13H13.5V11H2.5V13ZM15 8.5H1V4.5H15V8.5ZM2.5 7H13.5V6H2.5V7ZM15 3.5H1V2H15V3.5Z" />
    </svg>
  )
}

export function IconUppercase(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M11.2002 9.25C11.2002 7.48269 9.76731 6.0498 8 6.0498C6.23269 6.0498 4.7998 7.48269 4.7998 9.25C4.7998 11.0173 6.23269 12.4502 8 12.4502V14.25C5.23858 14.25 3 12.0114 3 9.25C3 6.48858 5.23858 4.25 8 4.25C10.7614 4.25 13 6.48858 13 9.25C13 12.0114 10.7614 14.25 8 14.25V12.4502C9.76731 12.4502 11.2002 11.0173 11.2002 9.25Z" />
      <path d="M3 1.25H13V2.75H3V1.25Z" />
    </svg>
  )
}

export function IconDirectionRow(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M3.46975 11.7803L4.00008 12.3106L5.06074 11.25L4.53041 10.7196L2.56076 8.75H13.4393L11.4697 10.7197L10.9393 11.25L12 12.3107L12.5303 11.7803L15.6036 8.70711C15.9941 8.31658 15.9941 7.68342 15.6036 7.29289L12.5303 4.21967L12 3.68934L10.9393 4.75L11.4697 5.28033L13.4393 7.25H2.56072L4.53042 5.28031L5.06075 4.74998L4.00009 3.68932L3.46975 4.21965L0.396531 7.29287C0.00600663 7.68339 0.00600657 8.31656 0.396531 8.70708L3.46975 11.7803Z" />
    </svg>
  )
}

export function IconDirectionColumn(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M4.21968 3.46975L3.68935 4.00008L4.75001 5.06074L5.28034 4.53041L7.24999 2.56076L7.24999 13.4393L5.28031 11.4697L4.74998 10.9393L3.68932 12L4.21965 12.5303L7.29288 15.6036C7.6834 15.9941 8.31657 15.9941 8.70709 15.6036L11.7803 12.5303L12.3106 12L11.25 10.9393L10.7197 11.4697L8.74999 13.4393L8.74999 2.56072L10.7197 4.53041L11.25 5.06075L12.3107 4.00009L11.7803 3.46975L8.70712 0.396531C8.31659 0.00600645 7.68343 0.00600637 7.2929 0.396531L4.21968 3.46975Z" />
    </svg>
  )
}

export function IconMarginX(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14 1V15H12.5V1H14ZM5.00488 5.89746C5.05621 5.39333 5.48232 5 6 5H10L10.1025 5.00488C10.573 5.05278 10.9472 5.42703 10.9951 5.89746L11 6V10L10.9951 10.1025C10.9472 10.573 10.573 10.9472 10.1025 10.9951L10 11H6C5.48232 11 5.05621 10.6067 5.00488 10.1025L5 10V6L5.00488 5.89746ZM9.5 9.5V6.5H6.5L6.5 9.5H9.5ZM3.5 1L3.5 15H2L2 1H3.5Z" />
    </svg>
  )
}

export function IconMarginY(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M15 14H1V12.5H15V14ZM10.1025 5.00488C10.6067 5.05621 11 5.48232 11 6V10L10.9951 10.1025C10.9472 10.573 10.573 10.9472 10.1025 10.9951L10 11H6L5.89746 10.9951C5.42703 10.9472 5.05278 10.573 5.00488 10.1025L5 10V6C5 5.48232 5.39333 5.05621 5.89746 5.00488L6 5H10L10.1025 5.00488ZM6.5 9.5H9.5V6.5H6.5V9.5ZM15 3.5H1V2H15V3.5Z" />
    </svg>
  )
}

export function IconPaddingX(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14.9951 14.1025C14.9438 14.6067 14.5177 15 14 15H2L1.89746 14.9951C1.42703 14.9472 1.05278 14.573 1.00488 14.1025L1 14V2L1.00488 1.89746C1.05278 1.42703 1.42703 1.05278 1.89746 1.00488L2 1H14C14.5177 1 14.9438 1.39333 14.9951 1.89746L15 2V14L14.9951 14.1025ZM2.5 2.5V13.5H13.5V2.5H2.5ZM4.2666 12.375V3.625H5.66699V12.375H4.2666ZM10.333 12.375V3.625H11.7334V12.375H10.333Z" />
    </svg>
  )
}

export function IconPaddingY(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14.1025 1.00488C14.6067 1.05621 15 1.48232 15 2V14L14.9951 14.1025C14.9472 14.573 14.573 14.9472 14.1025 14.9951L14 15H2L1.89746 14.9951C1.42703 14.9472 1.05278 14.573 1.00488 14.1025L1 14V2C1 1.48232 1.39333 1.05621 1.89746 1.00488L2 1H14L14.1025 1.00488ZM2.5 13.5H13.5V2.5H2.5V13.5ZM12.375 11.7334H3.625V10.333H12.375V11.7334ZM12.375 5.66699H3.625V4.2666H12.375V5.66699Z" />
    </svg>
  )
}

export const IconExpand = legacyGlyph(GoraIcons.Maximize2)

export const IconLock = legacyGlyph(GoraIcons.Lock)

export function IconTextStrikethrough(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M8.00001 0.583374C6.15186 0.583374 4.89601 1.20742 4.10921 2.08165C3.34402 2.93186 3.08334 3.95168 3.08334 4.66671C3.08334 5.30246 3.25446 5.98764 3.73035 6.62516C3.82673 6.75427 3.934 6.8793 4.05254 7H1.75H1V8.5H1.75H14.25H15V7H14.25H7.01815L6.51769 6.8024C5.6688 6.46724 5.19511 6.07985 4.93239 5.72789C4.67477 5.38278 4.58334 5.0232 4.58334 4.66671C4.58334 4.27063 4.73934 3.62378 5.22415 3.0851C5.68734 2.57044 6.51483 2.08337 8.00001 2.08337C9.99003 2.08337 10.8295 2.95573 11.1785 3.6895L11.5006 4.36679L12.8552 3.72252L12.5331 3.04522C11.9243 1.76535 10.5425 0.583374 8.00001 0.583374ZM12.9167 11.25V10.5H11.4167V11.25C11.4167 11.6491 11.2587 12.3206 10.7686 12.8815C10.302 13.4155 9.47586 13.9167 8.00001 13.9167C6.13953 13.9167 5.27285 13.0402 4.87848 12.3L4.52584 11.638L3.20199 12.3433L3.55464 13.0053C4.18889 14.1958 5.54264 15.4167 8.00001 15.4167C9.85749 15.4167 11.1147 14.7652 11.8981 13.8685C12.658 12.9988 12.9167 11.9621 12.9167 11.25Z" />
    </svg>
  )
}

export function IconTextOverline(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M11.2002 9.25C11.2002 7.48269 9.76731 6.0498 8 6.0498C6.23269 6.0498 4.7998 7.48269 4.7998 9.25C4.7998 11.0173 6.23269 12.4502 8 12.4502V14.25C5.23858 14.25 3 12.0114 3 9.25C3 6.48858 5.23858 4.25 8 4.25C10.7614 4.25 13 6.48858 13 9.25C13 12.0114 10.7614 14.25 8 14.25V12.4502C9.76731 12.4502 11.2002 11.0173 11.2002 9.25Z" />
      <path d="M3 1.25H13V2.75H3V1.25Z" />
    </svg>
  )
}

export function IconTextStriked(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M8.00371 14.804C5.07771 14.804 3.23471 12.068 3.23471 7.774C3.23471 3.442 5.07771 0.706 8.00371 0.706C10.9297 0.706 12.7727 3.442 12.7727 7.774C12.7727 12.068 10.9297 14.804 8.00371 14.804ZM4.88771 7.774C4.88771 9.047 5.05871 10.149 5.40071 11.023L9.80871 3.1C9.31471 2.568 8.70671 2.264 8.00371 2.264C6.10371 2.264 4.88771 4.392 4.88771 7.774ZM6.17971 12.41C6.67371 12.942 7.30071 13.246 8.00371 13.246C9.90371 13.246 11.1197 11.118 11.1197 7.774C11.1197 6.463 10.9297 5.323 10.5877 4.43L6.17971 12.41Z" />
    </svg>
  )
}

export function IconTextJustifySpaced(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M1 2H1.75H14.25H15V3.5H14.25H1.75H1V2ZM1 12.5H1.75H14.25H15V14H14.25H1.75H1V12.5ZM1.75 7.25H1V8.75H1.75H14.25H15V7.25H14.25H1.75Z" />
    </svg>
  )
}

export function IconAlignStretch(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M1 1V15H2.5V1H1ZM11.9951 9.89746C11.9438 9.39333 11.5177 9 11 9H5C4.48232 9 4.05621 9.39333 4.00488 9.89746L4 10V13L4.00488 13.1025C4.05621 13.6067 4.48232 14 5 14H11C11.5177 14 11.9438 13.6067 11.9951 13.1025L12 13V10L11.9951 9.89746ZM11.9951 2.89746C11.9438 2.39333 11.5177 2 11 2H5C4.48232 2 4.05621 2.39333 4.00488 2.89746L4 3V6L4.00488 6.10254C4.05621 6.60667 4.48232 7 5 7L11 7C11.5177 7 11.9438 6.60667 11.9951 6.10254L12 6V3L11.9951 2.89746ZM5.5 12.5V10.5H10.5V12.5H5.5ZM5.5 5.5V3.5H10.5V5.5H5.5ZM13.5 1V15H15V1H13.5Z" />
    </svg>
  )
}

export function IconAlignStart(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M5.25488 2.89746C5.30621 2.39333 5.73232 2 6.25 2H13.25L13.3525 2.00488C13.823 2.05278 14.1972 2.42703 14.2451 2.89746L14.25 3V6L14.2451 6.10254C14.1972 6.57297 13.823 6.94722 13.3525 6.99512L13.25 7L6.25 7C5.73232 7 5.30621 6.60667 5.25488 6.10254L5.25 6L5.25 3L5.25488 2.89746ZM12.75 5.5V3.5H6.75V5.5H12.75ZM5.25488 9.89746C5.30621 9.39333 5.73232 9 6.25 9H9.25L9.35254 9.00488C9.82297 9.05278 10.1972 9.42703 10.2451 9.89746L10.25 10V13L10.2451 13.1025C10.1972 13.573 9.82297 13.9472 9.35254 13.9951L9.25 14H6.25C5.73232 14 5.30621 13.6067 5.25488 13.1025L5.25 13V10L5.25488 9.89746ZM8.75 12.5V10.5H6.75V12.5H8.75ZM3.75 1L3.75 15H2.25L2.25 1H3.75Z" />
    </svg>
  )
}

export function IconAlignCenter(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M2.50488 2.89746C2.55621 2.39333 2.98232 2 3.5 2H7.75V0H9.25V2H13.5L13.6025 2.00488C14.073 2.05278 14.4472 2.42703 14.4951 2.89746L14.5 3V6L14.4951 6.10254C14.4472 6.57297 14.073 6.94722 13.6025 6.99512L13.5 7H9.25V9H11.5C12.0177 9 12.4438 9.39333 12.4951 9.89746L12.5 10V13L12.4951 13.1025C12.4438 13.6067 12.0177 14 11.5 14H9.25V16H7.75V14H5.5C4.98232 14 4.55621 13.6067 4.50488 13.1025L4.5 13V10L4.50488 9.89746C4.55621 9.39333 4.98232 9 5.5 9H7.75L7.75 7H3.5C2.98232 7 2.55621 6.60667 2.50488 6.10254L2.5 6L2.5 3L2.50488 2.89746ZM13 5.5V3.5H4V5.5H13ZM11 12.5V10.5H6V12.5H11Z" />
    </svg>
  )
}

export function IconAlignEnd(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M11.7451 2.89746C11.6938 2.39333 11.2677 2 10.75 2H3.75L3.64746 2.00488C3.17703 2.05278 2.80278 2.42703 2.75488 2.89746L2.75 3V6L2.75488 6.10254C2.80278 6.57297 3.17703 6.94722 3.64746 6.99512L3.75 7L10.75 7C11.2677 7 11.6938 6.60667 11.7451 6.10254L11.75 6V3L11.7451 2.89746ZM4.25 5.5V3.5H10.25V5.5H4.25ZM11.7451 9.89746C11.6938 9.39333 11.2677 9 10.75 9H7.75L7.64746 9.00488C7.17703 9.05278 6.80278 9.42703 6.75488 9.89746L6.75 10V13L6.75488 13.1025C6.80278 13.573 7.17703 13.9472 7.64746 13.9951L7.75 14H10.75C11.2677 14 11.6938 13.6067 11.7451 13.1025L11.75 13V10L11.7451 9.89746ZM8.25 12.5V10.5H10.25V12.5H8.25ZM13.25 1V15H14.75V1H13.25Z" />
    </svg>
  )
}

export const UnarchiveIcon = legacyGlyph(GoraIcons.Unarchive)

// Text alignment icons (5 options)
export const IconTextUndo = legacyGlyph(GoraIcons.Undo2)

export function IconTextAlignLeftNew(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M1.75 2H1V3.5H1.75H14.25H15V2H14.25H1.75ZM1 7H1.75H9.25H10V8.5H9.25H1.75H1V7ZM1 12H1.75H11.25H12V13.5H11.25H1.75H1V12Z"
      />
    </svg>
  )
}

export function IconTextAlignCenterNew(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M1.75 2H1V3.5H1.75H14.25H15V2H14.25H1.75ZM3.5 7.25H4.25H11.75H12.5V8.75H11.75H4.25H3.5V7.25ZM2.5 12.5H3.25H12.75H13.5V14H12.75H3.25H2.5V12.5Z"
      />
    </svg>
  )
}

export function IconTextAlignRightNew(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M1.75 2H1V3.5H1.75H14.25H15V2H14.25H1.75ZM6 7.25H6.75H14.25H15V8.75H14.25H6.75H6V7.25ZM4 12.5H4.75H14.25H15V14H14.25H4.75H4V12.5Z"
      />
    </svg>
  )
}

export function IconTextJustifyNew(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M1 2H1.75H14.25H15V3.5H14.25H1.75H1V2ZM1 12.5H1.75H14.25H15V14H14.25H1.75H1V12.5ZM1.75 7.25H1V8.75H1.75H14.25H15V7.25H14.25H1.75Z"
      />
    </svg>
  )
}

// Decoration icons (5 options)
export function IconItalicNew(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M4.25 1H5H13.75H14.5V2.5H13.75H10.5475L7.02746 13.5H11H11.75V15H11H2.25H1.5V13.5H2.25H5.45254L8.97254 2.5H5H4.25V1Z"
      />
    </svg>
  )
}

export function IconStrikethroughNew(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M8.00001 0.583374C6.15186 0.583374 4.89601 1.20742 4.10921 2.08165C3.34402 2.93186 3.08334 3.95168 3.08334 4.66671C3.08334 5.30246 3.25446 5.98764 3.73035 6.62516C3.82673 6.75427 3.934 6.8793 4.05254 7H1.75H1V8.5H1.75H14.25H15V7H14.25H7.01815L6.51769 6.8024C5.6688 6.46724 5.19511 6.07985 4.93239 5.72789C4.67477 5.38278 4.58334 5.0232 4.58334 4.66671C4.58334 4.27063 4.73934 3.62378 5.22415 3.0851C5.68734 2.57044 6.51483 2.08337 8.00001 2.08337C9.99003 2.08337 10.8295 2.95573 11.1785 3.6895L11.5006 4.36679L12.8552 3.72252L12.5331 3.04522C11.9243 1.76535 10.5425 0.583374 8.00001 0.583374ZM12.9167 11.25V10.5H11.4167V11.25C11.4167 11.6491 11.2587 12.3206 10.7686 12.8815C10.302 13.4155 9.47586 13.9167 8.00001 13.9167C6.13953 13.9167 5.27285 13.0402 4.87848 12.3L4.52584 11.638L3.20199 12.3433L3.55464 13.0053C4.18889 14.1958 5.54264 15.4167 8.00001 15.4167C9.85749 15.4167 11.1147 14.7652 11.8981 13.8685C12.658 12.9988 12.9167 11.9621 12.9167 11.25Z"
      />
    </svg>
  )
}

export function IconUnderlineNew(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M13.75 14.7504H2.25V13.2504H13.75V14.7504ZM5.25 8.00037C5.25009 8.8024 5.54638 9.4272 6.00977 9.85583C6.47885 10.2896 7.16404 10.5629 8 10.5629C8.83596 10.5629 9.52115 10.2896 9.99023 9.85583C10.4536 9.4272 10.7499 8.8024 10.75 8.00037V1.00037H12.25V8.00037C12.2499 9.19792 11.7961 10.2299 11.0098 10.9574C10.2289 11.6796 9.16375 12.0629 8 12.0629C6.83625 12.0629 5.77113 11.6796 4.99023 10.9574C4.20387 10.2299 3.75009 9.19792 3.75 8.00037V1.00037H5.25V8.00037Z" />
    </svg>
  )
}

export function IconOverlineNew(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M11.2002 9.25C11.2002 7.48269 9.76731 6.0498 8 6.0498C6.23269 6.0498 4.7998 7.48269 4.7998 9.25C4.7998 11.0173 6.23269 12.4502 8 12.4502V14.25C5.23858 14.25 3 12.0114 3 9.25C3 6.48858 5.23858 4.25 8 4.25C10.7614 4.25 13 6.48858 13 9.25C13 12.0114 10.7614 14.25 8 14.25V12.4502C9.76731 12.4502 11.2002 11.0173 11.2002 9.25Z" />
      <path d="M3 1.25H13V2.75H3V1.25Z" />
    </svg>
  )
}

export function IconTextNone(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M8.00371 14.804C5.07771 14.804 3.23471 12.068 3.23471 7.774C3.23471 3.442 5.07771 0.706 8.00371 0.706C10.9297 0.706 12.7727 3.442 12.7727 7.774C12.7727 12.068 10.9297 14.804 8.00371 14.804ZM4.88771 7.774C4.88771 9.047 5.05871 10.149 5.40071 11.023L9.80871 3.1C9.31471 2.568 8.70671 2.264 8.00371 2.264C6.10371 2.264 4.88771 4.392 4.88771 7.774ZM6.17971 12.41C6.67371 12.942 7.30071 13.246 8.00371 13.246C9.90371 13.246 11.1197 11.118 11.1197 7.774C11.1197 6.463 10.9297 5.323 10.5877 4.43L6.17971 12.41Z" />
    </svg>
  )
}

export function IconColorDefault(props: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" {...props}>
      <g clipPath="url(#clip0_11223_26136)">
        <rect
          x="0.75"
          y="0.75"
          width="14.5"
          height="14.5"
          rx="3.25"
          stroke="currentColor"
          strokeWidth="1.5"
        ></rect>
        <path
          opacity="0.33"
          d="M3 15L1.5 14.5L1 13H3V15ZM7 15H5V13H7V15ZM11 15H9V13H11V15ZM14.5 14.5L13 15V13H15L14.5 14.5ZM5 13H3V11H5V13ZM9 13H7V11H9V13ZM13 13H11V11H13V13ZM3 11H1V9H3V11ZM7 11H5V9H7V11ZM11 11H9V9H11V11ZM15 11H13V9H15V11ZM5 9H3V7H5V9ZM9 9H7V7H9V9ZM13 9H11V7H13V9ZM3 7H1V5H3V7ZM7 7H5V5H7V7ZM11 7H9V5H11V7ZM15 7H13V5H15V7ZM5 5H3V3H5V5ZM9 5H7V3H9V5ZM13 5H11V3H13V5ZM3 3H1L1.5 1.5L3 1V3ZM7 3H5V1H7V3ZM11 3H9V1H11V3ZM14.5 1.5L15 3H13V1L14.5 1.5Z"
          fill="currentColor"
        ></path>
      </g>
      <defs>
        <clipPath id="clip0_11223_26136">
          <rect width="16" height="16" fill="white"></rect>
        </clipPath>
      </defs>
    </svg>
  )
}

export function IconBorderWidth(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M15 14.5H1V9.5H15V14.5ZM2.5 13H13.5V11H2.5V13ZM15 8.5H1V4.5H15V8.5ZM2.5 7H13.5V6H2.5V7ZM15 3.5H1V2H15V3.5Z" />
    </svg>
  )
}

export function IconExpandBorder(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M1 5.25V6H2.5V5.25V2.5H5.25H6V1H5.25H2C1.44772 1 1 1.44772 1 2V5.25ZM5.25 14.9994H6V13.4994H5.25H2.5V10.7494V9.99939H1V10.7494V13.9994C1 14.5517 1.44772 14.9994 2 14.9994H5.25ZM15 10V10.75V14C15 14.5523 14.5523 15 14 15H10.75H10V13.5H10.75H13.5V10.75V10H15ZM10.75 1H10V2.5H10.75H13.5V5.25V6H15V5.25V2C15 1.44772 14.5523 1 14 1H10.75Z"
      />
    </svg>
  )
}

// Margin icons for individual sides
export function IconMarginTop(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M10.1025 5.00488C10.6067 5.05621 11 5.48232 11 6V10L10.9951 10.1025C10.9472 10.573 10.573 10.9472 10.1025 10.9951L10 11H6L5.89746 10.9951C5.42703 10.9472 5.05278 10.573 5.00488 10.1025L5 10V6C5 5.48232 5.39333 5.05621 5.89746 5.00488L6 5H10L10.1025 5.00488ZM6.5 9.5H9.5V6.5H6.5V9.5ZM15 3.5H1V2H15V3.5Z" />
    </svg>
  )
}

export function IconMarginBottom(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M15 14H1V12.5H15V14ZM10.1025 5.00488C10.6067 5.05621 11 5.48232 11 6V10L10.9951 10.1025C10.9472 10.573 10.573 10.9472 10.1025 10.9951L10 11H6L5.89746 10.9951C5.42703 10.9472 5.05278 10.573 5.00488 10.1025L5 10V6C5 5.48232 5.39333 5.05621 5.89746 5.00488L6 5H10L10.1025 5.00488ZM6.5 9.5H9.5V6.5H6.5V9.5Z" />
    </svg>
  )
}

export function IconMarginLeft(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M5.00488 5.89746C5.05621 5.39333 5.48232 5 6 5H10L10.1025 5.00488C10.573 5.05278 10.9472 5.42703 10.9951 5.89746L11 6V10L10.9951 10.1025C10.9472 10.573 10.573 10.9472 10.1025 10.9951L10 11H6C5.48232 11 5.05621 10.6067 5.00488 10.1025L5 10V6L5.00488 5.89746ZM9.5 9.5V6.5H6.5L6.5 9.5H9.5ZM3.5 1L3.5 15H2L2 1H3.5Z" />
    </svg>
  )
}

export function IconMarginRight(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14 1V15H12.5V1H14ZM5.00488 5.89746C5.05621 5.39333 5.48232 5 6 5H10L10.1025 5.00488C10.573 5.05278 10.9472 5.42703 10.9951 5.89746L11 6V10L10.9951 10.1025C10.9472 10.573 10.573 10.9472 10.1025 10.9951L10 11H6C5.48232 11 5.05621 10.6067 5.00488 10.1025L5 10L5 6L5.00488 5.89746ZM9.5 9.5V6.5H6.5V9.5H9.5Z" />
    </svg>
  )
}

// Spacing X/Y icons for grouped controls
export function IconSpacingX(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14.9951 14.1025C14.9438 14.6067 14.5177 15 14 15H2L1.89746 14.9951C1.42703 14.9472 1.05278 14.573 1.00488 14.1025L1 14V2L1.00488 1.89746C1.05278 1.42703 1.42703 1.05278 1.89746 1.00488L2 1H14C14.5177 1 14.9438 1.39333 14.9951 1.89746L15 2V14L14.9951 14.1025ZM2.5 2.5V13.5H13.5V2.5H2.5ZM4.2666 12.375V3.625H5.66699V12.375H4.2666ZM10.333 12.375V3.625H11.7334V12.375H10.333Z" />
    </svg>
  )
}

export function IconSpacingY(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14.1025 1.00488C14.6067 1.05621 15 1.48232 15 2V14L14.9951 14.1025C14.9472 14.573 14.573 14.9472 14.1025 14.9951L14 15H2L1.89746 14.9951C1.42703 14.9472 1.05278 14.573 1.00488 14.1025L1 14V2C1 1.48232 1.39333 1.05621 1.89746 1.00488L2 1H14L14.1025 1.00488ZM2.5 13.5H13.5V2.5H2.5V13.5ZM12.375 11.7334H3.625V10.333H12.375V11.7334ZM12.375 5.66699H3.625V4.2666H12.375V5.66699Z" />
    </svg>
  )
}

// Padding icons for individual sides
export function IconPaddingTop(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14.1025 1.00488C14.6067 1.05621 15 1.48232 15 2V14L14.9951 14.1025C14.9472 14.573 14.573 14.9472 14.1025 14.9951L14 15H2L1.89746 14.9951C1.42703 14.9472 1.05278 14.573 1.00488 14.1025L1 14V2C1 1.48232 1.39333 1.05621 1.89746 1.00488L2 1H14L14.1025 1.00488ZM2.5 13.5H13.5V2.5H2.5V13.5ZM12.375 5.66699H3.625V4.2666H12.375V5.66699Z" />
    </svg>
  )
}

export function IconPaddingBottom(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14.1025 1.00488C14.6067 1.05621 15 1.48232 15 2V14L14.9951 14.1025C14.9472 14.573 14.573 14.9472 14.1025 14.9951L14 15H2L1.89746 14.9951C1.42703 14.9472 1.05278 14.573 1.00488 14.1025L1 14V2C1 1.48232 1.39333 1.05621 1.89746 1.00488L2 1H14L14.1025 1.00488ZM2.5 13.5H13.5V2.5H2.5V13.5ZM12.375 11.7334H3.625V10.333H12.375V11.7334Z" />
    </svg>
  )
}

export function IconPaddingLeft(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14.9951 14.1025C14.9438 14.6067 14.5177 15 14 15H2L1.89746 14.9951C1.42703 14.9472 1.05278 14.573 1.00488 14.1025L1 14V2L1.00488 1.89746C1.05278 1.42703 1.42703 1.05278 1.89746 1.00488L2 1H14C14.5177 1 14.9438 1.39333 14.9951 1.89746L15 2V14L14.9951 14.1025ZM2.5 2.5V13.5H13.5V2.5H2.5ZM4.2666 12.375V3.625H5.66699V12.375H4.2666Z" />
    </svg>
  )
}

export function IconPaddingRight(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M14.9951 14.1025C14.9438 14.6067 14.5177 15 14 15H2L1.89746 14.9951C1.42703 14.9472 1.05278 14.573 1.00488 14.1025L1 14V2L1.00488 1.89746C1.05278 1.42703 1.42703 1.05278 1.89746 1.00488L2 1H14C14.5177 1 14.9438 1.39333 14.9951 1.89746L15 2V14L14.9951 14.1025ZM2.5 2.5V13.5H13.5V2.5H2.5ZM10.333 12.375V3.625H11.7334V12.375H10.333Z" />
    </svg>
  )
}

export function IconExpandAll(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M6 1V1.75V5C6 5.55229 5.55228 6 5 6H1.75H1V4.5H1.75H4.5V1.75V1H6ZM14.25 6H15V4.5H14.25H11.5V1.75V1H10V1.75V5C10 5.55228 10.4477 6 11 6H14.25ZM10 14.25V15H11.5V14.25V11.5H14.29H15.04V10H14.29H11C10.4477 10 10 10.4477 10 11V14.25ZM1.75 10H1V11.5H1.75H4.5V14.25V15H6V14.25V11C6 10.4477 5.55229 10 5 10H1.75Z"
      />
    </svg>
  )
}

// Border width icons for individual sides
export function IconBorderWidthTop(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M3.60938 13.25H4.00977V14.75H2.10938V13H3.60938V13.25ZM7.46094 14.75H5.16016V13.25H7.46094V14.75ZM10.9121 14.75H8.61133V13.25H10.9121V14.75ZM13.9619 14.75H12.0615V13.25H12.4619V13H13.9619V14.75ZM3.60938 12H2.10938V10H3.60938V12ZM13.9629 12H12.4629V10H13.9629V12ZM3.60938 9H2.10938V7H3.60938V9ZM13.9629 9H12.4629V7H13.9629V9ZM15 6H1V2H15V6ZM2.5 4.5H13.5V3.5H2.5V4.5Z" />
    </svg>
  )
}

export function IconBorderWidthBottom(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M3.60938 3.5H4.00977V2H2.10938V3.75H3.60938V3.5ZM7.46094 2H5.16016V3.5H7.46094V2ZM10.9121 2H8.61133V3.5H10.9121V2ZM13.9619 2H12.0615V3.5H12.4619V3.75H13.9619V2ZM3.60938 4.75H2.10938V6.75H3.60938V4.75ZM13.9629 4.75H12.4629V6.75H13.9629V4.75ZM3.60938 7.75H2.10938V9.75H3.60938V7.75ZM13.9629 7.75H12.4629V9.75H13.9629V7.75ZM15 10.75H1V14.75H15V10.75ZM2.5 12.25H13.5V13.25H2.5V12.25Z" />
    </svg>
  )
}

export function IconBorderWidthLeft(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M13.25 3.60937V4.00977H14.75V2.10937H13V3.60937H13.25ZM14.75 7.46094V5.16016H13.25V7.46094H14.75ZM14.75 10.9121V8.61133H13.25V10.9121L14.75 10.9121ZM14.75 13.9619L14.75 12.0615L13.25 12.0615V12.4619H13L13 13.9619L14.75 13.9619ZM12 3.60937V2.10937L10 2.10937V3.60937L12 3.60937ZM12 13.9629L12 12.4629H10L10 13.9629H12ZM9 3.60937V2.10937L7 2.10937L7 3.60937L9 3.60937ZM9 13.9629V12.4629H7V13.9629H9ZM6 15L6 1L2 1L2 15H6ZM4.5 2.5L4.5 13.5H3.5L3.5 2.5H4.5Z" />
    </svg>
  )
}

export function IconBorderWidthRight(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path d="M3.5 3.60937V4.00977H2V2.10937H3.75V3.60937H3.5ZM2 7.46094V5.16016H3.5V7.46094H2ZM2 10.9121V8.61133H3.5V10.9121L2 10.9121ZM2 13.9619L2 12.0615L3.5 12.0615V12.4619H3.75L3.75 13.9619L2 13.9619ZM4.75 3.60937V2.10937L6.75 2.10937V3.60937L4.75 3.60937ZM4.75 13.9629L4.75 12.4629H6.75L6.75 13.9629H4.75ZM7.75 3.60937L7.75 2.10937L9.75 2.10937V3.60937L7.75 3.60937ZM7.75 13.9629V12.4629H9.75V13.9629H7.75ZM10.75 15L10.75 1L14.75 1L14.75 15H10.75ZM12.25 2.5L12.25 13.5H13.25L13.25 2.5H12.25Z" />
    </svg>
  )
}

export function IconOpacity(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <circle
        cx="8"
        cy="8"
        r="7.25"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="transparent"
      ></circle>
      <path
        opacity="0.33"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M5 1H7V3H5V1ZM5 5V3H3V5H1V7H3V9H1V11H3V13H5V15H7V13H9V15H11V13H13V11H15V9H13V7H15V5H13V3H11V1H9V3H7V5H5ZM5 7H3V5H5V7ZM7 7V5H9V7H7ZM7 9V7H5V9H3V11H5V13H7V11H9V13H11V11H13V9H11V7H13V5H11V3H9V5H11V7H9V9H7ZM9 9H11V11H9V9ZM7 9V11H5V9H7Z"
        fill="currentColor"
      ></path>
    </svg>
  )
}

export function IconBorderRadius(props: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      {...props}
    >
      <path
        d="M13.9658 3.25024H7.72168C5.82405 3.25024 4.28522 4.78817 4.28516 6.68579V14.5002H2.78516V6.68579C2.78522 3.95975 4.99562 1.75024 7.72168 1.75024H13.9658V3.25024Z"
        fill="currentColor"
      ></path>
    </svg>
  )
}

export function IconShadow(props: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" {...props}>
      <g clipPath="url(#clip0_shadow)">
        <path
          opacity="0.33"
          d="M15.25 12C15.25 13.7949 13.7949 15.25 12 15.25H4C2.20508 15.25 0.750002 13.7949 0.75 12V11.9492C1.63982 13.0724 3.00385 13.7499 4.47168 13.75H11.2832C12.8846 13.7499 14.3732 12.9417 15.25 11.6074V12Z"
          fill="currentColor"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <rect
          x="0.75"
          y="0.75"
          width="14.5"
          height="11.5"
          rx="3.25"
          stroke="currentColor"
          strokeWidth="1.5"
        />
      </g>
      <defs>
        <clipPath id="clip0_shadow">
          <rect width="16" height="16" fill="white" />
        </clipPath>
      </defs>
    </svg>
  )
}

export const IconShare = legacyGlyph(GoraIcons.Share2)

export const IconDownload = legacyGlyph(GoraIcons.Download)

export const IconChevronDown = legacyGlyph(GoraIcons.ChevronDown)

export const IconChevronUp = legacyGlyph(GoraIcons.ChevronUp)

export function IconSpinner(props: IconProps & { color?: string; size?: "default" | "nano" }) {
  const { className, style, color, size = "default", ...rest } = props
  const strokeWidth = size === "nano" ? 4 : 3
  return (
    <>
      <style>{`
        @keyframes icon-spinner-rotate {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
      <svg
        viewBox="0 0 24 24"
        width="16"
        height="16"
        fill="none"
        className={className}
        style={{
          animation: "icon-spinner-rotate 1s linear infinite",
          // GPU acceleration to keep spinning even when main thread is busy
          willChange: "transform",
          transform: "translateZ(0)",
          ...style,
        }}
        {...rest}
      >
        <circle
          cx="12"
          cy="12"
          r="10"
          stroke={color || "currentColor"}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          fill="none"
          opacity={0.2}
        />
        <path
          d="M12 2C6.48 2 2 6.48 2 12"
          stroke={color || "currentColor"}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          fill="none"
        />
      </svg>
    </>
  )
}

// Loading indicator that transitions from spinner to dot
// Shows spinner when loading, animates to blue dot when done
export function LoadingDot({
  isLoading,
  className,
  dotClassName = "bg-primary",
  snake = false,
}: {
  isLoading: boolean
  className?: string
  dotClassName?: string
  /** Chat lists: while loading the working pixel snake is drawn (16 px, centred on the dot's box) instead of the spinner. */
  snake?: boolean
}) {
  if (snake && isLoading) {
    return (
      // 16 px sprite in a 16 px box; the negative margin keeps the 12 px footprint of the dot slot it replaces
      <span className="relative -m-0.5 inline-block size-4 shrink-0 text-muted-foreground">
        <SnakeAnim kind="working" size={16} />
      </span>
    )
  }
  return (
    <div className={`relative ${className || ""}`}>
      <style>{`
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
      {/* Spinner - visible when loading */}
      <svg
        viewBox="0 0 24 24"
        fill="none"
        className={`absolute inset-0 w-full h-full transition-opacity duration-200 ease-out ${
          isLoading ? "opacity-100" : "opacity-0"
        }`}
        style={{
          animation: isLoading ? 'spin 1s linear infinite' : undefined,
        }}
      >
        <circle
          cx="12"
          cy="12"
          r="10"
          stroke="currentColor"
          strokeWidth={4}
          strokeLinecap="round"
          fill="none"
          opacity={0.2}
        />
        <path
          d="M12 2C6.48 2 2 6.48 2 12"
          stroke="currentColor"
          strokeWidth={4}
          strokeLinecap="round"
          fill="none"
        />
      </svg>
      {/* Dot - appears when not loading */}
      <div
        className={`absolute inset-0 m-auto w-[80%] h-[80%] rounded-full transition-opacity duration-200 ease-out ${dotClassName} ${
          isLoading ? "opacity-0" : "opacity-100"
        }`}
      />
    </div>
  )
}

export const IconEditFile = legacyGlyph(GoraIcons.FileWrite)

export const IconMoon = legacyGlyph(GoraIcons.Moon)

export const IconSun = legacyGlyph(GoraIcons.Sun)

export const IconCloseSidebar = legacyGlyph(GoraIcons.PanelLeft)

export const IconOpenSidebar = legacyGlyph(GoraIcons.PanelLeftOpen)

export const DownloadIcon = legacyGlyph(GoraIcons.Download)

export const GlobeIcon = legacyGlyph(GoraIcons.Globe)

export const SparkleIcon = legacyGlyph(GoraIcons.Sparkles)

export const SparklesIcon = legacyGlyph(GoraIcons.Sparkles)

export const CreateNewIcon = legacyGlyph(GoraIcons.FilePlus)

export const CustomTerminalIcon = legacyGlyph(GoraIcons.Terminal)

export const WriteFileIcon = legacyGlyph(GoraIcons.FileWrite)

export const CloneSiteIcon = legacyGlyph(GoraIcons.Copy)

export const MarkdownIcon = legacyGlyph(GoraIcons.FileText)

export const PlanningIcon = legacyGlyph(GoraIcons.ListTodo)

export const ComponentGenerationIcon = legacyGlyph(GoraIcons.Boxes)

export const CheckIcon = legacyGlyph(GoraIcons.Check)

export const SelectIcon = legacyGlyph(GoraIcons.CheckSquare)

export const AttachIcon = legacyGlyph(GoraIcons.Paperclip)

export const NoCodeIcon = legacyGlyph(GoraIcons.Code)

export const CodePasteIcon = legacyGlyph(GoraIcons.ClipboardPaste)

export const CSSPasteIcon = legacyGlyph(GoraIcons.FileCode)

export const CodeIcon = legacyGlyph(GoraIcons.Code)

export const FilePlusIcon = legacyGlyph(GoraIcons.FilePlus)

export const FilePageIcon = legacyGlyph(GoraIcons.FileText)

export const BlankProjectIcon = legacyGlyph(GoraIcons.ProjectsIcon)

export const HomeIconCustom = legacyGlyph(GoraIcons.Home)

export const ProfileIcon = legacyGlyph(GoraIcons.UserRound)

export const DocumentIcon = legacyGlyph(GoraIcons.FileText)

export const FilesIcon = legacyGlyph(GoraIcons.Files)

export const SettingsIcon = legacyGlyph(GoraIcons.Settings2)

export const EditIcon = legacyGlyph(GoraIcons.Pencil)

export const TrashIcon = legacyGlyph(GoraIcons.Trash2)

export const ThemeIcon = legacyGlyph(GoraIcons.AppearanceIcon)

export const ExternalLinkIcon = legacyGlyph(GoraIcons.ExternalLink)

export const PlayIcon = legacyGlyph(GoraIcons.Play)

export const PromptCopyIcon = legacyGlyph(GoraIcons.Copy)

export const EyeIcon = legacyGlyph(GoraIcons.Eye)

export const SavedBookmarkFilledIcon = legacyGlyph(GoraIcons.Bookmark)

export const LightbulbIcon = legacyGlyph(GoraIcons.Lightbulb)

interface ScreenIconProps {
  className?: string
}

export const ScreenIcon = legacyGlyph(GoraIcons.Monitor)

interface AgentCursorSparkIconProps {
  className?: string
}

export const AgentCursorSparkIcon = legacyGlyph(GoraIcons.Bot)

interface CanvasFilesIconProps {
  className?: string
}

export const CanvasFilesIcon = legacyGlyph(GoraIcons.Files)

interface ComponentIconProps {
  className?: string
}

export const ComponentIcon = legacyGlyph(GoraIcons.Box)

export const PauseIcon = legacyGlyph(GoraIcons.Pause)

export const VolumeIcon = legacyGlyph(GoraIcons.Volume2)

export const PlusIcon = legacyGlyph(GoraIcons.Plus)

export const SearchIcon = legacyGlyph(GoraIcons.Search)

export const VariantIcon = legacyGlyph(GoraIcons.Layers3)

export const VideoIcon = legacyGlyph(GoraIcons.FileVideo)

export const MixedIcon = legacyGlyph(GoraIcons.Layers3)

export const ClickIcon = legacyGlyph(GoraIcons.MousePointer2)

export const CopyIcon = legacyGlyph(GoraIcons.Copy)

export const SaveIcon = legacyGlyph(GoraIcons.Save)

export const UndoIcon = legacyGlyph(GoraIcons.Undo2)

export const KeyboardIcon = legacyGlyph(GoraIcons.KeyboardIcon)

export const KeyboardFilledIcon = legacyGlyph(GoraIcons.KeyboardIcon)

export const BookIcon = legacyGlyph(GoraIcons.BookOpen)

export const DesignModeIcon = legacyGlyph(GoraIcons.AppearanceIcon)

export const BackspaceIcon = legacyGlyph(GoraIcons.Delete)

export const OptionIcon = legacyGlyph(GoraIcons.Command)

export const CmdIcon = legacyGlyph(GoraIcons.Command)

export const ShiftIcon = legacyGlyph(GoraIcons.ArrowUp)

export const ControlIcon = legacyGlyph(GoraIcons.ChevronUp)

export const FocusIcon = legacyGlyph(GoraIcons.Focus)

export const ClipboardIcon = legacyGlyph(GoraIcons.Clipboard)

export const ImageIcon = legacyGlyph(GoraIcons.Image)

export const ClipboardCheckIcon = legacyGlyph(GoraIcons.ClipboardCheck)

export const MagnetIcon = legacyGlyph(GoraIcons.Magnet)

export const EnterIcon = legacyGlyph(GoraIcons.CornerDownLeft)

export const DatabaseSearchIcon = legacyGlyph(GoraIcons.Database)

export const SaveForLaterIcon = legacyGlyph(GoraIcons.Bookmark)

export const SendBookmarkIcon = legacyGlyph(GoraIcons.Send)

export const StrongMagicIcon = legacyGlyph(GoraIcons.Sparkles)

export const LinkIcon = legacyGlyph(GoraIcons.Link)

export const AddToTeamIcon = legacyGlyph(GoraIcons.UserPlus)

export const AddToTeamSuccessIcon = legacyGlyph(GoraIcons.Users)

export const BillingIcon = legacyGlyph(GoraIcons.Wallet)

export const PublisherStudioIcon = legacyGlyph(GoraIcons.Rocket)

export const ClaudeCodeIcon = (props: IconProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    {...props}
  >
    <path
      d="M5.92405 15.2962L9.85823 13.0903L9.92405 12.8981L9.85823 12.7918H9.66582L9.0076 12.7513L6.75949 12.6906L4.81013 12.6097L2.92152 12.5085L2.44557 12.4073L2 11.8204L2.04557 11.5269L2.44557 11.2588L3.01772 11.3094L4.28354 11.3954L6.18228 11.5269L7.55949 11.6079L9.6 11.8204H9.92405L9.96962 11.6888L9.85823 11.6079L9.77215 11.5269L7.8076 10.1963L5.68101 8.78978L4.56709 7.98027L3.96456 7.57045L3.66076 7.18594L3.52911 6.34607L4.07595 5.74399L4.81013 5.79459L4.99747 5.84518L5.74177 6.4169L7.33165 7.64635L9.4076 9.1743L9.71139 9.42727L9.83291 9.34126L9.8481 9.28055L9.71139 9.05287L8.58228 7.01391L7.37722 4.93954L6.84051 4.07943L6.69873 3.56337C6.6481 3.35087 6.61266 3.17379 6.61266 2.95624L7.23544 2.11131L7.57975 2L8.41013 2.11131L8.75949 2.41487L9.27595 3.59373L10.1114 5.45054L11.4076 7.97521L11.7873 8.72401L11.9899 9.41715L12.0658 9.62965H12.1975V9.50822L12.3038 8.08652L12.5013 6.34101L12.6937 4.09461L12.7595 3.46218L13.0734 2.70326L13.6962 2.29345L14.1823 2.52618L14.5823 3.0979L14.5266 3.46724L14.2886 5.01037L13.8228 7.42879L13.519 9.04781H13.6962L13.8987 8.84543L14.719 7.75765L16.0962 6.03744L16.7038 5.35441L17.4127 4.60056L17.8684 4.24134H18.7291L19.362 5.18239L19.0785 6.15381L18.1924 7.27701L17.4582 8.22818L16.4051 9.64483L15.7468 10.7781L15.8076 10.8692L15.9646 10.854L18.3443 10.3481L19.6304 10.1154L21.1646 9.85226L21.8582 10.1761L21.9342 10.5049L21.6608 11.1778L20.0203 11.5826L18.0962 11.9671L15.2304 12.6451L15.1949 12.6704L15.2354 12.721L16.5266 12.8424L17.0785 12.8728H18.4304L20.9468 13.06L21.6051 13.4951L22 14.0263L21.9342 14.4311L20.9215 14.9471L19.5544 14.6233L16.3646 13.8644L15.2709 13.5912H15.119V13.6823L16.0304 14.5727L17.7013 16.0804L19.7924 18.0233L19.8987 18.5039L19.6304 18.8834L19.3468 18.8429L17.5089 17.4617L16.8 16.8394L15.1949 15.4885H15.0886V15.6302L15.4582 16.1715L17.4127 19.106L17.5139 20.0066L17.3722 20.3L16.8658 20.4771L16.3089 20.3759L15.1646 18.7721L13.9848 16.9658L13.0329 15.3468L12.9165 15.4126L12.3544 21.4586L12.0911 21.7673L11.4835 22L10.9772 21.6155L10.7089 20.9932L10.9772 19.7637L11.3013 18.1599L11.5646 16.8849L11.8025 15.3013L11.9443 14.7751L11.9342 14.7397L11.8177 14.7549L10.6228 16.3941L8.80506 18.848L7.36709 20.386L7.02279 20.5226L6.42532 20.214L6.48101 19.6625L6.81519 19.1718L8.80506 16.642L10.0051 15.0736L10.7797 14.168L10.7747 14.0364H10.7291L5.44304 17.4667L4.50127 17.5882L4.0962 17.2087L4.14684 16.5864L4.33924 16.384L5.92911 15.2912L5.92405 15.2962Z"
      fill="currentColor"
    />
  </svg>
)

export const CursorIcon = (props: IconProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    {...props}
  >
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M11.9976 22.5L3.10938 17.25V6.75L11.9976 12V22.5Z"
      fill="currentColor"
    />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M11.9976 6.75H3.10938L11.9976 1.5L20.885 6.74907L11.9976 6.75Z"
      fill="currentColor"
    />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M20.8869 17.25L11.9976 22.5L16.4432 14.625L20.885 6.74907L20.8869 17.25Z"
      fill="currentColor"
    />
  </svg>
)

export const GitHubLogo = (props: IconProps) => (
  <svg
    fill="currentColor"
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <path d="M12 2A10 10 0 0 0 2 12a10 10 0 0 0 6.838 9.488c.5.087.687-.213.687-.476 0-.237-.013-1.024-.013-1.862-2.512.463-3.162-.612-3.362-1.175-.113-.288-.6-1.175-1.025-1.413-.35-.187-.85-.65-.013-.662.788-.013 1.35.725 1.538 1.025.9 1.512 2.338 1.087 2.912.825.088-.65.35-1.087.638-1.337-2.225-.25-4.55-1.113-4.55-4.938 0-1.088.387-1.987 1.025-2.688-.1-.25-.45-1.275.1-2.65 0 0 .837-.262 2.75 1.026a9.28 9.28 0 0 1 2.5-.338c.85 0 1.7.112 2.5.337 1.912-1.3 2.75-1.025 2.75-1.025.55 1.375.2 2.4.1 2.65.637.7 1.025 1.587 1.025 2.687 0 3.838-2.337 4.688-4.562 4.938.362.312.675.912.675 1.85 0 1.337-.013 2.412-.013 2.75 0 .262.188.574.688.474A10.016 10.016 0 0 0 22 12 10 10 0 0 0 12 2Z" />
  </svg>
)

export const WindsurfIcon = (props: IconProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    {...props}
  >
    <path
      d="M22.5893 5.64345H22.7989L22.798 5.64259C22.9098 5.64259 23 5.73282 23 5.84454V10.0837C23 10.1954 22.9098 10.2856 22.798 10.2856H22.6202C21.729 10.2856 21.0072 11.0075 21.0072 11.8986V16.3861C21.0072 17.4757 20.0972 18.36 19.035 18.36C18.339 18.36 17.7554 18.0386 17.3765 17.4972L12.8185 10.9886C12.5101 10.5486 12.0065 10.2865 11.4694 10.2865H11.4668C10.5757 10.2865 9.85381 11.0083 9.85381 11.8995V16.3852C9.85381 17.6236 8.69198 18.5955 7.42961 18.3084C6.92517 18.1941 6.48776 17.8796 6.19129 17.456L1.17273 10.2882C1.06015 10.1266 1 9.93587 1 9.73908V5.84712C1 5.64603 1.25867 5.56525 1.37381 5.72939L6.47402 13.0132C6.78252 13.4532 7.30156 13.7153 7.82404 13.7153C8.70658 13.7153 9.43703 12.9934 9.43703 12.1023V7.61393C9.43703 6.52342 10.372 5.64001 11.411 5.64001C12.077 5.64001 12.6922 5.96227 13.0703 6.5028L17.6283 13.0123C17.9368 13.4523 18.4567 13.7144 18.9774 13.7144C19.854 13.7144 20.5905 12.9925 20.5905 12.1014V7.63884C20.5905 6.53545 21.4859 5.64173 22.5893 5.64345Z"
      fill="currentColor"
    />
  </svg>
)

export const OriginalMCPIcon = (props: IconProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    {...props}
  >
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M15.0915 3.8956C14.6865 3.50142 14.1437 3.28087 13.5785 3.28087C13.0133 3.28087 12.4705 3.50142 12.0655 3.8956L3.9966 11.8086C3.86157 11.9398 3.6807 12.0132 3.4924 12.0132C3.3041 12.0132 3.12322 11.9398 2.9882 11.8086C2.92209 11.7443 2.86955 11.6674 2.83366 11.5824C2.79778 11.4975 2.7793 11.4062 2.7793 11.314C2.7793 11.2218 2.79778 11.1305 2.83366 11.0456C2.86955 10.9606 2.92209 10.8837 2.9882 10.8194L11.0571 2.90647C11.732 2.24962 12.6367 1.8821 13.5785 1.8821C14.5203 1.8821 15.425 2.24962 16.0999 2.90647C16.4905 3.28628 16.7855 3.75318 16.961 4.26894C17.1364 4.7847 17.1872 5.33467 17.1092 5.87384C17.6555 5.79614 18.2124 5.84491 18.7369 6.0164C19.2614 6.18789 19.7395 6.47752 20.1344 6.86296L20.1763 6.90487C20.5068 7.22632 20.7695 7.61077 20.949 8.0355C21.1284 8.46023 21.2208 8.91661 21.2208 9.37768C21.2208 9.83874 21.1284 10.2951 20.949 10.7199C20.7695 11.1446 20.5068 11.529 20.1763 11.8505L12.8786 19.0065C12.8565 19.0279 12.839 19.0535 12.8271 19.0818C12.8151 19.1101 12.809 19.1405 12.809 19.1712C12.809 19.202 12.8151 19.2324 12.8271 19.2606C12.839 19.2889 12.8565 19.3145 12.8786 19.336L14.3773 20.8062C14.4435 20.8705 14.496 20.9474 14.5319 21.0323C14.5678 21.1173 14.5862 21.2086 14.5862 21.3008C14.5862 21.393 14.5678 21.4843 14.5319 21.5692C14.496 21.6542 14.4435 21.7311 14.3773 21.7953C14.2423 21.9266 14.0614 22 13.8731 22C13.6848 22 13.504 21.9266 13.3689 21.7953L11.8702 20.3259C11.7158 20.1759 11.5931 19.9965 11.5093 19.7982C11.4255 19.6 11.3823 19.3869 11.3823 19.1717C11.3823 18.9564 11.4255 18.7434 11.5093 18.5451C11.5931 18.3468 11.7158 18.1674 11.8702 18.0174L19.1679 10.8605C19.3661 10.6676 19.5236 10.4369 19.6312 10.1821C19.7388 9.92724 19.7942 9.65344 19.7942 9.37684C19.7942 9.10023 19.7388 8.82643 19.6312 8.5716C19.5236 8.31677 19.3661 8.08608 19.1679 7.89316L19.126 7.85208C18.7214 7.45833 18.1793 7.23779 17.6147 7.23732C17.0502 7.23685 16.5077 7.45648 16.1024 7.84957L10.0906 13.7457L10.0889 13.7474L10.0068 13.8287C9.87171 13.9602 9.69065 14.0338 9.50215 14.0338C9.31365 14.0338 9.1326 13.9602 8.99753 13.8287C8.93142 13.7644 8.87888 13.6875 8.843 13.6026C8.80712 13.5177 8.78863 13.4264 8.78863 13.3342C8.78863 13.2419 8.80712 13.1507 8.843 13.0657C8.87888 12.9808 8.93142 12.9039 8.99753 12.8396L15.094 6.86045C15.2917 6.66739 15.4487 6.43672 15.5559 6.18203C15.663 5.92735 15.7181 5.65379 15.7178 5.37749C15.7176 5.10119 15.6621 4.82773 15.5545 4.57322C15.4469 4.31872 15.2895 4.08832 15.0915 3.8956Z"
      fill="currentColor"
    />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M14.0817 5.87383C14.1478 5.80954 14.2004 5.73265 14.2362 5.64771C14.2721 5.56276 14.2906 5.47148 14.2906 5.37927C14.2906 5.28706 14.2721 5.19578 14.2362 5.11084C14.2004 5.02589 14.1478 4.949 14.0817 4.88471C13.9467 4.75322 13.7656 4.67964 13.5771 4.67964C13.3886 4.67964 13.2075 4.75322 13.0725 4.88471L7.10506 10.7373C6.77452 11.0587 6.51179 11.4432 6.33239 11.8679C6.15298 12.2926 6.06055 12.749 6.06055 13.2101C6.06055 13.6712 6.15298 14.1275 6.33239 14.5523C6.51179 14.977 6.77452 15.3615 7.10506 15.6829C7.78012 16.3396 8.68472 16.7069 9.62648 16.7069C10.5682 16.7069 11.4728 16.3396 12.1479 15.6829L18.1162 9.83032C18.1823 9.76603 18.2348 9.68914 18.2707 9.60419C18.3066 9.51925 18.3251 9.42797 18.3251 9.33576C18.3251 9.24355 18.3066 9.15227 18.2707 9.06732C18.2348 8.98238 18.1823 8.90549 18.1162 8.8412C17.9811 8.70971 17.8 8.63613 17.6115 8.63613C17.423 8.63613 17.242 8.70971 17.1069 8.8412L11.1395 14.6938C10.7345 15.088 10.1916 15.3085 9.62648 15.3085C9.06132 15.3085 8.51847 15.088 8.11346 14.6938C7.91524 14.5009 7.75769 14.2702 7.65012 14.0153C7.54254 13.7605 7.48712 13.4867 7.48712 13.2101C7.48712 12.9335 7.54254 12.6597 7.65012 12.4049C7.75769 12.15 7.91524 11.9193 8.11346 11.7264L14.0817 5.87383Z"
      fill="currentColor"
    />
  </svg>
)

export const ShadcnCLIIcon = (props: IconProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    {...props}
  >
    <g transform="scale(1.15) translate(-1.8, -1.8)">
      <path
        d="M15 21L21 15"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M7 21L21 7"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </g>
  </svg>
)

export const VSCodeIcon = (props: IconProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    {...props}
  >
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M15.7735 20.9229C15.9175 20.9791 16.0714 21.005 16.2258 20.9991C16.3802 20.9932 16.5317 20.9555 16.671 20.8886L20.3962 19.0961C20.5881 19.0037 20.75 18.8591 20.8633 18.6788C20.9766 18.4985 21.0367 18.2898 21.0367 18.0769V5.92301C21.0367 5.71008 20.9765 5.50148 20.8632 5.32121C20.7499 5.14094 20.588 4.99632 20.3962 4.904L16.6711 3.11151C16.4606 3.01023 16.2239 2.97689 15.9936 3.01612C15.7633 3.05534 15.5509 3.16518 15.3858 3.33044L8.25458 9.83601L5.14836 7.47847C5.00826 7.37212 4.83535 7.31816 4.65963 7.32596C4.48391 7.33376 4.31647 7.40282 4.18634 7.52117L3.18996 8.42746C3.11234 8.49808 3.05032 8.58412 3.00786 8.68008C2.9654 8.77604 2.94343 8.87981 2.94336 8.98475C2.94329 9.08968 2.96512 9.19348 3.00746 9.28949C3.0498 9.38551 3.11171 9.47163 3.18923 9.54235L5.88294 11.9999L3.18923 14.4575C3.11171 14.5283 3.0498 14.6144 3.00746 14.7104C2.96512 14.8064 2.94329 14.9102 2.94336 15.0151C2.94343 15.1201 2.9654 15.2238 3.00786 15.3198C3.05032 15.4158 3.11234 15.5018 3.18996 15.5724L4.18634 16.4787C4.31647 16.5971 4.48391 16.6661 4.65963 16.6739C4.83535 16.6817 5.00826 16.6278 5.14836 16.5214L8.25458 14.1639L15.3858 20.6698C15.4961 20.7802 15.6281 20.8663 15.7735 20.9229ZM16.5159 7.8928L11.105 11.9999L16.5159 16.1073V7.8928Z"
      fill="currentColor"
    />
  </svg>
)

export const ThreeSparklesIcon = legacyGlyph(GoraIcons.Sparkles)

// Filled versions for settings dialog
export const PromptCopyIconFilled = legacyGlyph(GoraIcons.Copy)

export const ProfileIconFilled = legacyGlyph(GoraIcons.CircleUserRound)

export const SandboxIcon = legacyGlyph(GoraIcons.Box)

export const EyeOpenFilledIcon = legacyGlyph(GoraIcons.Eye)

export const BillingIconFilled = legacyGlyph(GoraIcons.Wallet)

export const RemixIcon = legacyGlyph(GoraIcons.GitFork)

// Small circular info icon used in Code/Info tabs
export const InfoCircleSmallIcon = legacyGlyph(GoraIcons.Info)

export const MailIcon = legacyGlyph(GoraIcons.Mail)

export const EmailNotificationIcon = legacyGlyph(GoraIcons.Mail)

export const AffiliateIcon = legacyGlyph(GoraIcons.Network)

export const ReportIcon = legacyGlyph(GoraIcons.Flag)

export const ThinFolderIcon = legacyGlyph(GoraIcons.Folder)

export const ThresholdIcon = legacyGlyph(GoraIcons.Activity)

export const SlackIcon = (props: IconProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 24 24"
    fill="none"
    width="16"
    height="16"
    {...props}
  >
    <path
      d="M6.36125 14.5772C6.36125 15.7106 5.44597 16.6266 4.3135 16.6266C3.18104 16.6266 2.26576 15.7106 2.26576 14.5772C2.26576 13.4439 3.18104 12.5279 4.3135 12.5279H6.36125V14.5772ZM7.38512 14.5772C7.38512 13.4439 8.3004 12.5279 9.43286 12.5279C10.5653 12.5279 11.4806 13.4439 11.4806 14.5772V19.7006C11.4806 20.834 10.5653 21.75 9.43286 21.75C8.3004 21.75 7.38512 20.834 7.38512 19.7006V14.5772Z"
      fill="currentColor"
    />
    <path
      d="M9.43262 6.34872C8.30016 6.34872 7.38488 5.43272 7.38488 4.29936C7.38488 3.166 8.30016 2.25 9.43262 2.25C10.5651 2.25 11.4804 3.166 11.4804 4.29936V6.34872H9.43262ZM9.43262 7.38893C10.5651 7.38893 11.4804 8.30493 11.4804 9.43829C11.4804 10.5717 10.5651 11.4877 9.43262 11.4877H4.29775C3.16528 11.4877 2.25 10.5717 2.25 9.43829C2.25 8.30493 3.16528 7.38893 4.29775 7.38893H9.43262Z"
      fill="currentColor"
    />
    <path
      d="M17.639 9.43829C17.639 8.30493 18.5543 7.38893 19.6867 7.38893C20.8192 7.38893 21.7345 8.30493 21.7345 9.43829C21.7345 10.5717 20.8192 11.4877 19.6867 11.4877H17.639V9.43829ZM16.6151 9.43829C16.6151 10.5717 15.6998 11.4877 14.5674 11.4877C13.4349 11.4877 12.5196 10.5717 12.5196 9.43829V4.29936C12.5196 3.166 13.4349 2.25 14.5674 2.25C15.6998 2.25 16.6151 3.166 16.6151 4.29936V9.43829Z"
      fill="currentColor"
    />
    <path
      d="M14.5674 17.6513C15.6998 17.6513 16.6151 18.5673 16.6151 19.7006C16.6151 20.834 15.6998 21.75 14.5674 21.75C13.4349 21.75 12.5196 20.834 12.5196 19.7006V17.6513H14.5674ZM14.5674 16.6266C13.4349 16.6266 12.5196 15.7106 12.5196 14.5772C12.5196 13.4439 13.4349 12.5279 14.5674 12.5279H19.7023C20.8347 12.5279 21.75 13.4439 21.75 14.5772C21.75 15.7106 20.8347 16.6266 19.7023 16.6266H14.5674Z"
      fill="currentColor"
    />
  </svg>
)

export const CategoriesIcon = legacyGlyph(GoraIcons.Boxes)

export const ListSearchIcon = legacyGlyph(GoraIcons.ListFilter)

export const CloseCircleFilledIcon = legacyGlyph(GoraIcons.CircleX)

export const LayerUpIcon = legacyGlyph(GoraIcons.ArrowUp)

export const LayerDownIcon = legacyGlyph(GoraIcons.ArrowDown)
export const ExploreIcon = legacyGlyph(GoraIcons.Search)

export const LibraryIcon = legacyGlyph(GoraIcons.BookOpen)

export const PageIcon = legacyGlyph(GoraIcons.FileText)

export const AtSignIcon = legacyGlyph(GoraIcons.AtSign)

export const IterateIcon = legacyGlyph(GoraIcons.RefreshCw)

export const PlanIcon = legacyGlyph(GoraIcons.ListTodo)

export const QuestionIcon = legacyGlyph(GoraIcons.HelpCircle)

// Small 12x12 icons for badge in shapes list
export const AgentIconSmall = legacyGlyph(GoraIcons.Bot)

export const ExploreIconSmall = legacyGlyph(GoraIcons.Search)

export const PlanIconSmall = legacyGlyph(GoraIcons.ListTodo)

// Small 12x12 version of the new Prototype icon (matches ExploreIcon in mode-toggle-button)
export const PrototypeIconSmall = legacyGlyph(GoraIcons.ExperimentIcon)

export const QuestionsSkippedIcon = legacyGlyph(GoraIcons.HelpCircle)

export const TeamIcon = legacyGlyph(GoraIcons.Users)

export const ChipIcon = legacyGlyph(GoraIcons.Cpu)

export const MembersIcon = legacyGlyph(GoraIcons.Users)

export const PullRequestIcon = legacyGlyph(GoraIcons.GitPullRequest)

export const InviteUserIcon = legacyGlyph(GoraIcons.UserPlus)

export const TicketIcon = legacyGlyph(GoraIcons.Flag)

export const FollowingIcon = legacyGlyph(GoraIcons.UserRound)

export const FollowPersonPlusIcon = legacyGlyph(GoraIcons.UserPlus)

export const InviteTeamIcon = legacyGlyph(GoraIcons.Users)

export const MoveToTeamIcon = legacyGlyph(GoraIcons.Users)

export const QuestionCircleIcon = legacyGlyph(GoraIcons.HelpCircle)

export const AIResearchIcon = legacyGlyph(GoraIcons.Brain)

export const MagicChatPlusIcon = legacyGlyph(GoraIcons.MessageSquarePlus)

export const ContributeIcon = legacyGlyph(GoraIcons.Network)

export const SyncIcon = legacyGlyph(GoraIcons.RefreshCw)

export const BranchIcon = legacyGlyph(GoraIcons.GitBranch)

export const CalendarDotsIcon = legacyGlyph(GoraIcons.CalendarDays)

export const AuthorIcon = legacyGlyph(GoraIcons.Pencil)

export const LibraryOutlineIcon = legacyGlyph(GoraIcons.BookOpen)

export const ServerIcon = legacyGlyph(GoraIcons.Server)

export const KeyIcon = legacyGlyph(GoraIcons.Key)

export const FolderIcon = legacyGlyph(GoraIcons.Folder)

export const FolderPlusIcon = legacyGlyph(GoraIcons.FolderPlus)

export const ArchiveIcon = legacyGlyph(GoraIcons.Archive)

export const PinFilledIcon = legacyGlyph(GoraIcons.Pin)

export const AgentIcon = legacyGlyph(GoraIcons.Bot)

// Circle filter icon - circle with horizontal filter lines
export const CircleFilterIcon = legacyGlyph(GoraIcons.ListFilter)

// Custom agent icon - robot outline
export const CustomAgentIcon = legacyGlyph(GoraIcons.CustomAgentIcon)

// Custom agent icon filled - robot filled
export const CustomAgentIconFilled = legacyGlyph(GoraIcons.CustomAgentIcon)

// Expand icon (arrows pointing outward) - used for expandable tool outputs
export const ExpandIcon = legacyGlyph(GoraIcons.Maximize2)

// Collapse icon (arrows pointing inward) - used for collapsible tool outputs
export const CollapseIcon = legacyGlyph(GoraIcons.Minimize2)

// Roadmap icon - used for roadmap links
export const RoadmapIcon = legacyGlyph(GoraIcons.Map)

// Claude Code Logo icon
export const ClaudeCodeLogoIcon = (props: LucideProps) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width="24"
    height="24"
    viewBox="0 0 256 257"
    fill="currentColor"
    {...props}
  >
    <path
      d="m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z"
      fill="#D97757"
    />
  </svg>
)

// OpenAI Codex icon
export const CodexIcon = (props: IconProps) => (
  <svg viewBox="0 0 24 24" fill="currentColor" {...props}>
    <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08-4.778 2.758a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
  </svg>
)

// OpenRouter icon (routing arrows)
export const OpenRouterIcon = (props: IconProps) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    {...props}
  >
    <path d="M2 12h3c2.5 0 4-1.5 5.5-3S14 6 16.5 6H19" />
    <path d="M2 12h3c2.5 0 4 1.5 5.5 3s3.5 3 6 3H19" />
    <polyline points="16 3 19 6 16 9" />
    <polyline points="16 15 19 18 16 21" />
  </svg>
)

// GitHub icon
export const GitHubIcon = (props: LucideProps) => (
  <svg viewBox="0 0 438.549 438.549" {...props}>
    <path
      fill="currentColor"
      d="M409.132 114.573c-19.608-33.596-46.205-60.194-79.798-79.8-33.598-19.607-70.277-29.408-110.063-29.408-39.781 0-76.472 9.804-110.063 29.408-33.596 19.605-60.192 46.204-79.8 79.8C9.803 148.168 0 184.854 0 224.63c0 47.78 13.94 90.745 41.827 128.906 27.884 38.164 63.906 64.572 108.063 79.227 5.14.954 8.945.283 11.419-1.996 2.475-2.282 3.711-5.14 3.711-8.562 0-.571-.049-5.708-.144-15.417a2549.81 2549.81 0 01-.144-25.406l-6.567 1.136c-4.187.767-9.469 1.092-15.846 1-6.374-.089-12.991-.757-19.842-1.999-6.854-1.231-13.229-4.086-19.13-8.559-5.898-4.473-10.085-10.328-12.56-17.556l-2.855-6.57c-1.903-4.374-4.899-9.233-8.992-14.559-4.093-5.331-8.232-8.945-12.419-10.848l-1.999-1.431c-1.332-.951-2.568-2.098-3.711-3.429-1.142-1.331-1.997-2.663-2.568-3.997-.572-1.335-.098-2.43 1.427-3.289 1.525-.859 4.281-1.276 8.28-1.276l5.708.853c3.807.763 8.516 3.042 14.133 6.851 5.614 3.806 10.229 8.754 13.846 14.9 4.38 7.806 9.657 13.754 15.846 17.847 6.184 4.093 12.419 6.136 18.699 6.136 6.28 0 11.704-.476 16.274-1.423 4.565-.952 8.848-2.383 12.847-4.285 1.713-12.758 6.377-22.559 13.988-29.41-10.848-1.14-20.601-2.857-29.264-5.14-8.658-2.286-17.605-5.996-26.835-11.14-9.235-5.137-16.896-11.516-22.985-19.126-6.09-7.614-11.088-17.61-14.987-29.979-3.901-12.374-5.852-26.648-5.852-42.826 0-23.035 7.52-42.637 22.557-58.817-7.044-17.318-6.379-36.732 1.997-58.24 5.52-1.715 13.706-.428 24.554 3.853 10.85 4.283 18.794 7.952 23.84 10.994 5.046 3.041 9.089 5.618 12.135 7.708 17.705-4.947 35.976-7.421 54.818-7.421s37.117 2.474 54.823 7.421l10.849-6.849c7.419-4.57 16.18-8.758 26.262-12.565 10.088-3.805 17.802-4.853 23.134-3.138 8.562 21.509 9.325 40.922 2.279 58.24 15.036 16.18 22.559 35.787 22.559 58.817 0 16.178-1.958 30.497-5.853 42.966-3.9 12.471-8.941 22.457-15.125 29.979-6.191 7.521-13.901 13.85-23.131 18.986-9.232 5.14-18.182 8.85-26.84 11.136-8.662 2.286-18.415 4.004-29.263 5.146 9.894 8.562 14.842 22.077 14.842 40.539v60.237c0 3.422 1.19 6.279 3.572 8.562 2.379 2.279 6.136 2.95 11.276 1.995 44.163-14.653 80.185-41.062 108.068-79.226 27.88-38.161 41.825-81.126 41.825-128.906-.01-39.771-9.818-76.454-29.414-110.049z"
    />
  </svg>
)

// Laptop icon for local mode
export const LaptopIcon = legacyGlyph(GoraIcons.Laptop)

// Skill icon - toolbox with tools
export const SkillIcon = legacyGlyph(GoraIcons.SkillsIcon)

// Brain icon filled - for Models tab
export const BrainFilledIcon = legacyGlyph(GoraIcons.Brain)

// Flask icon filled - for Beta tab
export const FlaskFilledIcon = legacyGlyph(GoraIcons.ExperimentIcon)

// Bug icon filled - for Debug tab
export const BugFilledIcon = legacyGlyph(GoraIcons.Bug)

// Skill icon filled - toolbox with tools (filled version)
export const SkillIconFilled = legacyGlyph(GoraIcons.SkillsIcon)

// Review icon - checklist with checkmarks and magnifying glass
export const IconReview = legacyGlyph(GoraIcons.Review)

export const KeyFilledIcon = legacyGlyph(GoraIcons.Key)

export const SettingsFilledIcon = legacyGlyph(GoraIcons.PreferencesIcon)

export const IconLineNumbers = legacyGlyph(GoraIcons.LineNumbers)

export const AIPenIcon = legacyGlyph(GoraIcons.Pencil)

export const ThinkingIcon = legacyGlyph(GoraIcons.Brain)

export const MicrophoneIcon = legacyGlyph(GoraIcons.Microphone)

export const CloudIcon = legacyGlyph(GoraIcons.Cloud)

// Plugin icon filled - puzzle piece for Plugins tab
export const PluginFilledIcon = legacyGlyph(GoraIcons.PluginIcon)
