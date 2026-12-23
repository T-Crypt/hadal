/**
 * Workspace and folder-lock policy: where a conversation's commands run (here or through a registered workspace
 * provider), which models a sealed conversation may use, and the owner-only locks that seal folders and their remote
 * copies. Access checks here decide whether a session's model can read a sealed conversation or reach a locked path.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ConversationId, Cursor, Harness } from "@earendil-works/pi-durable";
import { ProviderDoc } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { join, posix } from "node:path";
import type { CommandEnvs, HiddenValues } from "../hidden.ts";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";
import {
    type FolderLocks,
    type Locality,
    PERMITS_NONE,
    type Permits,
    type RemoteLock,
    type SealedPolicy,
    lockEnv,
    stricterPolicy,
    withinRemote,
} from "../folder-lock.ts";
import { wrapEnv } from "../hidden.ts";
import type { Hosts } from "../hosts.ts";
import type { WorkspaceProvider } from "../host.ts";
import {
    type LockPolicy,
    type ModelOrigin,
    allows,
    classify,
    describePolicy,
} from "../model-origin.ts";
import { workspaceScheme as schemeOf } from "../paths.ts";
import type { Sandbox } from "../sandbox.ts";
import type { Workspace } from "../workspace.ts";
import type { ConversationState } from "./state.ts";

const context = BACKGROUND_CONTEXT;

/** The narrower of two seals, and the first folder that named one. */
function mergeSealed(a: SealedPolicy | undefined, b: SealedPolicy): SealedPolicy {
    if (a === undefined) {
        return b;
    }

    const path = a.path ?? b.path;

    return {
        policy: stricterPolicy(a.policy, b.policy),
        ...(path === undefined ? {} : { path }),
    };
}

export interface PolicyContext {
    state: ConversationState;
    folderLocks: FolderLocks;
    locality: Locality;
    workspace: Workspace;
    hosts: Hosts;
    sandbox: Sandbox;
    hidden: HiddenValues;
    commandEnvs: CommandEnvs;
    providers: { modelsChanged(): void };
    models(): ModelRuntime;
    harness(): Harness;
    cwdOf(id: ConversationId): string;
    sendAll(event: string, data: unknown): void;
    scheduleSessions(): void;
}

export class Policy {
    readonly #ctx: PolicyContext;
    /** Provider session ids by conversation, as the lock gate finds them. */
    readonly #sessionConversations = new Map<string, ConversationId>();
    /** Provider session ids no conversation had, and when the gate last looked. */
    readonly #sessionMisses = new Map<string, number>();
    readonly #envs = new Map<string, ExecutionEnv>();
    readonly #workspaceProviders = new Map<
        string,
        { token: symbol; provider: WorkspaceProvider }[]
    >();

    constructor(ctx: PolicyContext) {
        this.#ctx = ctx;
    }

    registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void {
        if (
            !/^[a-z][a-z0-9+.-]+$/i.test(scheme) ||
            typeof provider?.env !== "function" ||
            typeof provider?.resolveCwd !== "function"
        ) {
            throw new Error("Invalid workspace provider registration");
        }

        const key = scheme.toLowerCase();
        const token = Symbol(key);
        const registrations = this.#workspaceProviders.get(key) ?? [];

        registrations.push({ token, provider });
        this.#workspaceProviders.set(key, registrations);

        return () => {
            const live = this.#workspaceProviders.get(key);
            const index = live?.findIndex((entry) => entry.token === token) ?? -1;

            if (index >= 0) {
                live!.splice(index, 1);

                if (live!.length === 0) {
                    this.#workspaceProviders.delete(key);
                }
            }
        };
    }

    workspaceScheme(cwd: string): string | undefined {
        return schemeOf(cwd);
    }

    /** A workspace URI reaches a provider's machines and keys: they are the owner's. */
    requireWorkspaceOwner(user: User, cwd: string): void {
        if (user.role !== "owner" && this.workspaceScheme(cwd.trim()) !== undefined) {
            throw new HttpError(403, "Only the owner can use a remote workspace.");
        }
    }

    async resolveCwd(cwd: string, signal?: AbortSignal): Promise<string> {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return this.#ctx.workspace.checkDirectory(cwd);
        }

        const registration = this.#workspaceProviders.get(scheme)?.at(-1);

