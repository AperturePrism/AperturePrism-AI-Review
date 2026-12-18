import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";

type Props = { children: ReactNode };
type State = { error: Error | null };

/**
 * 全局错误兜底（5.3）：此前任何页面渲染抛错都会把整个 React 树打白屏，用户
 * 只能强刷且丢失现场。边界捕获后给出可读面板 + 恢复按钮；错误对象写入 console
 * 便于反馈截图。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  private reset = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="p-4">
        <Card className="border-err/25">
          <CardHeader>
            <CardTitle>页面出错了</CardTitle>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            <p className="text-[13px] leading-relaxed text-muted">
              界面渲染遇到未预期的错误，其余功能不受影响。可尝试「重试」恢复当前页；
              若反复出现，请刷新页面或带着控制台里的报错信息反馈。
            </p>
            <pre className="rd-scroll max-h-60 overflow-auto rounded-lg border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap text-muted">
              {error.message}
            </pre>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={this.reset}>
                重试
              </Button>
              <Button variant="secondary" onClick={() => window.location.reload()}>
                刷新页面
              </Button>
            </div>
          </CardBody>
        </Card>
      </div>
    );
  }
}
