import { BudgetError } from "./types.js";

export type StartupAction = "retry" | "upgrade" | "restore" | "empty";

function confirmation(input: unknown) {
  return input && typeof input === "object" && "confirmation" in input ? input.confirmation : undefined;
}

export function readUpgradeAction(action: string, input: unknown) {
  if (action === "retry") return action;
  if (action === "upgrade" && confirmation(input) === "UPGRADE") return action;
  throw new BudgetError("invalid_input", "Type UPGRADE to upgrade without a backup.");
}

export function readRecoveryAction(action: string, input: unknown) {
  if (action === "empty") {
    if (confirmation(input) !== "EMPTY") throw new BudgetError("invalid_input", "Type EMPTY to start empty.");
    return { action } as const;
  }
  if (action === "restore" && input && typeof input === "object" && "id" in input && typeof input.id === "string" && input.id) {
    return { action, id: input.id } as const;
  }
  throw new BudgetError("invalid_input", "Choose a backup.");
}
