import { Component, type ReactNode } from "react"
import { AlertCircle } from "../../icons/gora"
import { Button } from "./button"
import { ReportBugButton } from "../../features/bug-report/report-bug-button"
import { useT } from "../../lib/i18n"

interface ErrorBoundaryProps {
  children: ReactNode
  viewerType?: string
  onReset?: () => void
}

interface ErrorBoundaryState {
  hasError: boolean
  error: Error | null
}

/** What the viewer shows, in the words of the UI (viewerType is an internal id) */
const VIEWER_NOUN: Record<string, string> = {
  image: "image",
  markdown: "document",
  file: "file",
}

function ViewerErrorFallback({ viewerType, message, onReset }: { viewerType?: string; message?: string; onReset: () => void }) {
  const t = useT()
  return (
    <div className="flex flex-col items-center justify-center h-full gap-3 p-4 text-center">
      <AlertCircle className="h-10 w-10 text-muted-foreground" />
      <p className="font-medium text-foreground">
        {t("core.viewerError.title", { noun: t(`core.viewerError.noun.${VIEWER_NOUN[viewerType ?? "file"] ?? "file"}`) })}
      </p>
      <p className="text-body text-muted-foreground max-w-[300px]">
        {message || t("core.viewerError.unexpected")}
      </p>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" onClick={onReset}>
          {t("common.retry")}
        </Button>
        <ReportBugButton error={message} className="h-8 px-3 rounded-md border border-input text-body text-foreground" />
      </div>
    </div>
  )
}

export class ViewerErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error(
      `[ViewerErrorBoundary] ${this.props.viewerType || "viewer"} crashed:`,
      error,
      errorInfo,
    )
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null })
    this.props.onReset?.()
  }

  render() {
    if (this.state.hasError) {
      return <ViewerErrorFallback viewerType={this.props.viewerType} message={this.state.error?.message} onReset={this.handleReset} />
    }

    return this.props.children
  }
}
