export * as Credential from "./credential.js"

import { asc, desc, eq, type SQL } from "drizzle-orm"
import { Cause, Clock, Context, Duration, Effect, Fiber, Layer, Schema } from "effect"
import { Credential } from "@opencode/schema/credential"
import { CredentialLegacy } from "@opencode/schema/credential-legacy"
import { Integration } from "@opencode/schema/integration"
import { Database } from "./database/database.js"
import { EffectDrizzleSqlite } from "./database/drizzle.js"
import { Bus } from "./bus.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { CredentialTable } from "./credential/sql.js"
import { CredentialVault } from "./credential/vault.js"
import { ErrorSummary } from "./util/error-summary.js"

export { CredentialVault }

export const ID = Credential.ID
export type ID = Credential.ID

export const OAuth = Credential.OAuth
export type OAuth = Credential.OAuth

export const Key = Credential.Key
export type Key = Credential.Key

export const External = Credential.External
export type External = Credential.External

export const Value = Credential.Value
export type Value = Credential.Value

export const Event = Credential.Event

/** Whether an access token is due for a refresh. `expires` 0 means the issuer gave no lifetime. */
export const expiring = (value: OAuth, now: number, margin: Duration.Input = Duration.minutes(5)) =>
  value.expires !== 0 && value.expires <= now + Duration.toMillis(margin)

export class Info extends Schema.Class<Info>("Credential.Info")({
  id: ID,
  integrationID: Integration.ID,
  label: Schema.String,
  value: Value,
}) {}