        // 400, not 503: an unknown scheme and a provider module that is off look the same here.
        // Only the owner can fix either one, and a retry does not help.
        if (registration === undefined) {
            throw new HttpError(
                400,
                `No workspace provider is registered for URI scheme ${scheme}`,
            );
        }

        signal?.throwIfAborted();
        const canonical = await registration.provider.resolveCwd(cwd, signal);

        if (this.#workspaceProviders.get(scheme)?.at(-1)?.token !== registration.token) {
            throw new HttpError(
                409,
                `Workspace provider ${scheme} changed while resolving the workspace URI`,
            );
        }

        signal?.throwIfAborted();

        if (typeof canonical !== "string" || this.workspaceScheme(canonical) !== scheme) {
            throw new Error(`Workspace provider ${scheme} returned an invalid canonical URI`);
        }

        return canonical;
    }

    /** Where a conversation's commands run: its folder here, or its workspace provider's env. */
    envFor(id: ConversationId): ExecutionEnv {
        return this.#wrapped(id, this.#ctx.cwdOf(id));
    }

    /** A folder's environment for a conversation, with lock and extension hooks. */
    envForCwd(id: ConversationId, cwd: string): ExecutionEnv {
        return this.#wrapped(id, cwd);
    }

    /** A folder's environment, with what extensions add to each command and hide from its output in this session. */
    #wrapped(id: ConversationId, cwd: string): ExecutionEnv {
        const base = this.#env(cwd);
        // A workspace provider's environment is another machine's: locks guard this one.
        const local = this.workspaceScheme(cwd) === undefined;

        return wrapEnv(
            local
                ? lockEnv(
                      base,
                      this.#ctx.folderLocks,
                      () => this.#ctx.cwdOf(id),
                      () => this.lockPermits(id),
                      (lock) => this.#ctx.folderLocks.seal(Number(id), lock.policy, lock.path),
                      this.#ctx.sandbox,
                  )
                : base,
            Number(id),
            cwd,
            this.#ctx.commandEnvs,
            this.#ctx.hidden,
        );
    }

    // ─── Folder locks ───────────────────────────────────────────────────────

    /**
     * The policy a conversation is sealed to, and the folder that sealed it: it is sealed, works in a locked folder
     * (which seals it), or is a subagent of one that is. A narrower policy found on the way wins.
     */
    sealedPolicy(id: ConversationId): SealedPolicy | undefined {
        let current: ConversationId | undefined = id;
        let found: SealedPolicy | undefined;

        for (let depth = 0; depth < 32 && current !== undefined; depth++) {
            const sealed = this.#ctx.folderLocks.policyForSealed(Number(current));

            if (sealed !== undefined) {
                found = mergeSealed(found, sealed);
            }

            if (
                this.workspaceScheme(this.#ctx.cwdOf(current)) === undefined &&
                this.#ctx.folderLocks.inside(this.#ctx.cwdOf(current))
            ) {
                const lock = this.#ctx.folderLocks.lockFor(this.#ctx.cwdOf(current));
                const policy = lock?.policy ?? { scope: "local" as const };
                const path = lock?.path;

                found = mergeSealed(found, {
                    policy,
                    ...(path === undefined ? {} : { path }),
                });
                this.#ctx.folderLocks.seal(Number(current), policy, path);
            }

            current = this.#ctx.state.parentOf(current);
        }

        if (found === undefined) {
            return undefined;
        }

        this.#ctx.folderLocks.seal(Number(id), found.policy, found.path);

        return this.#ctx.folderLocks.policyForSealed(Number(id)) ?? found;
    }

    /** Whether a conversation must keep to the models its folder's policy allows. */
    sealedConversation(id: ConversationId): boolean {
        return this.sealedPolicy(id) !== undefined;
    }

    /** The origin of a conversation's current model; undefined when it has none HADAL knows. */
    #modelOrigin(id: ConversationId): ModelOrigin | undefined {
        const ref = this.#ctx.state.agentOf(id)?.model;
        const model =
            ref === undefined ? undefined : this.#ctx.models().getModel(ref.provider, ref.modelId);

        // The grace window, not a fresh answer: HADAL looks a name up again every ten minutes, and a tool
        // call the request gate already let through must not lose its own folder while a lookup is owed.
        return model === undefined
            ? undefined
            : classify({
                  provider: model.provider,
                  id: model.id,
                  local: this.#ctx.locality.wasLocal(model),
              });
    }

    /**
     * Which lock policies a conversation's current model passes. A lock keeps out the models its policy does not
     * allow; it does not keep an allowed model in. With no model known, none.
     */
    lockPermits(id: ConversationId): Permits {
        const origin = this.#modelOrigin(id);

        return origin === undefined ? PERMITS_NONE : (policy) => allows(policy, origin);
    }

    /**
     * How a tool call on another machine relates to the folder locks. A lock decides only which models may see its
     * folder: a host with no remote copy of a locked folder is free to every session. A path inside a remote copy is
     * open to a session whose model the copy's lock allows, and reaching it seals the session to that policy. A
     * command has no path, so on a host that holds a copy a model some lock there forbids makes a person decide.
     */
    folderLockCall(
        conversationId: ConversationId,
        call: { host: string; path?: string },
    ): { decision: "allow" | "block" | "ask"; reason?: string } {
        const mappings = this.#ctx.folderLocks.remoteLocks(call.host);

        if (mappings.length === 0) {
            return { decision: "allow" };
        }

        const permits = this.lockPermits(conversationId);

        if (call.path === undefined) {
            const closed = mappings.find((entry) => !permits(entry.lock.policy));

            return closed === undefined
                ? { decision: "allow" }
                : {
                      decision: "ask",
                      reason: `A folder lock maps ${closed.path} on ${call.host}. A command can reach any path there.`,
                  };
        }

        const inside = mappings
            .filter((entry) => withinRemote(call.path!, entry.path))
            .sort((a, b) => b.path.length - a.path.length)[0];

        if (inside === undefined) {
            return { decision: "allow" };
        }

        // A deeper lock along the same remote path keeps its own policy: a parent's copy cannot open a child's.
        const deep =
            this.#ctx.folderLocks.lockFor(
                join(inside.lock.path, posix.relative(inside.path, call.path)),
            ) ?? inside.lock;

        for (const lock of deep.path === inside.lock.path ? [inside.lock] : [inside.lock, deep]) {
            if (!permits(lock.policy)) {
                return {
                    decision: "block",
                    reason:
                        lock === inside.lock
                            ? `${inside.path} on ${call.host} is a copy of ${lock.path}, which allows ${describePolicy(lock.policy)}. This session's model is not one of them.`
                            : `${call.path} is also inside ${lock.path}, which allows ${describePolicy(lock.policy)}.`,
                };
            }
        }

        this.#ctx.folderLocks.seal(Number(conversationId), inside.lock.policy, inside.lock.path);
        this.#ctx.folderLocks.seal(Number(conversationId), deep.policy, deep.path);

        return { decision: "allow" };
    }

    /** Why a conversation may not use a model, under its lock's policy; undefined when it may. */
    async lockModelProblem(
        id: ConversationId,
        ref: { provider: string; modelId: string },
    ): Promise<string | undefined> {
        const sealed = this.sealedPolicy(id);

        if (sealed === undefined) {
            return undefined;
        }

        const model = this.#ctx.models().getModel(ref.provider, ref.modelId);

        if (model === undefined || (await this.#ctx.locality.check(model))) {
            return undefined;
        }

        const origin = classify({ provider: model.provider, id: model.id, local: false });

        return allows(sealed.policy, origin)
            ? undefined
            : `This session is locked to ${describePolicy(sealed.policy)}: its folder is locked. Pick a model that policy allows.`;
    }

    /** Whether a conversation's current model is local. */
    localModel(id: ConversationId): boolean {
        const ref = this.#ctx.state.agentOf(id)?.model;
        const model =
            ref === undefined ? undefined : this.#ctx.models().getModel(ref.provider, ref.modelId);

        return model !== undefined && this.#ctx.locality.known(model) === true;
    }

    /**
     * Whether `viewer` may read sealed conversation `target`: only on a model the target's policy allows, and reading
     * seals the viewer to that policy too. Any other pair is free.
     */
    mayRead(viewer: ConversationId, target: ConversationId): boolean {
        if (!this.#ctx.folderLocks.guarding) {
            return true;
        }

        const sealed = this.sealedPolicy(target);

        if (sealed === undefined) {
            return true;
        }

        if (!this.lockPermits(viewer)(sealed.policy)) {
            return false;
        }

        this.#ctx.folderLocks.seal(Number(viewer), sealed.policy, sealed.path);

        return true;
    }

    /** The conversation a provider session id belongs to, and the policy it is sealed to. */
    async sealedSession(sessionId: string): Promise<SealedPolicy | undefined> {
        let id = this.#sessionConversations.get(sessionId);

        // An id no conversation has cannot be shown to be safe: it counts as sealed (a conversation whose identity is
        // not committed yet, say). It is not looked for again at once: a scan reads every conversation.
        const missed = this.#sessionMisses.get(sessionId);

        if (id === undefined && missed !== undefined && Date.now() - missed < 30_000) {
            return { policy: { scope: "local" } };
        }

        if (id === undefined) {
            const harness = this.#ctx.harness();
            let cursor: Cursor | undefined;

            do {
                const page = await harness.commit(
                    (tx) => tx.scanConversations({}, 256, cursor),
                    context,
                );

                for (const { id: each } of page.items) {
                    const provider = await harness
                        .snapshot(ProviderDoc, each, context)
                        .catch(() => undefined);

                    if (provider?.sessionId !== undefined) {
                        this.#sessionConversations.set(provider.sessionId, each);
                    }
                }

                cursor = page.next;
            } while (cursor !== undefined && !this.#sessionConversations.has(sessionId));

            id = this.#sessionConversations.get(sessionId);

            if (id === undefined) {
                this.#sessionMisses.set(sessionId, Date.now());
            } else {
                this.#sessionMisses.delete(sessionId);
            }
        }

        return id === undefined ? { policy: { scope: "local" } } : this.sealedPolicy(id);
    }

    /**
     * Lock a folder (owner only): seal every session that works in it now to the lock's policy.
     */
    async lockFolder(
        user: User,
        path: string,
        hide: readonly string[] = [],
        policy: LockPolicy = { scope: "local" },
        remote: readonly RemoteLock[] = [],
    ) {
        this.#requireOwner(user);

        for (const copy of remote) {
            if (this.#ctx.hosts.get(copy.host) === undefined) {
                throw new HttpError(400, `There is no host named ${copy.host}.`);
            }
        }

        const lock = this.#ctx.folderLocks.lock(path, hide, user.id, policy, remote);

        for (const id of this.#ctx.state.conversationIds()) {
            this.sealedConversation(id);
        }

        this.#sendFolderLocks();
        // The pickers learn which models are local now that it matters.
        this.#ctx.providers.modelsChanged();

        return lock;
    }

    unlockFolder(user: User, path: string): boolean {
        this.#requireOwner(user);

        const done = this.#ctx.folderLocks.unlock(path);

        this.#sendFolderLocks();

        return done;
    }

    /** Change a lock's policy (owner only). A session already sealed keeps the narrower policy it has. */
    setFolderPolicy(user: User, path: string, policy: LockPolicy) {
        this.#requireOwner(user);

        const lock = this.#ctx.folderLocks.setPolicy(path, policy);

        if (lock === undefined) {
            throw new HttpError(404, "That folder is not locked.");
        }

        for (const id of this.#ctx.state.conversationIds()) {
            this.sealedPolicy(id);
        }

        this.#sendFolderLocks();
        this.#ctx.providers.modelsChanged();

        return lock;
    }

    folderLockView() {
        return {
            locks: this.#ctx.folderLocks.list(),
            sandboxed: this.#ctx.folderLocks.sandboxed,
            ...(this.#ctx.folderLocks.broken === undefined
                ? {}
                : { broken: this.#ctx.folderLocks.broken }),
        };
    }

    #requireOwner(user: User): void {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can lock or unlock a folder.");
        }
    }

    #sendFolderLocks(): void {
        const view = this.folderLockView();

        this.#ctx.sendAll("folderLocks", view);
        this.#ctx.scheduleSessions();
    }

    #env(cwd: string): ExecutionEnv {
        const scheme = this.workspaceScheme(cwd);

        if (scheme !== undefined) {
            const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

            if (provider === undefined) {
                throw new Error(`No workspace provider is registered for URI scheme ${scheme}`);
            }

            return provider.env(cwd);
        }

        let env = this.#envs.get(cwd);

        if (env === undefined) {
            env = new NodeExecutionEnv({ cwd });
            this.#envs.set(cwd, env);
        }

        return env;
    }

    /** Close the environments cached for local folders when the server stops. */
    async cleanupEnvs(): Promise<void> {
        for (const env of this.#envs.values()) {
            await env.cleanup(context);
        }
    }
}
