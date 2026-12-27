// The Buckets page for one month: groups and buckets in a table with each bucket's target, Spent and
// Available that month, the group menu with inline rename, the archived fold, and reordering (drag,
// Alt+arrows, and the phone Reorder state). Every change saves at once and offers Undo as an inverse
// operation. Amounts and every total come from the server in cents; formatting lives in core/money.
import type { BucketUpdates, Refreshed } from "../client.js";
import type { Bucket, BucketGroup, BucketMonth, BucketMonthView, BucketTable, Budget, GroupMonth, MonthSummary } from "../core/index.js";
import { formatMoney } from "../core/money.js";
import { describeChange } from "./add-take.js";
import { openBucketSheet } from "./bucket-sheet.js";
import { monthLabel, openBucketDialog } from "./bucket-dialog.js";
import { el, icon, messageOf, reportFailure, setNote, withVars } from "./dom.js";
import { openRainPreview, rainButton } from "./rain.js";
import { textInput, uid } from "./sheet.js";
import { createPills } from "./pill.js";
import { attachReorder, locate } from "./reorder.js";
import type { Layout, MoveKey, MoveTarget } from "./reorder.js";

/** Every bucket (for editing, ordering and the archived fold) and the month the page shows. */
interface BucketsData {
  table: BucketTable;
  month: BucketMonthView;
}

interface BucketsContext {
  client: BucketUpdates;
  budget: Budget;
  /** The month header, beside the page title. */
  monthHeader: HTMLElement;
  /** The server's current month: Make it rain is offered for it and later months only. */
  thisMonth: string;
  /** Re-reads the table and the month. Throws if the page was left meanwhile. */
  reload(reconnecting?: boolean, saved?: Refreshed<"buckets">): Promise<BucketsData>;
  snack(message: string, undo: () => Promise<void>): void;
  announce(message: string): void;
}

const phone = window.matchMedia("(max-width: 600px)");
// The compact table (no Spent, no pill): a row opens the bucket sheet instead of Edit.
const compact = window.matchMedia("(max-width: 760px)");
// Window and document listeners belong to the page on screen; a new page drops the old one's.
let pageListeners: AbortController | undefined;
const svgNs = "http://www.w3.org/2000/svg";

/**
 * A recurring bucket's vessel: an 18×22 bucket that fills with this month's assigned ÷ monthly amount, clamped
 * to 0–100%. Amber while filling, a soft green when the target is met.
 */