export interface Interface {
  /** Returns every stored credential. */
  readonly all: () => Effect.Effect<Info[]>
  /** Returns stored credentials belonging to one integration. */
  readonly list: (integrationID: Integration.ID) => Effect.Effect<Info[]>
  /** Returns one stored credential by ID. */
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  /**
   * Refreshes a stored OAuth credential and saves the result. Every process and Location sharing the database
   * refreshes a credential one at a time, and concurrent callers share the running refresh, including its
   * failure. The row is read again under the lock: if `stale` is false, another caller already refreshed it and
   * that row is returned. If the row changes while `refresh` runs, the stored row wins. Resolves undefined when
   * the credential is gone.
   */
  readonly refresh: (
    id: ID,
    input: {
      readonly stale: (current: OAuth, now: number) => boolean
      readonly refresh: (current: OAuth) => Effect.Effect<OAuth, unknown>
    },
  ) => Effect.Effect<OAuth | undefined, unknown>
  /**
   * Creates a credential for an integration and returns the new record. The new credential becomes the
   * integration's selection unless `activate` is false and the integration already has a credential.
   */
  readonly create: (input: {
    readonly id?: ID
    readonly integrationID: Integration.ID
    readonly value: Value
    readonly label?: string
    readonly activate?: boolean
  }) => Effect.Effect<Info>
  /** Selects a stored credential for its integration. */
  readonly activate: (id: ID) => Effect.Effect<void>
  /** Updates the label or secret value of a stored credential. */
  readonly update: (id: ID, updates: Partial<Pick<Info, "label" | "value">>) => Effect.Effect<void>
  /** Removes a stored credential. */
  readonly remove: (id: ID) => Effect.Effect<void>
  /** Safely migrates plaintext SQLite credentials to the active native OS vault with verified readback and VACUUM. */
  readonly migrateToNativeVault?: () => Effect.Effect<{ readonly migrated: number; readonly backend: string }>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Credential") {}

function toSafeVaultError(
  err: unknown,
  fallback: { readonly backend: string; readonly operation: CredentialVault.VaultOperation },
): CredentialVault.VaultUnavailableError | CredentialVault.VaultVerificationError {
  if (CredentialVault.isVaultError(err)) return err
  return new CredentialVault.VaultUnavailableError({
    backend: fallback.backend,
    operation: fallback.operation,
    reason: "non_zero_exit",
  })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const dbService = yield* Database.Service
    const db = dbService.db
    const isFileBacked = dbService.isFileBacked === true
    const bus = yield* Bus.Service
    const flock = yield* EffectFlock.Service
    const scope = yield* Effect.scope
    const pending = new Map<ID, Fiber.Fiber<OAuth | undefined, unknown>>()
    // Rows written before v2.1 may carry the old key credential shape.
    const decodeRaw = Schema.decodeUnknownSync(CredentialLegacy.Value)

    // Never allow Effect's ParseError or JSON SyntaxError to leak serialized credential payloads in `.message`.
    const decodeSafely = (raw: unknown, backendName = "sqlite"): Value => {
      try {
        return decodeRaw(raw)
      } catch {
        throw new CredentialVault.VaultUnavailableError({
          backend: backendName,
          operation: "lookup",
          reason: "corrupt_envelope",
        })
      }
    }

    const parseAndDecodeSecretSafely = (secretPayload: string, backendName: string): Value => {
      let parsed: unknown
      try {
        parsed = JSON.parse(secretPayload)
      } catch {
        throw new CredentialVault.VaultUnavailableError({
          backend: backendName,
          operation: "lookup",
          reason: "corrupt_envelope",
        })
      }
      return decodeSafely(parsed, backendName)
    }

    const resolveVaultPolicy = () => {
      const mode = CredentialVault.resolveMode()
      if (mode === "sqlite") return { useVault: false, backend: undefined }
      const backend = CredentialVault.resolveBackend()
      if (mode === "native") {
        if (!backend) {
          throw new CredentialVault.VaultUnavailableError({
            backend: "native",
            operation: "policy",
            reason: "backend_unavailable",
          })
        }
        return { useVault: true, backend }
      }
      if (!isFileBacked && !CredentialVault.getTestBackend()) {
        return { useVault: false, backend: undefined }
      }
      return { useVault: Boolean(backend), backend }
    }

    const prepareDbValue = (credentialID: ID, value: Value): Value => {
      if (value.type === "external") return value
      const { useVault, backend } = resolveVaultPolicy()
      if (!useVault || !backend) return value
      try {
        CredentialVault.putVerified(backend, credentialID, JSON.stringify(value))
      } catch (err) {
        throw toSafeVaultError(err, { backend: backend.name, operation: "store" })
      }
      return External.make({
        type: "external",
        methodID: Integration.MethodID.make(CredentialVault.VAULT_METHOD_ID),
        metadata: {
          backend: backend.name,
          originalType: value.type,
        },
      })
    }

    const stored = (row: typeof CredentialTable.$inferSelect) => {
      if (!row.integration_id) return
      const decoded = decodeSafely(row.value, "sqlite")
      if (decoded.type === "external" && String(decoded.methodID) === CredentialVault.VAULT_METHOD_ID) {
        const expectedBackend = String(decoded.metadata?.backend ?? "native")
        const backend = CredentialVault.resolveBackend()
        if (!backend) {
          throw new CredentialVault.VaultUnavailableError({
            backend: expectedBackend,
            operation: "lookup",
            reason: "backend_unavailable",
          })
        }
        let secretPayload: string | undefined
        try {
          secretPayload = backend.get(row.id)
        } catch (err) {
          throw toSafeVaultError(err, { backend: backend.name, operation: "lookup" })
        }
        if (!secretPayload) {
          throw new CredentialVault.VaultUnavailableError({
            backend: backend.name,
            operation: "lookup",
            reason: "empty_output",
          })
        }
        return new Info({
          id: row.id,
          integrationID: row.integration_id,
          label: row.label,
          value: parseAndDecodeSecretSafely(secretPayload, backend.name),
        })
      }
      return new Info({
        id: row.id,
        integrationID: row.integration_id,
        label: row.label,
        value: decoded,
      })
    }
    const storedRows = (rows: ReadonlyArray<typeof CredentialTable.$inferSelect>) =>
      rows.flatMap((row) => {
        const credential = stored(row)
        return credential ? [credential] : []
      })
    const rows = (where?: SQL) =>
      db
        .select()
        .from(CredentialTable)
        .where(where)
        .orderBy(asc(CredentialTable.active), asc(CredentialTable.time_created), asc(CredentialTable.id))
        .all()
        .pipe(
          Effect.orDie,
          Effect.flatMap((items) =>
            Effect.try({
              try: () => storedRows(items),
              catch: (err) => toSafeVaultError(err, { backend: "native", operation: "lookup" }),
            }),
          ),
          logFailure("credential vault lookup failed", {}),
        )
    type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
    const currentActive = (tx: Transaction, integrationID: Integration.ID) =>
      tx
        .select({ id: CredentialTable.id, active: CredentialTable.active })
        .from(CredentialTable)
        .where(eq(CredentialTable.integration_id, integrationID))
        .orderBy(desc(CredentialTable.active), desc(CredentialTable.time_created), desc(CredentialTable.id))
        .get()
    const deactivateAll = (tx: Transaction, integrationID: Integration.ID) =>
      tx.update(CredentialTable).set({ active: false }).where(eq(CredentialTable.integration_id, integrationID)).run()
    const switchActive = (tx: Transaction, integrationID: Integration.ID, id: ID) =>
      Effect.gen(function* () {
        yield* deactivateAll(tx, integrationID)
        yield* tx.update(CredentialTable).set({ active: true }).where(eq(CredentialTable.id, id)).run()
      })
    const logFailure =
      (message: string, fields: Record<string, unknown>) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.onError((cause) => {
            const squashed = Cause.squash(cause)
            if (CredentialVault.isVaultError(squashed)) {
              const diag = squashed.toDiagnostic()
              return Effect.logError(message, {
                ...fields,
                backend: diag.backend,
                operation: diag.operation,
                reason: diag.reason,
                ...(diag.exitStatus !== undefined ? { exitStatus: diag.exitStatus } : {}),
                diagnosticID: diag.diagnosticID,
              })
            }
            return Effect.logError(message, { ...fields, errors: ErrorSummary.from(squashed) })
          }),
          Effect.orDie,
        )

