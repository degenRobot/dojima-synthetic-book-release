import { Component, type ReactNode } from 'react'

/**
 * Keeps a failure in one page from blanking the whole app: the header, nav and wallet
 * stay usable and the section says what failed. A new `resetKey` (the next route) tries again.
 */
export class ErrorBoundary extends Component<
  { scope: string; resetKey: string; children: ReactNode },
  { error?: Error }
> {
  state: { error?: Error } = {}
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidUpdate(previous: { resetKey: string }) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: undefined })
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <section className="desk-main" role="alert" data-testid="section-error">
        <h1>{this.props.scope} could not load.</h1>
        <p>{this.state.error.message}</p>
        <p>
          The rest of the app still works. <a href="#/overview">Back to the overview →</a>
        </p>
      </section>
    )
  }
}
