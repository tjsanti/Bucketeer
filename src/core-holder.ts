import type { StartupScreen } from "./startup.js";
import type { Bucketeer } from "./core/index.js";

type CoreState = Bucketeer | StartupScreen | { readonly status?: never; readonly reason: string; close?: never };

export class CoreHolder {
  constructor(private state: CoreState) {}

  get current(): CoreState {
    return this.state;
  }

  replace(next: CoreState): void {
    if (next === this.state) return;
    this.state.close?.();
    this.state = next;
  }

  close(): void {
    this.replace({ reason: "Server closed." });
  }
}
