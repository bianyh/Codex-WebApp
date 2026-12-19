import { Component, type ReactNode } from "react";

type Props = { children: ReactNode; fallback?: ReactNode; resetKey?: unknown };

export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidUpdate(previous: Props, state: { failed: boolean }) {
    if (state.failed && this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (this.state.failed) {
      if (this.props.fallback !== undefined) return this.props.fallback;
      return (
        <main className="login-page">
          <section className="login-panel" role="alert">
            <h1>页面显示遇到问题</h1>
            <p>服务器上的对话不会因此停止。请重新加载页面恢复连接。</p>
            <button className="primary-button" onClick={() => location.reload()}>重新加载</button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}