    const lock = (id: ID, operation: Effect.Effect<OAuth | undefined, unknown>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const current = pending.get(id)
          if (current) return yield* restore(Fiber.join(current))
          // The global scope owns the operation, not the first Session or Location waiting for it.
          // The file lock extends this to other processes sharing the database.
          const fiber = yield* operation.pipe(
            flock.withLock(`credential-refresh:${id}`),
            Effect.ensuring(Effect.sync(() => pending.delete(id))),
            Effect.forkIn(scope),
          )
          pending.set(id, fiber)
          return yield* restore(Fiber.join(fiber))
        }),
      )

    const service: Interface = Service.of({
      refresh: Effect.fn("Credential.refresh")((id, input) =>
        lock(
          id,
          Effect.gen(function* () {
            const current = yield* service.get(id)
            if (current?.value.type !== "oauth") return undefined
            if (!input.stale(current.value, yield* Clock.currentTimeMillis)) {
              yield* Effect.logInfo("credential refresh skipped", { credentialID: id, reason: "already_refreshed" })
              return current.value
            }
            const value = yield* input.refresh(current.value).pipe(Effect.timeout("30 seconds"))
            const latest = yield* service.get(id)
            if (latest?.value.type !== "oauth") return undefined
            if (latest.value.access !== current.value.access || latest.value.refresh !== current.value.refresh) {
              yield* Effect.logWarning("credential refresh discarded", {
                credentialID: id,
                reason: "changed_meanwhile",
              })
              return latest.value
            }
            yield* service.update(id, { value })
            return value
          }),
        ),
      ),
      all: () => rows(),
      list: Effect.fn("Credential.list")((integrationID) => rows(eq(CredentialTable.integration_id, integrationID))),
      get: Effect.fn("Credential.get")(function* (id) {
        const row = yield* db.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get().pipe(Effect.orDie)
        if (!row) return undefined
        return yield* Effect.try({
          try: () => stored(row),
          catch: (err) => toSafeVaultError(err, { backend: "native", operation: "lookup" }),
        }).pipe(logFailure("credential vault lookup failed", { credentialID: id }))
      }),
      create: Effect.fn("Credential.create")(function* (input) {
        const credential = new Info({
          id: input.id ?? ID.create(),
          integrationID: input.integrationID,
          label: input.label ?? "default",
          value: input.value,
        })
        const dbValue = yield* Effect.try({
          try: () => prepareDbValue(credential.id, credential.value),
          catch: (err) => toSafeVaultError(err, { backend: "native", operation: "store" }),
        }).pipe(
          logFailure("credential vault store failed", {
            credentialID: credential.id,
            integrationID: credential.integrationID,
          }),
        )
        const activated = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const current = yield* currentActive(tx, credential.integrationID)
              const activate = input.activate !== false || !current
              if (activate) yield* deactivateAll(tx, credential.integrationID)
              // Legacy rows have no active flag and the newest one is selected, so pin it before inserting a newer row.
              if (!activate && current && !current.active)
                yield* tx.update(CredentialTable).set({ active: true }).where(eq(CredentialTable.id, current.id)).run()
              yield* tx
                .insert(CredentialTable)
                .values({
                  id: credential.id,
                  integration_id: credential.integrationID,
                  label: credential.label,
                  value: dbValue,
                  active: activate,
                })
                .run()
              return activate
            }),
          )
          .pipe(
            logFailure("credential create failed", {
              credentialID: credential.id,
              integrationID: credential.integrationID,
            }),
          )
        yield* Effect.logInfo("credential created", {
          credentialID: credential.id,
          integrationID: credential.integrationID,
          type: credential.value.type,
          active: activated,
        })
        yield* bus.publish(
          Event.Updated,
          { integrationID: credential.integrationID, credentialID: credential.id },
          { global: true },
        )
        if (activated)
          yield* bus.publish(
            Event.Switched,
            { integrationID: credential.integrationID, credentialID: credential.id },
            { global: true },
          )
        return credential
      }),
      activate: Effect.fn("Credential.activate")(function* (id) {
        const integrationID = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const credential = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
              if (!credential?.integration_id) return
              const active = yield* currentActive(tx, credential.integration_id)
              if (active?.id === id) return
              yield* switchActive(tx, credential.integration_id, id)
              return credential.integration_id
            }),
          )
          .pipe(logFailure("credential activate failed", { credentialID: id }))
        if (integrationID) {
          yield* Effect.logInfo("credential activated", { integrationID, credentialID: id })
          yield* bus.publish(Event.Switched, { integrationID, credentialID: id }, { global: true })
        }
      }),
      update: Effect.fn("Credential.update")(function* (id, updates) {
        if (updates.label === undefined && updates.value === undefined) return
        const credential = yield* db
          .select({ integrationID: CredentialTable.integration_id, label: CredentialTable.label })
          .from(CredentialTable)
          .where(eq(CredentialTable.id, id))
          .get()
          .pipe(logFailure("credential update lookup failed", { credentialID: id }))
        if (!credential?.integrationID) {
          yield* Effect.logWarning("credential update skipped", { credentialID: id, reason: "credential_missing" })
          return
        }
        if (updates.label === credential.label && updates.value === undefined) return
        const nextDbValue =
          updates.value !== undefined
            ? yield* Effect.try({
                try: () => prepareDbValue(id, updates.value!),
                catch: (err) => toSafeVaultError(err, { backend: "native", operation: "store" }),
              }).pipe(
                logFailure("credential vault update failed", {
                  credentialID: id,
                  integrationID: credential.integrationID,
                }),
              )
            : undefined
        const updated = yield* db
          .update(CredentialTable)
          .set({ label: updates.label, value: nextDbValue })
          .where(eq(CredentialTable.id, id))
          .returning({ id: CredentialTable.id })
          .get()
          .pipe(logFailure("credential update failed", { credentialID: id, integrationID: credential.integrationID }))
        if (!updated) {
          yield* Effect.logWarning("credential update skipped", { credentialID: id, reason: "credential_removed" })
          return
        }
        yield* Effect.logInfo("credential updated", {
          credentialID: id,
          integrationID: credential.integrationID,
          valueChanged: updates.value !== undefined,
          labelChanged: updates.label !== undefined && updates.label !== credential.label,
        })
        if (updates.label !== undefined && updates.label !== credential.label)
          yield* bus.publish(
            Event.Updated,
            { integrationID: credential.integrationID, credentialID: id },
            { global: true },
          )
      }),
      remove: Effect.fn("Credential.remove")(function* (id) {
        const removed = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const credential = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
              if (!credential) return
              const active = credential.integration_id ? yield* currentActive(tx, credential.integration_id) : undefined
              yield* tx.delete(CredentialTable).where(eq(CredentialTable.id, id)).run()
              if (!credential.integration_id || active?.id !== id)
                return { switched: false as const, integrationID: credential.integration_id }
              const replacement = yield* tx
                .select({ id: CredentialTable.id })
                .from(CredentialTable)
                .where(eq(CredentialTable.integration_id, credential.integration_id))
                .orderBy(desc(CredentialTable.time_created), desc(CredentialTable.id))
                .get()
              if (replacement) yield* switchActive(tx, credential.integration_id, replacement.id)
              return {
                switched: true as const,
                integrationID: credential.integration_id,
                credentialID: replacement?.id ?? null,
              }
            }),
          )
          .pipe(logFailure("credential remove failed", { credentialID: id }))
        if (!removed) return
        yield* Effect.sync(() => {
          const backend = CredentialVault.resolveBackend()
          if (backend) {
            try {
              backend.remove(id)
            } catch {
              // Best-effort vault cleanup after DB row deletion
            }
          }
        })
        yield* Effect.logInfo("credential removed", {
          credentialID: id,
          integrationID: removed.integrationID,
          active: removed.switched,
          ...(removed.switched ? { replacementID: removed.credentialID } : {}),
        })
        if (removed.integrationID)
          yield* bus.publish(
            Event.Updated,
            { integrationID: removed.integrationID, credentialID: id },
            { global: true },
          )
        if (removed.switched)
          yield* bus.publish(
            Event.Switched,
            { integrationID: removed.integrationID, credentialID: removed.credentialID },
            { global: true },
          )
      }),
      migrateToNativeVault: Effect.fn("Credential.migrateToNativeVault")(function* () {
        const backend = CredentialVault.resolveBackend()
        if (!backend) {
          return yield* Effect.die(
            new CredentialVault.VaultUnavailableError({
              backend: "native",
              operation: "migrate",
              reason: "backend_unavailable",
            }),
          )
        }
        const rawRows = yield* db.select().from(CredentialTable).all().pipe(Effect.orDie)
        let migrated = 0
        for (const row of rawRows) {
          const decoded = yield* Effect.try({
            try: () => decodeSafely(row.value, "sqlite"),
            catch: (err) => toSafeVaultError(err, { backend: "sqlite", operation: "migrate" }),
          }).pipe(logFailure("credential migration decode failed", { credentialID: row.id }))
          if (decoded.type === "external") continue
          yield* Effect.try({
            try: () => CredentialVault.putVerified(backend, row.id, JSON.stringify(decoded)),
            catch: (err) => toSafeVaultError(err, { backend: backend.name, operation: "migrate" }),
          }).pipe(
            logFailure("credential vault migrate failed", {
              credentialID: row.id,
              integrationID: row.integration_id,
            }),
          )
          const pointer = External.make({
            type: "external",
            methodID: Integration.MethodID.make(CredentialVault.VAULT_METHOD_ID),
            metadata: {
              backend: backend.name,
              originalType: decoded.type,
            },
          })
          yield* db
            .update(CredentialTable)
            .set({ value: pointer })
            .where(eq(CredentialTable.id, row.id))
            .run()
            .pipe(logFailure("credential migration update failed", { credentialID: row.id }))
          migrated++
        }
        if (migrated > 0 && !EffectDrizzleSqlite.managesTransactionsNatively(db.$client)) {
          yield* db.run("PRAGMA wal_checkpoint(TRUNCATE)").pipe(Effect.ignore)
          yield* db.run("VACUUM").pipe(Effect.ignore)
        }
        return { migrated, backend: backend.name }
      }),
    })
    return service
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node, EffectFlock.node] })
