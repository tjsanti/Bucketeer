import type { Paused } from "./startup.js";
import type { Bucketeer } from "./core/index.js";

type CoreState = Bucketeer | Paused | { readonly reason: string };

export class CoreHolder {
  constructor(private state: CoreState) {}

  get current(): CoreState {
    return this.state;
  }

  replace(next: CoreState): void {
    if (next === this.state) return;
    if ("close" in this.state) this.state.close?.();
    this.state = next;
  }

  close(): void {
    this.replace({ reason: "Server closed." });
  }
}
