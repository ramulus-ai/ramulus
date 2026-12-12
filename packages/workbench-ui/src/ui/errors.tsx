// Error boundary: a failing surface shows its error in place instead of blanking the Workbench.
// Recognizes stale Web/H5 dynamic-import chunk failures and offers an actionable page reload.
import { type Locale, resolveLocalePreference, translateLoaded } from "@ramulus/i18n/runtime";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { useOptionalT } from "../i18n.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { isChunkLoadError, resetFailedLazyChunks } from "./lazy-chunk.tsx";

export interface ErrorBoundaryProps {
  children: ReactNode;
  label: string;
  retry: string;
  resetKey?: string | undefined;
  chunkTitle?: string | undefined;
  chunkBody?: string | undefined;
  chunkReload?: string | undefined;
  onReload?: (() => void) | undefined;
}

class ErrorBoundaryInner extends Component<
  ErrorBoundaryProps & { resolvedChunkTitle: string; resolvedChunkBody: string; resolvedChunkReload: string },
  { error: Error | null; key: string | undefined }
> {
  override state: { error: Error | null; key: string | undefined } = { error: null, key: undefined };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  static getDerivedStateFromProps(
    props: { resetKey?: string | undefined },
    state: { error: Error | null; key: string | undefined },
  ) {
    if (props.resetKey !== state.key) {
      if (state.error) resetFailedLazyChunks();
      return { error: null, key: props.resetKey };
    }
    return null;
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }
  private handleRetry = () => {
    resetFailedLazyChunks();
    this.setState({ error: null });
  };
  private handleReload = () => {
    if (this.props.onReload) {
      this.props.onReload();
      return;
    }
    globalThis.location?.reload();
  };
  override render() {
    if (!this.state.error) return this.props.children;
    const chunkError = isChunkLoadError(this.state.error);
    return (
      <div className="stage-empty" role="alert">
        <EmptyState
          surface="stage"
          scene="error"
          tone="error"
          title={chunkError ? this.props.resolvedChunkTitle : this.props.label}
          body={
            chunkError ? (
              <>
                <span>{this.props.resolvedChunkBody}</span>
                <br />
                <code className="dim es-err-detail">{this.state.error.message}</code>
              </>
            ) : (
              <code className="dim">{this.state.error.message}</code>
            )
          }
          actions={
            chunkError ? (
              <>
                <button type="button" className="btn primary sm" onClick={this.handleReload}>
                  {this.props.resolvedChunkReload}
                </button>
                <button type="button" className="btn sm" onClick={this.handleRetry}>
                  {this.props.retry}
                </button>
              </>
            ) : (
              <button type="button" className="btn sm" onClick={this.handleRetry}>
                {this.props.retry}
              </button>
            )
          }
        />
      </div>
    );
  }
}

function fallbackTranslator(locale: Locale) {
  return (key: "error.chunkTitle" | "error.chunkBody" | "error.chunkReload") => translateLoaded(locale, key);
}

export function ErrorBoundary(props: ErrorBoundaryProps) {
  const t = useOptionalT();
  const locale = resolveLocalePreference(typeof document !== "undefined" ? document.documentElement.lang : undefined);
  const resolveKey = t ?? fallbackTranslator(locale);
  const resolvedChunkTitle = props.chunkTitle ?? resolveKey("error.chunkTitle");
  const resolvedChunkBody = props.chunkBody ?? resolveKey("error.chunkBody");
  const resolvedChunkReload = props.chunkReload ?? resolveKey("error.chunkReload");

  return (
    <ErrorBoundaryInner
      {...props}
      resolvedChunkTitle={resolvedChunkTitle}
      resolvedChunkBody={resolvedChunkBody}
      resolvedChunkReload={resolvedChunkReload}
    />
  );
}
