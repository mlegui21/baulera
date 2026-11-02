import { openDB } from "idb";
import {
  empty,
  project,
  reduce,
  key,
  type Inventory,
  type Operation,
} from "./domain";
export type Snapshot = {
  document: Inventory;
  revision: number;
  updated_at?: string;
  updated_by?: string;
};
export type Local = {
  owner: string;
  ready: boolean;
  base: Snapshot;
  queue: Operation[];
  conflict: Snapshot | null;
  lastSync: string | null;
  backups?: { at: string; local: Inventory; shared: Snapshot }[];
};
const db = openDB("la-baulera-v1", 1, {
  upgrade(d) {
    d.createObjectStore("state");
  },
});
export const initial = (owner: string): Local => ({
  owner,
  ready: false,
  base: { document: empty(), revision: 0 },
  queue: [],
  conflict: null,
  lastSync: null,
});
export async function read(owner: string): Promise<Local> {
  return (await (await db).get("state", owner)) || initial(owner);
}
export async function write(state: Local) {
  await (await db).put("state", state, state.owner);
}
export async function clear(owner: string) {
  await (await db).delete("state", owner);
}
export function view(state: Local) {
  return project(state.base.document, state.queue);
}
export function enqueue(state: Local, op: Operation) {
  reduce(view(state), op);
  return { ...state, queue: [...state.queue, op] };
}
// Rebase only independent changes. A changed lot or shopping entry requires review.
export function rebase(local: Local, snapshot: Snapshot): Local | null {
  if (snapshot.revision <= local.base.revision) return null;
  let before = local.base.document, after = snapshot.document;
  const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  try {
    for (const op of local.queue) {
      const a = op.action;
      if (a.type === "replace") return null;
      if (a.type === "expiry-window" && (before.expiryDays ?? 30) !== (after.expiryDays ?? 30)) return null;
      if ("id" in a && !equal(before.lots.find(l => l.id === a.id), after.lots.find(l => l.id === a.id))) return null;
      if (a.type === "receive" && after.lots.some(l => l.id === a.lot.id)) return null;
      if ("group" in a && !equal(before.shopping.find(x => key(x.group) === key(a.group)), after.shopping.find(x => key(x.group) === key(a.group)))) return null;
      before = reduce(before, op);
      after = reduce(after, op);
    }
    return {...local, base:snapshot, conflict:null};
  } catch { return null; }
}
export type Remote = {
  read: () => Promise<Snapshot>;
  commit: (
    base: Snapshot,
    op: Operation,
    next: Inventory,
  ) => Promise<{ status: "ok" | "conflict"; snapshot: Snapshot }>;
};
// Serialize sync across tabs, but never hold the local write lock during a network request.
// Entries appended while an upload is in flight survive its acknowledgment.
export async function sync(
  owner: string,
  remote: Remote,
  persist = write,
  load = read,
  guard: <T>(f: () => Promise<T>) => Promise<T> = (f) => f(),
) {
  for (;;) {
    const local = await guard(() => load(owner));
    if (local.conflict) {
      const merged = await guard(async () => {
        const current = await load(owner);
        if (!current.conflict) return current;
        const next = rebase(current, current.conflict);
        if (next) await persist(next);
        return next;
      });
      if (!merged) return local;
      continue;
    }
    if (!local.queue.length) {
      const snapshot = await remote.read();
      return guard(async () => {
        const current = await load(owner);
        if (current.conflict) return current;
        if (current.queue.length) {
          if (snapshot.revision !== current.base.revision)
            Object.assign(current, rebase(current, snapshot) || {conflict:snapshot});
        } else current.base = snapshot;
        current.ready = true;
        current.lastSync = new Date().toISOString();
        await persist(current);
        return current;
      });
    }
    const op = local.queue[0],
      result = await remote.commit(
        local.base,
        op,
        reduce(local.base.document, op),
      );
    const current = await guard(async () => {
      const current = await load(owner);
      if (current.queue[0]?.id !== op.id)
        throw Error(
          "La cola cambió durante la sincronización. Volvé a intentarlo.",
        );
      if (result.status === "conflict") Object.assign(current, rebase(current, result.snapshot) || {conflict:result.snapshot});
      else {
        current.base = result.snapshot;
        current.ready = true;
        current.queue.shift();
        current.lastSync = new Date().toISOString();
      }
      await persist(current);
      return current;
    });
    if (current.conflict) return current;
  }
}
export function resolve(
  local: Local,
  choice: "apply" | "discard" | "discard-all" | "replace-all",
): Local {
  if (!local.conflict) return local;
  if (choice === "replace-all" || choice === "discard-all") {
    const document = view(local);
    const backups = [...(local.backups || []), {at:new Date().toISOString(),local:document,shared:local.conflict}];
    const queue: Operation[] = choice === "discard-all" ? [] : [{id:crypto.randomUUID(),at:new Date().toISOString(),actor:local.queue[0]?.actor || "Usuario",label:"Usar el inventario completo de este celular",action:{type:"replace",document}}];
    return {...local, base:local.conflict, conflict:null, queue, backups};
  }
  const queue =
    choice === "apply"
      ? local.queue
      : local.queue.slice(1);
  // Do not silently discard dependent actions when the new server state makes them impossible.
  project(local.conflict.document, queue);
  return { ...local, base: local.conflict, conflict: null, queue };
}
