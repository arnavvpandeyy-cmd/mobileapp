import { AsyncLocalStorage } from 'node:async_hooks';
import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Multi-hospital isolation, enforced in one place.
 *
 * Every request made on behalf of a hospital runs inside a hospital context (set by the API's
 * auth middleware). For tenant tables (any model with a `hospitalId` column) this layer then:
 *   - adds `hospitalId = <current>` to every read, update and delete (findUnique included), so a
 *     row of another hospital is simply "not found";
 *   - stamps `hospitalId` on every create, nested creates included, and refuses a write that
 *     names another hospital;
 *   - runs each query with the Postgres setting `app.hospital_id`, so the row-level security
 *     policies (see the multi_hospital migration) hide other hospitals' rows even from raw SQL
 *     and from relations loaded with `include`.
 *
 * Outside any hospital context (start-up, seeding, background workers before they pick a
 * message) nothing is filtered; creates without a hospital go to the default hospital.
 */

export interface TenantContext {
  hospitalId: string | null;
  /** Inside a transaction this layer opened: the setting is already applied. */
  inTx?: boolean;
}

// One store per process, even if this module is loaded twice (bundlers, test runners): the Prisma
// client is shared through globalThis, so its hospital context must be too.
const g = globalThis as unknown as { __chikTenantStorage?: AsyncLocalStorage<TenantContext>; __chikDefaultHospital?: string };
const storage = (g.__chikTenantStorage ??= new AsyncLocalStorage<TenantContext>());

/** The hospital the current request or job works in (null = system context). */
export const currentHospitalId = () => storage.getStore()?.hospitalId ?? null;

/**
 * Prisma queries are lazy: they start when first awaited. A query returned from fn would start
 * later, outside the context, so it is started here, inside it.
 */
function runIn<T>(ctx: TenantContext, fn: () => T): T {
  return storage.run(ctx, () => {
    const out = fn();
    if (out && typeof (out as { then?: unknown }).then === 'function') {
      return new Promise((resolve, reject) => (out as unknown as PromiseLike<unknown>).then(resolve, reject)) as T;
    }
    return out;
  });
}

/** Runs fn (and everything it awaits) inside a hospital. */
export function runWithHospital<T>(hospitalId: string, fn: () => T): T {
  if (!hospitalId) throw new Error('runWithHospital needs a hospital id');
  return runIn({ hospitalId }, fn);
}

/** Runs fn with no hospital filter: only for cross-hospital system work (lookups by global keys, admin). */
export function runAsSystem<T>(fn: () => T): T {
  return runIn({ hospitalId: null }, fn);
}

/** Hospital used for creates made outside any hospital context (seeding, single-hospital servers). */
export function setDefaultHospitalId(id: string) {
  g.__chikDefaultHospital = id;
}
export const getDefaultHospitalId = () => g.__chikDefaultHospital ?? 'UPUMS-MAIN';

// ---------------------------------------------------------------------------
// Model metadata (from the generated client)
// ---------------------------------------------------------------------------

/** Tables that carry a hospitalId but are not owned by one hospital. */
const NOT_TENANT = new Set(['Session', 'UserHospital']);

const relationsOf = new Map<string, Map<string, string>>();
const tenantModels = new Set<string>();
for (const m of Prisma.dmmf.datamodel.models) {
  const rel = new Map<string, string>();
  for (const f of m.fields) if (f.kind === 'object') rel.set(f.name, f.type);
  relationsOf.set(m.name, rel);
  if (!NOT_TENANT.has(m.name) && m.fields.some((f) => f.name === 'hospitalId' && f.kind === 'scalar')) tenantModels.add(m.name);
}
/** Model names that are isolated per hospital. */
export const TENANT_MODELS: ReadonlySet<string> = tenantModels;

/**
 * Shared tables (no hospitalId of their own) whose rows still belong to one hospital through a required
 * link to a hospital-owned row, e.g. a doctor's profile through its department. They are filtered by that
 * link, so a profile from another hospital is simply not there, instead of coming back with its
 * department hidden by row-level security (which Prisma reports as an inconsistent query result).
 */
const scopedVia = new Map<string, string>();
for (const m of Prisma.dmmf.datamodel.models) {
  if (tenantModels.has(m.name) || NOT_TENANT.has(m.name)) continue;
  const link = m.fields.find((f) => f.kind === 'object' && f.isRequired && !f.isList && (f.relationFromFields?.length ?? 0) > 0 && tenantModels.has(f.type));
  if (link) scopedVia.set(m.name, link.name);
}
export const SCOPED_VIA: ReadonlyMap<string, string> = scopedVia;

export class CrossHospitalWriteError extends Error {
  constructor(model: string, attempted: unknown, current: string) {
    super(`Refused to write ${model} for hospital ${String(attempted)} while working in hospital ${current}`);
    this.name = 'CrossHospitalWriteError';
  }
}

type Data = Record<string, unknown>;
const isObj = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
const each = <T>(v: T | T[] | undefined, fn: (x: T) => T): T | T[] | undefined => (v === undefined ? v : Array.isArray(v) ? v.map(fn) : fn(v));

/** Stamps the hospital on a create payload and on every nested create inside it. */
function stampCreate(model: string, data: Data, current: string | null): Data {
  const out: Data = { ...data };
  if (tenantModels.has(model)) {
    const given = out.hospitalId;
    if (given === undefined || given === null) out.hospitalId = current ?? getDefaultHospitalId();
    else if (current && given !== current) throw new CrossHospitalWriteError(model, given, current);
  }
  return stampNested(model, out, current);
}

