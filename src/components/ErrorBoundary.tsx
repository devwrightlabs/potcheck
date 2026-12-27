import { Component, type ErrorInfo, type ReactNode } from 'react';
import { resetShelfStorage } from '../utils/shelfStore';

interface Props {
  children: ReactNode;
  onResetShelf?: () => void;
}

interface State {
  hasError: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is contained so bad stored data or render faults never blank the shelf.
  }

  handleRetry = () => {
    this.setState({ hasError: false });
  };

  handleResetData = () => {
    resetShelfStorage();
    this.props.onResetShelf?.();
    this.setState({ hasError: false });
  };

  render() {
    if (this.state.hasError) {
      return (
        <section
          role="alert"
          className="rounded-3xl border border-[#E7C7B4] bg-[#FFF8F4] p-5 text-[#1C2B22]"
        >
          <p className="text-xs font-bold uppercase tracking-wider text-[#8A3E22]">Shelf recovery</p>
          <h1 className="mt-1 text-xl font-bold">Something went wrong displaying this view.</h1>
          <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
            Corrupted local data can sometimes interrupt rendering. Try reloading this view, or reset the local shelf data on this device.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#1F4D3A] px-4 text-sm font-bold text-white"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={this.handleResetData}
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#C4653A] bg-white px-4 text-sm font-bold text-[#8A3E22]"
            >
              Reset shelf data
            </button>
          </div>
        </section>
      );
    }
    return this.props.children;
  }
}
