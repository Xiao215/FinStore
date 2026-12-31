import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import '@fontsource-variable/fraunces';
import './theme.css';
// After theme.css, so the narrow-screen overrides win.
import './mobile.css';
// After the theme: the shell's rules (the phone layout above all) refine it.
import './shell.css';
// Last: the motion layer, and its reduced-motion switch, sit over everything.
import './motion.css';

// A render error anywhere used to leave a blank page with nothing to do but
// open the console. Now it says what happened and offers a way back.
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[FinStore] render failed:', error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="boot-fail">
        <h2>Something on this page broke</h2>
        <p>{String(this.state.error?.message || this.state.error)}</p>
        <div className="row" style={{ gap: 8, justifyContent: 'center' }}>
          <button className="btn primary" onClick={() => window.location.reload()}>Reload</button>
          <button className="btn" onClick={() => { window.location.href = '/'; }}>Go to Home</button>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById('root')).render(<ErrorBoundary><App /></ErrorBoundary>);