/** Walks relation fields of a create/update payload and stamps nested creates. */
function stampNested(model: string, data: Data, current: string | null): Data {
  const rels = relationsOf.get(model);
  if (!rels) return data;
  for (const [field, target] of rels) {
    const v = data[field];
    if (!isObj(v)) continue;
    const op: Data = { ...v };
    if (op.create !== undefined) op.create = each(op.create as Data | Data[], (x) => stampCreate(target, x, current));
    if (isObj(op.createMany) && Array.isArray((op.createMany as Data).data)) {
      op.createMany = { ...(op.createMany as Data), data: ((op.createMany as Data).data as Data[]).map((x) => stampCreate(target, x, current)) };
    }
    if (op.connectOrCreate !== undefined) {
      op.connectOrCreate = each(op.connectOrCreate as Data | Data[], (x) => ({ ...x, create: stampCreate(target, x.create as Data, current) }));
    }
    if (op.upsert !== undefined) {
      op.upsert = each(op.upsert as Data | Data[], (x) => ({ ...x, create: stampCreate(target, x.create as Data, current), update: stampNested(target, (x.update as Data) ?? {}, current) }));
    }
    if (op.update !== undefined) {
      op.update = each(op.update as Data | Data[], (x) => (isObj(x.data) ? { ...x, data: stampNested(target, x.data as Data, current) } : stampNested(target, x, current)));
    }
    data[field] = op;
  }
  return data;
}

const SCOPED_WHERE = new Set([
  'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy',
  'update', 'updateMany', 'delete', 'deleteMany', 'upsert',
]);

/** Adds the hospital filter and stamps creates; returns the rewritten arguments. */
export function scopeArgs(model: string, operation: string, args: Data | undefined, current: string | null): Data {
  const a: Data = { ...(args ?? {}) };
  const tenant = tenantModels.has(model);
  if (tenant && current && SCOPED_WHERE.has(operation)) {
    a.where = { ...((a.where as Data) ?? {}), hospitalId: current };
  }
  const via = scopedVia.get(model);
  if (via && current && SCOPED_WHERE.has(operation)) {
    const where = (a.where as Data) ?? {};
    const and = where.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND];
    a.where = { ...where, AND: [...and, { [via]: { is: { hospitalId: current } } }] };
  }
  switch (operation) {
    case 'create':
      a.data = stampCreate(model, (a.data as Data) ?? {}, current);
      break;
    case 'createMany':
    case 'createManyAndReturn':
      a.data = each(a.data as Data | Data[], (x) => stampCreate(model, x, current));
      break;
    case 'upsert':
      a.create = stampCreate(model, (a.create as Data) ?? {}, current);
      a.update = guardUpdate(model, (a.update as Data) ?? {}, current);
      break;
    case 'update':
    case 'updateMany':
      a.data = guardUpdate(model, (a.data as Data) ?? {}, current);
      break;
  }
  return a;
}

function guardUpdate(model: string, data: Data, current: string | null): Data {
  if (tenantModels.has(model) && current && data.hospitalId !== undefined && data.hospitalId !== current) {
    throw new CrossHospitalWriteError(model, data.hospitalId, current);
  }
  return stampNested(model, { ...data }, current);
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

const SET_SQL = `SELECT set_config('app.hospital_id', $1, true)`;

/**
 * Wraps a PrismaClient with the isolation layer. Query-only extension, so the client's types
 * are unchanged; `$transaction` is wrapped so the hospital setting is applied once per transaction.
 */
export function withTenantIsolation(base: PrismaClient): PrismaClient {
  const extended = base.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        const ctx = storage.getStore();
        const current = ctx?.hospitalId ?? null;
        const next = model ? scopeArgs(model, operation, args as Data, current) : args;
        // No hospital, or already inside a transaction that set it: run as is.
        if (!current || ctx?.inTx) return query(next as never);
        const [, result] = await base.$transaction([base.$executeRawUnsafe(SET_SQL, current), query(next as never) as never]);
        return result;
      },
    },
  }) as unknown as PrismaClient;

  return new Proxy(extended, {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return (arg: unknown, options?: unknown) => {
          const ctx = storage.getStore();
          const current = ctx?.hospitalId ?? null;
          if (!current || ctx?.inTx) return (target.$transaction as (...a: unknown[]) => unknown)(arg, options);
          return runIn({ hospitalId: current, inTx: true }, () => {
            if (typeof arg === 'function') {
              return target.$transaction(async (tx) => {
                await tx.$executeRawUnsafe(SET_SQL, current);
                return (arg as (t: Prisma.TransactionClient) => Promise<unknown>)(tx);
              }, options as never);
            }
            const list = arg as Prisma.PrismaPromise<unknown>[];
            return target.$transaction([target.$executeRawUnsafe(SET_SQL, current), ...list], options as never).then((r) => r.slice(1));
          });
        };
      }
      // Raw SQL bypasses the query extension; run it with the hospital setting so row-level
      // security applies. (Inside a transaction opened here the setting is already in place.)
      if (prop === '$queryRaw' || prop === '$executeRaw' || prop === '$queryRawUnsafe' || prop === '$executeRawUnsafe') {
        const raw = (Reflect.get(target, prop, receiver) as (...a: unknown[]) => Prisma.PrismaPromise<unknown>).bind(target);
        return (...args: unknown[]) => {
          const ctx = storage.getStore();
          const current = ctx?.hospitalId ?? null;
          if (!current || ctx?.inTx) return raw(...args);
          return base.$transaction([base.$executeRawUnsafe(SET_SQL, current), raw(...args)]).then((r) => r[1]);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
