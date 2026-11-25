export interface HubEvent {
  type: string;
  data?: unknown;
}

type Listener = (event: HubEvent) => void;

/** In-process fan-out that feeds the SSE endpoint. Adapters publish here; the UI subscribes. */
export class EventHub {
  private listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: HubEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not stop the others.
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }
}