function vessel(assigned: number, amount: number): SVGSVGElement {
  const share = Math.max(0, Math.min(1, assigned / amount));
  const full = assigned >= amount;
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("class", full ? "vessel" : "vessel part");
  svg.setAttribute("viewBox", "0 0 18 22");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", full ? "Monthly target met" : `${Math.round(share * 100)}% of this month’s target assigned`);
  if (share > 0) {
    // The bucket's shape cut at the fill level: its walls taper from 2.1 at the rim (y 3) to 4.6 at the base (y 20.6).
    const top = 3;
    const bottom = 20.6;
    const y = bottom - share * (bottom - top);
    const inset = 2.1 + ((y - top) / (bottom - top)) * 2.5;
    const fill = document.createElementNS(svgNs, "path");
    fill.setAttribute("class", "vf");
    fill.setAttribute("d", `M${inset.toFixed(2)} ${y.toFixed(2)} L4.6 ${bottom} Q4.7 21 5.6 21 H12.4 Q13.3 21 13.4 ${bottom} L${(18 - inset).toFixed(2)} ${y.toFixed(2)} Z`);
    svg.append(fill);
  }
  for (const d of ["M2.1 3 L4.6 20.2 Q4.8 21 5.6 21 H12.4 Q13.2 21 13.4 20.2 L15.9 3", "M1 3 H17"]) {
    const path = document.createElementNS(svgNs, "path");
    path.setAttribute("class", "vl");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function grip(): HTMLElement {
  const span = el("span", { class: "grip", "data-grip": "", "aria-hidden": "true" });
  span.append(icon("grip"));
  return span;
}

const appendAll = (parent: HTMLElement, ...children: (Node | null)[]) => parent.append(...children.filter((child): child is Node => child !== null));
const dot = (colour: string) => withVars(el("span", { class: "dot", "aria-hidden": "true" }), { "--c": `var(--b-${colour})` });

function archivedDay(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

/**
 * This month's assigned against what the bucket wants each month: "$100.00 of $160.00 per month", the assigned figure
 * in bold. Exactly met: just "$160.00 per month". A recurring bucket's monthly amount and a goal's monthly share alike.
 */
function perMonth(assigned: number, wanted: number): HTMLElement {
  const amount = el("span", { class: "money" }, formatMoney(wanted, { symbol: true }));
  return assigned === wanted ? el("span", { class: "monthly-line num" }, amount, " per month")
    : el("span", { class: "monthly-line num" }, el("span", { class: "fund money" }, formatMoney(assigned, { symbol: true })), " of ", amount, " per month");
}

function target(bucket: BucketMonth): Node[] {
  if (bucket.type === "recurring" && bucket.amount !== null) return [vessel(bucket.assigned, bucket.amount), perMonth(bucket.assigned, bucket.amount)];
  if (bucket.type === "goal" && bucket.amount !== null && bucket.goalMonth) {
    const share = Math.max(0, Math.min(1, bucket.available / bucket.amount));
    const percent = Math.floor(share * 100);
    const goal = formatMoney(bucket.amount, { symbol: true });
    const when = monthLabel(bucket.goalMonth);
    return [
      el("span", { class: "goal" },
        withVars(el("span", { class: "bar", role: "img", "aria-label": `${percent}% saved toward a ${goal} goal` }), { "--c": `var(--b-${bucket.colour})`, "--p": `${(share * 100).toFixed(1)}%` }),
        el("span", { class: "pct num" }, `${percent}%`),
        el("span", { class: "gmeta num" }, "of ", el("span", { class: "money" }, goal), el("span", { class: "when" }, " ", el("span", { class: "sep" }, "·"), ` ${when}`))),
      el("span", { class: "goal-date num" }, `By ${when}`),
      // The month's share, on a line of its own: none once nothing is left to save.
      ...(bucket.monthlyShare ? [perMonth(bucket.assigned, bucket.monthlyShare)] : []),
    ];
  }
  return [el("span", { class: "sr-only" }, "No target")];
}

/**
 * The month's summary strip (ADR-0003): Ready to assign, largest, with small cents, violet or the overspent red
 * when negative; Make it rain beside it (absent for past months); then the month's Income, Assigned and Spent.
 */
/** Ready to assign's figure, with small cents. */
function readyParts(cents: number): (string | HTMLElement)[] {
  const ready = formatMoney(cents, { symbol: true });
  const dot = ready.lastIndexOf(".");
  return [ready.slice(0, dot), el("span", { class: "cents" }, ready.slice(dot))];
}

function renderSummary(summary: MonthSummary, rain: HTMLElement | null): HTMLElement {
  const stat = (name: string, label: string, cents: number) => el("div", { class: "stat" },
    el("span", { class: "label" }, icon(name, "sm"), label), el("span", { class: "figure num" }, formatMoney(cents, { symbol: true })));
  return el("section", { class: "card summary", "aria-label": "Month summary" },
    el("div", { class: `ready${summary.readyToAssign < 0 ? " neg" : ""}` },
      el("div", {},
        el("div", { class: "ready-label", id: "ready-label" }, icon("drop", "sm"), "Ready to assign"),
        el("div", { class: "ready-figure num", "aria-labelledby": "ready-label" }, ...readyParts(summary.readyToAssign))),
      rain,
      el("div", { class: "rain-layer", "aria-hidden": "true" })),
    stat("in", "Income", summary.income),
    stat("assign", "Assigned", summary.assigned),
    stat("receipt", "Spent", summary.spent));
}

export function createBucketsPage(ctx: BucketsContext) {
  const { client, budget } = ctx;
  const note = el("div", { class: "note", role: "alert" });
  const actions = el("div", { class: "head-actions" });
  const content = el("div", { class: "buckets-content" });
  const strip = el("div", { class: "summary-wrap" });
  const menu = el("div", { class: "gmenu", role: "menu", hidden: true });
  const root = el("div", { class: "page" }, el("div", { class: "page-row" }, el("h1", {}, "Buckets"), ctx.monthHeader, actions), strip, note, content, menu);

  let table: BucketTable = { groups: [], buckets: [] };
  let month: BucketMonthView = { summary: { month: "", readyToAssign: 0, income: 0, assigned: 0, spent: 0 }, groups: [], buckets: [] };
  type Rename = { kind: "renaming"; groupId: string; draft: string; error: string };
  type Mode = { kind: "idle" } | { kind: "reordering" } | Rename;
  let mode: Mode = { kind: "idle" };
  let archivedOpen = false;
  let movedKey: string | null = null;
  let busy = false;
  let menuFor: { group: BucketGroup; button: HTMLButtonElement } | null = null;
  pageListeners?.abort();
  pageListeners = new AbortController();
  const { signal } = pageListeners;

  const activeIn = (groupId: string) => table.buckets.filter((bucket) => !bucket.archived && bucket.groupId === groupId);
  const layout = (): Layout => layoutOf(table);
  const find = (selector: string) => root.querySelector<HTMLElement>(selector);
  const attr = (value: string) => CSS.escape(value);

  function focusKey(key: MoveKey, dir: -1 | 1 = -1): void {
    if (mode.kind === "reordering") {
      const buttons = [...root.querySelectorAll<HTMLElement>(`.mv[data-kind="${key.kind}"][data-id="${attr(key.id)}"]`)];
      (buttons.find((button) => button.dataset.dir === String(dir) && button.getAttribute("aria-disabled") !== "true") ?? buttons.find((button) => button.getAttribute("aria-disabled") !== "true") ?? buttons[0])?.focus();
      return;
    }
    find(key.kind === "group" ? `.more-btn[data-group-id="${attr(key.id)}"]` : `.name-btn[data-bucket-id="${attr(key.id)}"]`)?.focus();
  }

  /** A failed read can be transient. A failure drawing what we read is a bug. */
  async function reloadAndRender(reconnecting = false, saved?: Refreshed<"buckets">): Promise<boolean> {
    let next: BucketsData;
    try {
      next = await ctx.reload(reconnecting, saved);
    } catch {
      return false;
    }
    try {
      render(next);
    } catch (error) {
      console.error(error);
      return false;
    }
    return true;
  }

  /** After a successful write, tell the user it saved even if we cannot show the result. */
  async function refresh(saved?: Refreshed<"buckets">, focusBucketId?: string): Promise<boolean> {
    if (!(await reloadAndRender(false, saved))) {
      if (root.isConnected) setNote(note, "Your change was saved, but the buckets could not refresh. Reload to see it.");
      return false;
    }
    setNote(note, null);
    if (focusBucketId) focusKey({ kind: "bucket", id: focusBucketId });
    return true;
  }

  // ----- Add / take -----
  // Changes made on this page, newest last, for Cmd/Ctrl+Z; each runs its Undo at most once.
  const changes: { undo: () => Promise<void>; used: boolean }[] = [];
  let flashId: string | null = null;

  /** Assigns (+) or takes (−) for the month shown; resolves to the refusal's message, if any. */
  async function changeMoney(bucket: BucketMonth, delta: number): Promise<string | null> {
    const key = month.summary.month;
    let saved;
    try {
      saved = await client.assign(bucket.id, { month: key, amount: delta });
    } catch (error) {
      return messageOf(error);
    }
    try {
      await showSavedChange(bucket, delta, key, saved.page);
    } catch (error) {
      console.error(error);
      try {
        if (root.isConnected) setNote(note, "Your change was saved, but the confirmation failed. Reload to check your balances.");
      } catch (noteError) {
        console.error(noteError);
      }
    }
    return null;
  }

  async function showSavedChange(bucket: BucketMonth, delta: number, key: string, page: Refreshed<"buckets">): Promise<void> {
    flashId = bucket.id;
    const redrawn = await refresh(page);
    const text = describeChange(bucket.name, delta);
    const change = {
      used: false,
      async undo() {
        if (change.used) return;
        change.used = true;
        let undone;
        try {
          undone = await client.assign(bucket.id, { month: key, amount: -delta });
        } catch (error) {
          change.used = false;
          throw error;
        }
        flashId = bucket.id;
        // A page that could not redraw still shows the old figures, so they are not announced.
        const now = (await refresh(undone.page)) ? month.buckets.find((candidate) => candidate.id === bucket.id) : undefined;
        ctx.announce(now ? `Undone. ${bucket.name} is back to ${formatMoney(now.available, { symbol: true })} available.` : `Undone. ${text}.`);
      },
    };
    changes.push(change);
    ctx.snack(`${text}.`, change.undo);
    const after = redrawn ? month.buckets.find((candidate) => candidate.id === bucket.id) : undefined;
    if (!after) ctx.announce(`${text}.`);
    else ctx.announce(`${text}. ${bucket.name} now has ${formatMoney(after.available, { symbol: true })} available. Ready to assign ${formatMoney(month.summary.readyToAssign, { symbol: true })}.`);
  }

  const pills = createPills({
    readyToAssign: () => month.summary.readyToAssign,
    apply: changeMoney,
    failed: (message) => setNote(note, message),
    previewReady(cents) {
      const figure = strip.querySelector<HTMLElement>(".ready-figure");
      if (!figure) return;
      const shown = cents ?? month.summary.readyToAssign;
      figure.replaceChildren(...readyParts(shown));
      figure.classList.toggle("is-preview", cents !== null);
      figure.closest(".ready")?.classList.toggle("neg", shown < 0);
    },
  });

  // Cmd/Ctrl+Z undoes the latest add or take: outside fields (where it is the field's own undo), or in an empty pill.
  document.addEventListener("keydown", (event) => {
    if (!root.isConnected || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "z") return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    const emptyPill = target instanceof HTMLInputElement && target.classList.contains("pill-in") && target.value === "";
    if (target?.closest("input, textarea, select, [contenteditable]") && !emptyPill) return;
    if (document.querySelector("dialog[open]")) return;
    const change = changes.findLast((candidate) => !candidate.used);
    if (!change) return;
    event.preventDefault();
    change.undo().catch((error: unknown) => setNote(note, messageOf(error)));
  }, { signal });

  function openMoneySheet(bucket: BucketMonth, opener: HTMLElement): void {
    openBucketSheet({
      bucket,
      readyToAssign: month.summary.readyToAssign,
      apply: (delta) => changeMoney(bucket, delta),
      edit: () => openEdit(bucket.id),
      returnFocus: () => find(`.name-btn[data-bucket-id="${attr(bucket.id)}"]`) ?? (opener.isConnected ? opener : null),
    });
  }

  const dialogContext = { client, budget, thisMonth: ctx.thisMonth, table: () => table, refresh, snack: ctx.snack };
  const addButtonFocus = () => find("[data-add]") ?? find("h1");

  function openAdd(groupId?: string, opener?: HTMLElement): void {
    closeMenu(false);
    openBucketDialog(dialogContext, { ...(groupId ? { groupId } : {}), returnFocus: () => (opener?.isConnected ? opener : addButtonFocus()) });
  }

  function openEdit(id: string): void {
    // The dialog works on the bucket as it is now (its Available this month), whatever month is shown.
    const bucket = table.buckets.find((candidate) => candidate.id === id);
    if (!bucket) return;
    closeMenu(false);
    openBucketDialog(dialogContext, { bucket, returnFocus: () => find(`.name-btn[data-bucket-id="${attr(bucket.id)}"]`) ?? addButtonFocus() });
  }

  // ----- Moves -----
  function positionMessage(key: MoveKey): string {
    const where = locate(layout(), key);
    if (key.kind === "group") return `${table.groups[where!.index]!.name} group moved to position ${where!.index + 1} of ${table.groups.length}.`;
    const bucket = table.buckets.find((b) => b.id === key.id)!;
    const group = table.groups.find((g) => g.id === where?.groupId);
    return `${bucket.name} moved to ${group?.name ?? ""}, position ${(where?.index ?? 0) + 1} of ${activeIn(group?.id ?? "").length}.`;
  }

  const nameOf = (key: MoveKey) => key.kind === "group"
    ? table.groups.find((group) => group.id === key.id)?.name ?? ""
    : table.buckets.find((bucket) => bucket.id === key.id)?.name ?? "";
  const groupName = (id: string | undefined) => table.groups.find((group) => group.id === id)?.name ?? "";

  /** With `from`, an Undo, the server refuses if it has moved from there since. */
  function send(key: MoveKey, to: MoveTarget, from?: MoveTarget) {
    if (key.kind === "group") return client.moveGroup(key.id, { index: to.index, ...(from && { from: from.index }) });
    return client.moveBucket(key.id, { groupId: to.groupId!, index: to.index, ...(from && { from: { groupId: from.groupId!, index: from.index } }) });
  }

  async function move(key: MoveKey, to: MoveTarget, dir: -1 | 1): Promise<void> {
    if (busy) return;
    busy = true;
    closeMenu(false);
    const from = locate(layout(), key);
    const name = nameOf(key);
    try {
      if (!from) return;
      let page;
      try {
        ({ page } = await send(key, to));
      } catch (error) {
        // Nothing moved. Show the table as the server has it now (the target may be gone), keeping the message.
        const message = messageOf(error);
        await reloadAndRender();
        setNote(note, message);
        focusKey(key, dir);
        return;
      }
      movedKey = `${key.kind}:${key.id}`;
      const redrawn = await refresh(page);
      focusKey(key, dir);
      const upDown = dir < 0 ? "up" : "down";
      const message = key.kind === "group" ? `Moved the ${name} group ${upDown}.`
        : from.groupId === to.groupId ? `Moved ${name} ${upDown}.` : `Moved ${name} to ${groupName(to.groupId)}.`;
      ctx.snack(message, async () => {
        const backAt = await send(key, from, to);
        movedKey = `${key.kind}:${key.id}`;
        const back = await refresh(backAt.page);
        focusKey(key, dir < 0 ? 1 : -1);
        ctx.announce(back ? positionMessage(key) : `Moved ${name} back.`);
      });
      // After the snackbar, so the position is what the live region ends up saying. A table that could not
      // be re-read does not know the new position.
      ctx.announce(redrawn ? positionMessage(key) : message);
    } catch (error) {
      setNote(note, messageOf(error));
    } finally {
      busy = false;
    }
  }

  const reorder = attachReorder(content, {
    layout,
    move: (key, to, dir) => reportFailure(move(key, to, dir), note),
    atEdge: (key, dir) => ctx.announce(`${key.kind === "group" ? `${nameOf(key)} group` : nameOf(key)} is already ${dir < 0 ? "first" : "last"}.`),
    dragStarted: () => closeMenu(false),
  });

  // ----- Group menu -----
  function closeMenu(refocus: boolean): void {
    if (!menuFor) return;
    const { button } = menuFor;
    menu.hidden = true;
    menuFor = null;
    button.setAttribute("aria-expanded", "false");
    if (refocus && button.isConnected) button.focus();
  }

  function openMenu(group: BucketGroup, button: HTMLButtonElement): void {
    closeMenu(false);
    const items: [string, string, () => void][] = [
      ["plus", `Add bucket to ${group.name}`, () => openAdd(group.id, button)],
      ["pencil", "Rename group", () => startRename(group)],
    ];
    if (activeIn(group.id).length === 0) items.push(["trash", "Delete group", () => reportFailure(deleteGroup(group), note)]);
    menu.setAttribute("aria-label", `${group.name} group`);
    menu.replaceChildren(...items.map(([glyph, text, run]) => {
      const item = el("button", { type: "button", role: "menuitem", tabindex: "-1" }, icon(glyph), el("span", {}, text));
      item.addEventListener("click", () => {
        closeMenu(false);
        run();
      });
      return item;
    }));
    menu.hidden = false;
    menuFor = { group, button };
    placeMenu();
    button.setAttribute("aria-expanded", "true");
    menu.querySelector("button")?.focus();
  }

  /** Keeps the menu beside its button, flipping above it when there is no room below. */
  function placeMenu(): void {
    if (!menuFor) return;
    const box = menuFor.button.getBoundingClientRect();
    if (box.bottom < 0 || box.top > window.innerHeight) return closeMenu(false);
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const top = box.bottom + 4 + height <= window.innerHeight - 12 ? box.bottom + 4 : box.top - height - 4;
    menu.style.left = `${Math.max(12, Math.min(box.left, window.innerWidth - width - 12))}px`;
    menu.style.top = `${Math.max(12, Math.min(top, window.innerHeight - height - 12))}px`;
  }

  menu.addEventListener("keydown", (event) => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>("button")];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") items[(index + 1) % items.length]?.focus();
    else if (event.key === "ArrowUp") items[(index - 1 + items.length) % items.length]?.focus();
    else if (event.key === "Home") items[0]?.focus();
    else if (event.key === "End") items.at(-1)?.focus();
    else if (event.key === "Escape") closeMenu(true);
    else if (event.key === "Tab") { closeMenu(true); return; }
    else return;
    event.preventDefault();
  });
  document.addEventListener("pointerdown", (event) => {
    if (menuFor && event.target instanceof Element && !menu.contains(event.target) && !event.target.closest(".more-btn")) closeMenu(false);
  }, { signal });
  window.addEventListener("resize", () => closeMenu(false), { signal });
  window.addEventListener("scroll", placeMenu, { passive: true, signal });

  async function deleteGroup(group: BucketGroup): Promise<void> {
    const index = table.groups.findIndex((g) => g.id === group.id);
    try {
      await refresh((await client.deleteGroup(group.id)).page);
      const next = table.groups[Math.min(index, table.groups.length - 1)];
      if (next) focusKey({ kind: "group", id: next.id });
      else addButtonFocus()?.focus();
      ctx.announce(`Deleted the ${group.name} group.`);
    } catch (error) {
      setNote(note, messageOf(error));
    }
  }

  // ----- Rename in the row -----
  function startRename(group: BucketGroup): void {
    render({ table, month }, { kind: "renaming", groupId: group.id, draft: group.name, error: "" });
    const input = find(".rn input") as HTMLInputElement | null;
    input?.focus();
    input?.select();
  }

  function cancelRename(): void {
    if (mode.kind !== "renaming") return;
    const id = mode.groupId;
    render({ table, month }, { kind: "idle" });
    focusKey({ kind: "group", id });
  }

  function focusAfterRename(groupId: string): void {
    if (mode.kind === "renaming") find(".rn input")?.focus();
    else focusKey({ kind: "group", id: groupId });
  }

  async function commitRename(): Promise<void> {
    if (mode.kind !== "renaming" || busy) return;
    const submitted = mode;
    const { groupId, draft } = submitted;
    const group = table.groups.find((g) => g.id === groupId);
    if (!group) return cancelRename();
    if (draft.trim() === group.name) return cancelRename();
    busy = true;
    try {
      const saved = await client.renameGroup(groupId, { name: draft });
      if (mode === submitted) mode = { kind: "idle" };
      // The rename saved either way; without a fresh table, show the saved name in the one we have.
      if (!(await refresh(saved.page))) render({ table: { ...table, groups: table.groups.map((g) => (g.id === groupId ? saved : g)) }, month });
      focusAfterRename(groupId);
      ctx.snack(`Renamed ${group.name} to ${saved.name}.`, async () => {
        await refresh((await client.renameGroup(groupId, { name: group.name, from: saved.name })).page);
        focusAfterRename(groupId);
      });
    } catch (error) {
      if (mode !== submitted) {
        setNote(note, messageOf(error));
        return;
      }
      submitted.error = messageOf(error);
      render({ table, month });
      (find(".rn input") as HTMLInputElement | null)?.focus();
    } finally {
      busy = false;
    }
  }

  function renameCell(state: Rename): HTMLElement {
    const input = textInput(uid("rn"), state.draft);
    const errorId = uid("rn-err");
    if (state.error) {
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", errorId);
    }
    input.addEventListener("input", () => { state.draft = input.value; });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); reportFailure(commitRename(), note); }
      else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelRename(); }
    });
    const save = el("button", { class: "mv", type: "button", "aria-label": "Save group name" }, icon("check"));
    save.addEventListener("click", () => reportFailure(commitRename(), note));
    const cancel = el("button", { class: "mv", type: "button", "aria-label": "Cancel" }, icon("x"));
    cancel.addEventListener("click", cancelRename);
    const label = el("label", { class: "sr-only", for: input.id }, "Group name");
    const error = state.error ? el("span", { class: "rn-err", id: errorId, role: "alert" }, icon("alert", "sm"), el("span", {}, state.error)) : null;
    return el("div", { class: "c gcell", role: "rowheader", "aria-colspan": "2" }, el("div", { class: "rn" }, label, input, save, cancel, error));
  }

  // ----- Restore -----
  async function restore(bucket: Bucket, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    try {
      await refresh((await client.restoreBucket(bucket.id)).page);
      (find(".archived li button") ?? find(".archived summary") ?? find(`.name-btn[data-bucket-id="${attr(bucket.id)}"]`))?.focus();
      ctx.announce(`Restored ${bucket.name}.`);
    } catch (error) {
      button.disabled = false;
      setNote(note, messageOf(error));
    }
  }

  // ----- Rendering -----
  function moveButtons(kind: "group" | "bucket", id: string, label: string, first: boolean, last: boolean): HTMLElement {
    const button = (dir: -1 | 1, disabled: boolean) => {
      const b = el("button", {
        class: "mv", type: "button", "data-kind": kind, "data-id": id, "data-dir": String(dir),
        "aria-label": `Move ${label} ${dir < 0 ? "up" : "down"}`, "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown",
        ...(disabled ? { "aria-disabled": "true" } : {}),
      }, icon(dir < 0 ? "up" : "dn"));
      return b;
    };
    return el("div", { class: "c ctl", role: "cell" }, button(-1, first), button(1, last));
  }

  function groupRow(group: BucketGroup, totals: GroupMonth | undefined, index: number): HTMLElement {
    const buckets = activeIn(group.id);
    const rename = mode.kind === "renaming" && mode.groupId === group.id ? mode : null;
    const row = el("div", { class: `bgroup${rename ? " renaming" : ""}${movedKey === `group:${group.id}` ? " moved" : ""}`, role: "row", "data-group-id": group.id });
    if (rename) row.append(renameCell(rename));
    else {
      const more = mode.kind === "reordering" ? null : el("button", {
        class: "more-btn", type: "button", "data-group-id": group.id, "aria-haspopup": "menu", "aria-expanded": "false",
        "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown", "aria-label": `${group.name} group actions`,
      }, icon("more"));
      more?.addEventListener("click", () => {
        if (menuFor?.group.id === group.id) closeMenu(true);
        else openMenu(group, more);
      });
      row.append(el("div", { class: "c gcell", role: "rowheader", "aria-colspan": compact.matches ? undefined : "2" }, grip(), el("span", { class: "gname" }, group.name), el("span", { class: "gcount" }, String(buckets.length)), more));
    }
    appendAll(row,
      el("div", { class: "c det", role: "cell" }),
      el("div", { class: "c num spent", role: "cell" }, formatMoney(totals?.spent ?? 0)),
      el("div", { class: "c take", role: "cell" }),
      el("div", { class: "c num avail", role: "cell" }, formatMoney(totals?.available ?? 0)),
      mode.kind === "reordering" ? moveButtons("group", group.id, `${group.name} group`, index === 0, index === table.groups.length - 1) : null,
      el("div", { class: "c go", "aria-hidden": "true" }));
    return row;
  }

  function figures(bucket: BucketMonth, take: HTMLElement): HTMLElement[] {
    const over = bucket.available < 0;
    const available = el("div", { class: `c num avail${flashId === bucket.id ? " flash" : ""}`, role: "cell" },
      el("span", { class: "fig" }, formatMoney(bucket.available)), over ? el("span", { class: "sr-only" }, " overspent") : null);
    return [
      el("div", { class: "c det", role: "cell" }, ...target(bucket)),
      el("div", { class: "c num spent", role: "cell" }, formatMoney(bucket.spent)),
      take,
      available,
    ];
  }

  const rowClass = (bucket: BucketMonth) => `brow${bucket.type === "goal" ? " is-goal" : bucket.type === "plain" ? " is-plain" : ""}${bucket.available < 0 ? " is-over" : ""}`;

  function bucketRow(bucket: BucketMonth, first: boolean, last: boolean): HTMLElement {
    const row = el("div", { class: `${rowClass(bucket)}${movedKey === `bucket:${bucket.id}` ? " moved" : ""}`, role: "row", "data-bucket-id": bucket.id });
    let label: HTMLElement;
    if (mode.kind === "reordering") label = el("span", { class: "name" }, bucket.name);
    else {
      // On the compact table the row opens the bucket sheet's Add / take tab (Edit is in its head).
      const sheet = compact.matches;
      label = el("button", {
        class: "name-btn", type: "button", "data-bucket-id": bucket.id, "aria-haspopup": "dialog",
        "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown", "aria-label": sheet ? bucket.name : `Edit ${bucket.name}`,
      }, el("span", { class: "name" }, bucket.name));
      label.addEventListener("click", () => {
        if (compact.matches) openMoneySheet(bucket, label);
        else openEdit(bucket.id);
      });
    }
    appendAll(row,
      el("div", { class: "c bname", role: "rowheader" }, grip(), dot(bucket.colour), label),
      ...figures(bucket, mode.kind === "reordering" ? el("div", { class: "c take", role: "cell" }) : pills.cell(bucket)),
      mode.kind === "reordering" ? moveButtons("bucket", bucket.id, bucket.name, first, last) : null,
      el("div", { class: "c go", "aria-hidden": "true" }, mode.kind === "reordering" ? null : icon("right", "sm")));
    return row;
  }

  /** An archived bucket with activity this month: shown for its figures, but it can't be edited or moved. */
  function archivedRow(bucket: BucketMonth): HTMLElement {
    const row = el("div", { class: `${rowClass(bucket)} is-archived`, role: "row" });
    appendAll(row,
      el("div", { class: "c bname", role: "rowheader" }, el("span", { class: "grip-space", "aria-hidden": "true" }), dot(bucket.colour),
        el("span", { class: "name" }, bucket.name), el("span", { class: "tag" }, "Archived")),
      ...figures(bucket, el("div", { class: "c take", role: "cell" })),
      mode.kind === "reordering" ? el("div", { class: "c ctl", role: "cell" }) : null,
      el("div", { class: "c go", "aria-hidden": "true" }));
    return row;
  }

  /**
   * One table whose groups each sit on a card of their own, with the page showing between them. Each group is a
   * row group (its row, its buckets, its archived rows); the column headers are a row group atop the first card.
   */
  function renderTable(): HTMLElement {
    const head = el("div", { class: "bhead", role: "row" },
      el("div", { class: "c", role: "columnheader" }, "Bucket"),
      el("div", { class: "c det", role: "columnheader" }, "Target or goal"),
      el("div", { class: "c num spent", role: "columnheader" }, "Spent"),
      el("div", { class: "c take", role: "columnheader" }, "Add / take"),
      el("div", { class: "c num avail", role: "columnheader" }, "Available"),
      mode.kind === "reordering" ? el("div", { class: "c ctl", role: "columnheader" }, el("span", { class: "sr-only" }, "Move")) : null,
      el("div", { class: "c go", "aria-hidden": "true" }));
    const section = (...rows: HTMLElement[]) => el("div", { class: "bsection", role: "rowgroup" }, ...rows);
    const groups = table.groups;
    const shown = new Map(month.buckets.map((bucket) => [bucket.id, bucket]));
    const archivedIn = (groupId: string | null) => month.buckets.filter((bucket) => bucket.archived && bucket.groupId === groupId);
    const cards = groups.map((group, groupIndex) => {
      const rows = [groupRow(group, month.groups.find((totals) => totals.id === group.id), groupIndex)];
      const buckets = activeIn(group.id).map((bucket) => shown.get(bucket.id)).filter((bucket): bucket is BucketMonth => bucket !== undefined);
      const archived = archivedIn(group.id);
      if (!buckets.length && !archived.length) {
        rows.push(el("div", { class: "bempty", role: "row", "data-group-id": group.id },
          el("div", { class: "c", role: "cell" }, "No buckets"),
          el("div", { class: "c det", role: "cell" }),
          el("div", { class: "c spent", role: "cell" }),
          el("div", { class: "c take", role: "cell" }),
          el("div", { class: "c avail", role: "cell" }),
          mode.kind === "reordering" ? el("div", { class: "c ctl", role: "cell" }) : null,
          el("div", { class: "c go", "aria-hidden": "true" })));
      }
      rows.push(...buckets.map((bucket, index) => bucketRow(bucket,
        groupIndex === 0 && index === 0,
        groupIndex === groups.length - 1 && index === buckets.length - 1)));
      rows.push(...archived.map(archivedRow));
      return [section(...rows)];
    });
    // An archived bucket whose group was deleted still shows its month, on a card after every group. Reorder
    // hides archived rows, so it leaves that card out.
    const orphans = mode.kind === "reordering" ? [] : archivedIn(null);
    if (orphans.length) cards.push([section(...orphans.map(archivedRow))]);
    const [first = [], ...rest] = cards;
    return el("div", { class: `btable${mode.kind === "reordering" ? " reordering" : ""}`, role: "table", "aria-label": "Buckets" },
      ...[[section(head), ...first], ...rest].map((sections) => el("div", { class: "card bcard" }, ...sections)));
  }

  function renderArchived(archived: Bucket[]): HTMLElement {
    const list = el("ul", {}, ...archived.map((bucket) => {
      const button = el("button", { class: "btn btn-quiet", type: "button", "aria-label": `Restore ${bucket.name}` }, "Restore");
      button.addEventListener("click", () => reportFailure(restore(bucket, button), note));
      const group = table.groups.find((g) => g.id === bucket.groupId);
      const meta = [group?.name, `Archived ${archivedDay(bucket.archivedAt)}`].filter(Boolean).join(" · ");
      return el("li", {}, dot(bucket.colour), el("span", { class: "an" }, el("strong", {}, bucket.name), el("small", {}, meta)), button);
    }));
    const details = el("details", { class: "archived", open: archivedOpen },
      el("summary", {}, `Archived buckets · ${archived.length}`, icon("down", "sm")), el("div", { class: "card" }, list));
    details.addEventListener("toggle", () => { archivedOpen = details.open; });
    return details;
  }

  function renderActions(empty: boolean): void {
    if (empty) {
      actions.replaceChildren();
      return;
    }
    if (mode.kind === "reordering") {
      const done = el("button", { class: "btn btn-primary", type: "button", "aria-pressed": "true", "data-reorder": "" }, "Done");
      done.addEventListener("click", () => setReordering(false));
      actions.replaceChildren(done);
      return;
    }
    const toggle = el("button", { class: "icon-btn reorder-btn", type: "button", "aria-pressed": "false", "aria-label": "Reorder", "data-reorder": "" }, icon("updown"));
    toggle.addEventListener("click", () => setReordering(true));
    const add = el("button", { class: "btn btn-secondary", type: "button", "data-add": "" }, icon("plus"), "Add bucket");
    add.addEventListener("click", () => openAdd(undefined, add));
    actions.replaceChildren(toggle, add);
  }

  function setReordering(on: boolean): void {
    reorder.cancel();
    render({ table, month }, { kind: on ? "reordering" : "idle" });
    find("[data-reorder]")?.focus();
  }

  phone.addEventListener("change", () => {
    reorder.cancel();
    if (!phone.matches && mode.kind === "reordering") {
      render({ table, month }, { kind: "idle" });
    }
  }, { signal });
  // The row's label and what a tap opens follow the layout.
  compact.addEventListener("change", () => render({ table, month }), { signal });

  function openRain(): void {
    closeMenu(false);
    reportFailure(openRainPreview({
      client, budget, month: month.summary.month, readyToAssign: month.summary.readyToAssign, buckets: month.buckets,
      refresh, snack: ctx.snack,
      returnFocus: () => find(".btn-rain") ?? find("h1"),
      layer: () => find(".rain-layer"),
    }), note);
  }

  /**
   * Draws `next`, all or nothing: if building the page throws, the page keeps showing what it showed, and the
   * data the rest of the page reads stays the data it shows.
   */
  function render(next: BucketsData, requested: Mode = mode): void {
    const empty = !next.table.groups.length && next.table.buckets.every(bucket => bucket.archived);
    // A refresh can empty the table or race the phone breakpoint event.
    const exitReorder = requested.kind === "reordering" && (empty || !phone.matches);
    draw(next, exitReorder ? { kind: "idle" } : requested, empty);
  }

  function draw(next: BucketsData, nextMode: Mode, empty: boolean): void {
    const shown = { table, month, mode, archivedOpen };
    closeMenu(false);
    let main: HTMLElement;
    let summary: HTMLElement;
    let archivedList: HTMLElement[];
    try {
      table = next.table;
      month = next.month;
      mode = nextMode;
      const archived = table.buckets.filter((bucket) => bucket.archived)
        .sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
      if (!archived.length) archivedOpen = false;
      if (empty) {
        const add = el("button", { class: "btn btn-primary", type: "button", "data-add": "" }, icon("plus"), "Add bucket");
        add.addEventListener("click", () => openAdd(undefined, add));
        const big = icon("bucket");
        big.classList.add("big");
        main = el("div", { class: "bempty-state" }, big, el("strong", {}, "No buckets yet"), add);
      } else {
        main = renderTable();
      }
      summary = renderSummary(month.summary, month.summary.month >= ctx.thisMonth ? rainButton(openRain) : null);
      archivedList = archived.length ? [renderArchived(archived)] : [];
    } catch (error) {
      ({ table, month, mode, archivedOpen } = shown);
      throw error;
    }
    renderActions(empty);
    const focusedPill = pills.capture(root);
    const naming = find(".rn input:focus") as HTMLInputElement | null;
    strip.replaceChildren(summary);
    content.replaceChildren(main, ...archivedList);
    pills.restore(root, focusedPill);
    if (naming) {
      const input = find(".rn input") as HTMLInputElement | null;
      input?.focus();
      input?.setSelectionRange(naming.selectionStart, naming.selectionEnd);
    }
    movedKey = null;
    flashId = null;
  }

  return {
    root,
    render,
    async reconnect(read?: Refreshed<"buckets">) {
      if (!await reloadAndRender(true, read)) return false;
      setNote(note, null);
      return true;
    },
  };
}

function layoutOf(table: BucketTable): Layout {
  return {
    groups: table.groups.map((group) => ({
      id: group.id,
      bucketIds: table.buckets.filter((bucket) => !bucket.archived && bucket.groupId === group.id).map((bucket) => bucket.id),
    })),
  };
}
