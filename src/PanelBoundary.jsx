import { Component } from 'react';

export default class PanelBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <section className="accounting-panel" role="alert">
      <p>This panel could not be displayed. Your saved data has not been changed.</p>
      <button className="outline-button" onClick={() => this.setState({ failed: false })}>Try again</button>
    </section>;
  }
}
