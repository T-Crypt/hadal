/**
 * The HADAL server core: one durable Harness over one SQLite file, shared by every session, every subagent, and
 * every connected browser. Browsers attach to a conversation's committed view; nothing a browser sees exists only in
 * memory, except who is connected, who is typing, and which tool calls wait for approval.
 *
 * What people ask of HADAL lives in `commands.ts`, the people's side of a session in `collab.ts`, push notifications in
 * `alerts.ts`, provider sign-ins in `providers.ts`, and each conversation's shared live view in `room.ts`.
 */
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
    getAgentDir,
    ModelRuntime,
    resolveModelScopeWithDiagnostics,
    type ProviderConfig,
    SettingsManager,
    type Skill,
} from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    type AgentState,
    type Conversation,
    type ConversationId,
    createRegistry,
    defineExtension,
    hook,
    ToolTask,
    Harness,
    type HarnessSettings,
    type ModelRef,
    ProviderDoc,
    type Registry,
    type Storage,
    type Extension,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { AccountCredentialStore, AccountStore } from "./accounts.ts";
import { type AgentDefinition, listAgents } from "./agents.ts";
import { Alerts } from "./alerts.ts";
import { Attribution } from "./attribution.ts";
import { AutoArchive } from "./auto-archive.ts";
import { Browsers } from "./browser.ts";
import { Collab, REACTIONS } from "./collab.ts";
import { Commands } from "./commands.ts";
import { ExtensionSessions } from "./extension-sessions.ts";
import { LinkedSessions } from "./linked-sessions.ts";
import { APP_ROOT, ConfigStore, modulesWith, type User } from "./config.ts";
import { FileCredentialStore } from "./credential-file.ts";
import { type ContextMeter, contextMeter } from "./context-meter.ts";
import {
    ArtifactsDoc,
    AuthorsDoc,
    BrowserDoc,
    ContextBaselineDoc,
    DecisionsDoc,
    RouterDoc,
    type SessionMeta,
    SubagentsDoc,
    TurnsDoc,
} from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import { ExtensionCommands } from "./extension-commands.ts";
import { ExtensionWebs, mayUse } from "./extension-web.ts";
import { defang, quoted } from "./fence.ts";
import { FolderFavorites } from "./folder-favorites.ts";
import {
    FolderLocks,
    type Permits,
    type RemoteLock,
    type SealedPolicy,
    installLockGate,
    Locality,
} from "./folder-lock.ts";
import { type LockPolicy, classify } from "./model-origin.ts";
import { Sandbox } from "./sandbox.ts";
import { Gallery } from "./gallery.ts";
import { Goals } from "./goals.ts";
import {
    type ApprovalRequest,
    Approvals,
    type ModelRequestShaper,
    type HadalHost,
    type WorkspaceProvider,
} from "./host.ts";
import { type GuardStatus, LancetGuard } from "./lancet.ts";
import { takeLock } from "./lock.ts";
import { Memory } from "./memory.ts";
import { Ledger } from "./ledger/ledger.ts";
import { EndpointRegistry } from "./endpoints/registry.ts";
import { installEndpointLane } from "./endpoints/lane.ts";
import {
    findModel,
    isThinkingLevel,
    modelInfo,
    modelList,
    resolveModel,
    THINKING_LEVELS,
} from "./models.ts";
import { Updates } from "./updates.ts";
import { hadalPackage, hadalVersion } from "./versions.ts";
import { serverBuild } from "./build.ts";
import { presentedBuild } from "./entry-presentation.ts";
import { compactionReader, withBackground } from "./compaction.ts";
import { Profiles, type ProfileSelection } from "./profiles/store.ts";
import { Gpu } from "./gpu.ts";
import { configureHttp } from "./net.ts";
import { createPublicFetch } from "./public-fetch.ts";
import { PiSessions } from "./pi-sessions.ts";
import { Hooks } from "./hooks.ts";
import { Pip, PIP_EXTENSION } from "./pip.ts";
import { PIP_COMPACT_CHOICES, PipCompaction } from "./pip-compact.ts";
import { Pruner } from "./pruner.ts";
import { LoopGuard } from "./loop-guard.ts";
import { RepoWatches } from "./repo-watches.ts";
import { snippet } from "./projection.ts";
import { type PromptTemplate, type SkillCommand } from "./prompts.ts";
import { BASE_THEME, Themes } from "./themes.ts";
import { THEME_ID } from "./themes/format.ts";
import { LimitGate, type LimitTuning } from "./limit-gate.ts";
import { CacheKeeper } from "./cache-keeper.ts";
import { Artifacts } from "./app/artifacts.ts";
import { Clients } from "./app/clients.ts";
import { Commits } from "./app/commits.ts";
import { ConversationLifecycle, type RoomSeed } from "./app/lifecycle.ts";
import { Policy } from "./app/policy.ts";
import { ProfileSelections } from "./app/profiles.ts";
import { Rooms } from "./app/rooms.ts";
import { SessionListView, type SessionCursor } from "./app/session-list.ts";
import type { ArtifactOverviewEntry } from "./app/artifacts.ts";
import { Skills } from "./app/skills.ts";
import { ConversationState } from "./app/state.ts";
import { installThinkGuard } from "./think-guard.ts";
import { measureModelStreams } from "./timing.ts";
import { Providers } from "./providers.ts";
import { CustomProviders } from "./custom-providers.ts";
import { type EmbedderMessage, PushStore } from "./push.ts";
import {
    allRouters,
    checkRouter,
    deleteRouter,
    TEMPLATE_INFO,
    promptOf,
    type RouterConfig,
    saveRouter,
} from "./routers.ts";
import {
    policyLabel,
    policyModels,
    type SubagentMode,
    type SubagentPolicy,
} from "./subagent-policy.ts";
import { type ExtensionInfo, ExtensionLoader, linkTypes, prepareDropInFolder } from "./reload.ts";
import { ResendTask } from "./resend.ts";
import { type Client, Room } from "./room.ts";
import { Schedules } from "./schedules.ts";
import { BackgroundTasks } from "./background.ts";
import { Shares } from "./share.ts";
import { CommandEnvs, HiddenValues } from "./hidden.ts";
import { AppEventBus } from "./app-events.ts";
import { changeSettings, shownSettings } from "./extension-settings.ts";
import { ask, browserFor, checkValues } from "./extension-points.ts";
import { PublicLinks } from "./public-links.ts";
import { Shell } from "./shell.ts";
import type { ProjectTrust, TrustChoice } from "./skills.ts";
import { Spend } from "./spend.ts";
import { Transcripts } from "./transcripts.ts";
import { Watches } from "./watches.ts";
import { Workspace } from "./workspace.ts";
import { checkHosts, type HostEntry, Hosts, type HostTest } from "./hosts.ts";
import { DATABASE, env, migrateDatabase } from "./env.ts";
import {
    BACKUP_DIR,
    backupSqliteDatabase,
    type PendingSqliteMigration,
    pendingSqliteMigration,
} from "./database-backup.ts";

const context = BACKGROUND_CONTEXT;

/** How other devices reach this server, as reported by the launcher (`bin/hadal.js`). */
export type AccessInfo = {
    mode: string;
    label: string;
    /** The address other devices should use, such as a tunnel's public https URL. */
    url?: string;
};

/** The extension module that runs Lancet Guard on tool calls. */
const GUARD_FILE = "guard.ts";
/** How long the server waits, when it stops, for extension modules' cleanups that wait. */
const CLEANUP_LIMIT_MS = 3000;
/** The extension module with the browser tool. While it is off, the Browser panel is off too. */
const BROWSER_FILE = "browser.ts";
const BROWSER_EXTENSION = "pocket-browser";
/** The extension module that is Lantern. */
const PIP_FILE = "pip.ts";
/** The extension module with the subagent tool, rebuilt when the models subagents may use change. */
const SUBAGENTS_FILE = "subagents.ts";
/** The hours a run may wait for a provider's limit, as the owner may choose them (0: not at all). */
const LIMIT_WAIT_CHOICES = [0, 1, 6, 12, 24];
/** The most models the owner may allow subagents. */
const MAX_SUBAGENT_MODELS = 50;
const HOSTS_FILE = "hosts.ts";

export { MAX_PEEKS } from "./app/clients.ts";
export {
    ARCHIVE_PAGE_DEFAULT,
    ARCHIVE_PAGE_MAX,
    decodeArchiveCursor,
    encodeArchiveCursor,
    subagentState,
} from "./app/session-list.ts";
export type {
    SessionArchivePage,
    SessionCursor,
    SessionListProjection,
    SessionRow,
    SubagentEntry,
    SubagentState,
} from "./app/session-list.ts";
export type { ArtifactOverviewEntry } from "./app/artifacts.ts";

export interface OpenOptions {
    dataDir: string;
    defaultCwd: string;
    supervised: boolean;
    log?: (line: string) => void;
    /** Tests register scripted providers here. */
    configureModels?: (models: ModelRuntime) => void;
    /** Tests shorten the limit gate's waits (`limit-gate.ts`). */
    limits?: Partial<LimitTuning>;
    /** The clock durable work runs by, such as scheduled messages. Tests move it ahead. */
    now?: () => number;
    /** The browser to run for the Browser panel and tool; null for none. Undefined finds one on this machine. */
    browser?: string | null;
    /** The home folder, whose `.agents/skills/` every session has. Undefined is HADAL's: `$HOME`. Tests use their own. */
    home?: string;
    /** Restart the server, as Menu → Restart server does (`main.ts`); undefined where nothing can (tests). */
    restart?: () => void;
    /** Where HADAL's own code is, for its updates; tests give a checkout of their own. */
    appRoot?: string;
    /** Tests only: a bubblewrap path, or null for missing. Undefined finds it on PATH. */
    sandboxBwrap?: string | null;
}

export class HadalApp {
    readonly config: ConfigStore;
    /** Push subscriptions and their keys; undefined until the server opened. */
    pushStore: PushStore | undefined;
    readonly approvals = new Approvals((id) => this.attribution.requesterOf(id));
    readonly guard = new LancetGuard();
    /** Other machines HADAL may work on over SSH, as the owner set them up (`hosts.ts`). */
    readonly hosts: Hosts;
    readonly dataDir: string;
    readonly defaultCwd: string;
    readonly supervised: boolean;
    readonly startedAt = Date.now();
    readonly #code = serverBuild();

    /**
     * This server's code (`serverBuild`) and how its modules present inputs: sessions a tab keeps, in its memory or on
     * the device, are good for a server of the same build, so they last across a restart but not across new code.
     */
    get build(): string {
        return presentedBuild(this.#code, this.webs.presentations());
    }
    /** Set by the launcher over IPC; undefined when the server runs on its own. */
    access: AccessInfo | undefined;
    harness!: Harness;
    models!: ModelRuntime;
    /** The owner's named accounts, by provider, beside each one's default sign-in. */
    accounts!: AccountStore;
    /** The credential store the model runtime signs in with: the shared file, and a named account in use. */
    accountAuth!: AccountCredentialStore;
    settings!: SettingsManager;
    loader!: ExtensionLoader;
    readonly commands = new Commands(this);
    readonly extensionCommands = new ExtensionCommands(this);
    readonly linkedSessions = new LinkedSessions(this);
    readonly extensionSessions = new ExtensionSessions(this);
    readonly collab = new Collab(this);
    readonly alerts = new Alerts(this);
    readonly providers = new Providers(this);
    /** OpenAI-compatible endpoints the owner adds in the Providers sheet, kept in HADAL's `models.json`. */
    readonly customProviders = new CustomProviders(this);
    /** Model requests that hit a limit wait for it to clear, then go on (`limit-gate.ts`). */
    readonly limits: LimitGate;
    /** Keeps the prompt cache warm while a run waits on a tool call (`cache-keeper.ts`). */
    readonly cacheKeeper: CacheKeeper;
    /** The llama-swap cards this server's requests use: a turn each by model, and what they wait for (`gpu.ts`). */
    readonly gpu = new Gpu();
    /** Folders only local models may see, and the sessions sealed to local models (`folder-lock.ts`). */
    readonly folderLocks: FolderLocks;
    /** General OS sandbox for local shell and codemode commands (`sandbox.ts`, the `sandbox` module). */
    readonly sandbox: Sandbox;
    /** Which models are on this machine, the LAN, or the tailnet. */
    readonly locality = new Locality();
    /** What the running server keeps in memory about conversations (`app/state.ts`). */
    readonly #state = new ConversationState();
    /** Connected tabs, the people behind them, and what goes to them (`app/clients.ts`). */
    readonly #clients: Clients;
    /** Open rooms and their lifetime (`app/rooms.ts`). */
    readonly #rooms = new Rooms({
        conversation: (id) => this.harness.conversation(id, context),
        create: (id) => new Room(this, id),
    });
    readonly schedules = new Schedules(this);
    /** Commands HADAL runs in the background, watched until they end (`background.ts`). */
    readonly background = new BackgroundTasks(this);
    /** Archives sessions that stay idle past the owner's days (`auto-archive.ts`). */
    readonly autoArchive = new AutoArchive(this);
    readonly goals = new Goals(this);
    readonly shell = new Shell(this);
    readonly spend = new Spend(this);
    /** Who HADAL works for in each conversation, and who wrote and queued each message. */
    readonly attribution = new Attribution(this);
    /** The conversation's folder: files, the viewer, changes, and uploads. */
    readonly workspace = new Workspace(this);
    /** The conversation's stored history, as people read it. */
    readonly transcripts = new Transcripts(this);
    /** HADAL's sessions from the terminal, which the owner can continue here. */
    readonly piSessions = new PiSessions(this);
    /** Lantern, the owner's assistant: its conversation, what its tools do, and the follows that report to it. */
    readonly pip = new Pip(this);
    /** Lantern's context kept small: compacted sooner than a session's, with summaries of its own (`pip-compact.ts`). */
    readonly pipCompaction = new PipCompaction(this);
    /** Sessions' context pruned before it is summarised, without a model call (`pruner.ts`). */
    readonly pruner = new Pruner(this);
    /** Architecture profiles: built-in table and the owner's `profiles/*.json`, checked on use (`profiles/`). */
    readonly profiles: Profiles;
    /** What a repeated tool call should not run again (`loop-guard.ts`), judged on the turn's own outcomes and the profile. */
    readonly loopGuard: LoopGuard;
    /** Sessions' watches of their pull requests (`watches.ts`). */
    readonly watches = new Watches(this);
    /** Lantern's standing orders on GitHub repositories: what happens there goes to Lantern or a session (`repo-watches.ts`). */
    readonly repoWatches = new RepoWatches(this);
    /** Webhooks: addresses other services post to, each a message to a session or Lantern (`hooks.ts`). */
    readonly hooks = new Hooks(this);
    /** Lessons HADAL keeps across sessions, for a project or everywhere. */
    readonly memory = new Memory(this);
    /** Durable run ledger and metabolism proposals (`ledger/`). */
    readonly ledger = new Ledger({ app: this });
    /** Configured OpenAI-compatible endpoints, health, load, queues, and providers (`endpoints/`). */
    readonly endpoints: EndpointRegistry;
    /** Each person's favorite working folders, shared by their devices. */
    readonly folderFavorites = new FolderFavorites(this);
    /** Artifacts published to anyone with their address (`share.ts`), which needs no sign-in. */
    readonly shares = new Shares(this);
    /** Extension modules' pages for anyone with the address (`public-links.ts`), which need no sign-in. */
    readonly publicLinks = new PublicLinks(this);
    /** What happens in the app, for extensions (`app-events.ts`, `host.on`). */
    readonly events = new AppEventBus((line) => this.#log(line));
    /** Values extensions hide from what commands and tools give back (`hidden.ts`, `host.hide`). */
    readonly hidden = new HiddenValues((id) =>
        Number(this.rootOf(id as unknown as ConversationId)),
    );
    /** What extensions add to the environment of each command (`hidden.ts`, `host.commandEnv`). */
    readonly commandEnvs = new CommandEnvs((line) => this.#log(line));
    /** Other people's drop-ins, from a reviewed index: found, installed off, read, updated, removed (`gallery.ts`). */
    readonly gallery = new Gallery(this);
    /** Updates of HADAL itself: the newest release, and updating to it (`updates.ts`). */
    readonly updates: Updates;
    /** Theme folders: the app's look and layout, built in and the owner's (`themes.ts`). */
    readonly themes: Themes;
    /** Each conversation's browser page, which HADAL and the people in the conversation share. */
    readonly browsers: Browsers;
    /** What extension modules add to the app: their routes, browser modules, and events (`extension-web.ts`). */
    readonly webs: ExtensionWebs;
    readonly #sessionViews: SessionListView;
    readonly #lifecycle: ConversationLifecycle;
    readonly #commits: Commits;
    readonly #policy: Policy;
    readonly #profilesView: ProfileSelections;
    readonly #skills: Skills;
    readonly #artifacts: Artifacts;
    /** The extensions installed now: every conversation runs with them, except Lantern's own, which Lantern alone selects. */
    #registry: Registry | undefined;
    #unsubscribeCommits: (() => void) | undefined;
    #unsubscribeRunEnds: (() => void) | undefined;
    #unsubscribeApprovals: (() => void) | undefined;
    #unsubscribeApprovalAsked: (() => void) | undefined;
    #unsubscribeBrowsers: (() => void) | undefined;
    #lockFile: string;
    #releaseLock: (() => void) | undefined;
    #openingStorage: Storage | undefined;
    #closing: Promise<void> | undefined;
    readonly #log: (line: string) => void;
    readonly #configureModels: ((models: ModelRuntime) => void) | undefined;
    /** Request shapers from the extension modules the owner turned on (`host.shapeModelRequests`). */
    readonly #shapers: ModelRequestShaper[] = [];
    /**
     * Each provider's registrations by extension modules (`host.registerModelProvider`), newest last: the newest is in
     * HADAL's runtime, and removing it puts back the one before.
     */
    readonly #modelProviders = new Map<string, { token: symbol; config: ProviderConfig }[]>();
    readonly #home: string;
    /** The clock durable work runs by. */
    readonly now: () => number;

    private constructor(options: OpenOptions) {
        this.#configureModels = options.configureModels;
        this.#home = options.home ?? (process.env.HOME || homedir());
        this.now = options.now ?? Date.now;
        this.dataDir = options.dataDir;
        this.defaultCwd = options.defaultCwd;
        this.supervised = options.supervised;
        this.updates = new Updates({
            appRoot: options.appRoot ?? APP_ROOT,
            version: hadalVersion(),
            supervised: options.supervised && options.restart !== undefined,
            // The launcher says so when it goes back to the version before a new one that does not start.
            rollback: env("ROLLBACK") === "1",
            npmRollback: env("NPM_ROLLBACK") === "1",
            restart: () => options.restart?.(),
            quiesce: (paused) => this.pauseReloads(paused),
            busy: () => this.#state.busyIds().length,
            log: (line) => this.#log(line),
            // Releases from somewhere else: a fork's, or a copy of HADAL's repository to try updates on.
            ...(env("UPDATES_REPO") ? { repository: env("UPDATES_REPO") } : {}),
        });
        this.config = new ConfigStore(options.dataDir);
        // `HADAL_SSH` names another ssh program: for tests, or an ssh that is not on the PATH.
        this.hosts = new Hosts(options.dataDir, () => this.config.hosts, env("SSH") || "ssh");
        this.#lockFile = join(options.dataDir, "harness.lock");
        this.#log = options.log ?? ((line) => console.log(line));
        this.endpoints = new EndpointRegistry({
            dataDir: options.dataDir,
            now: this.now,
            log: (line) => this.#log(line),
            onModelsChanged: () => {
                if (this.#registry !== undefined) {
                    this.providers.modelsChanged();
                }
            },
        });
        this.profiles = new Profiles({
            dataDir: options.dataDir,
            agentDir: getAgentDir(),
            warn: (line) => this.#log(`Profiles: ${line}`),
            engineFacts: (model) => this.gpu.facts(model.baseUrl, model.id),
        });
        this.#profilesView = new ProfileSelections({
            state: this.#state,
            profiles: this.profiles,
            models: () => this.models,
            agentState: (id) => this.agentState(id),
        });
        this.loopGuard = new LoopGuard({
            repeatLimit: (conversationId) =>
                this.#profilesView.ofConversation(conversationId).profile.loopGuard.repeats,
        });
        this.cacheKeeper = new CacheKeeper({
            log: (line) => this.#log(line),
            conversationOf: (sessionId) => this.#conversationOfSession(sessionId),
            isRunning: (conversationId) => this.#state.isBusy(conversationId as ConversationId),
            accountFor: (conversationId) => {
                const id = conversationId as ConversationId;
                const payer = this.spend.payer(id);

                return {
                    check: () => {
                        const person = this.config.userById(payer);

                        if (person === undefined || !this.#state.isBusy(id)) {
                            return false;
                        }

                        try {
                            this.spend.check(person, id);

                            return true;
                        } catch {
                            return false;
                        }
                    },
                    recordUsage: (message) => this.spend.recordModelUsage(id, payer, message),
                };
            },
        });
        this.limits = new LimitGate({
            hours: () => this.config.limitWaitHours,
            epoch: (provider) => this.providers.signInEpoch(provider),
            conversationOf: (sessionId) => this.#conversationOfSession(sessionId),
            changed: () => this.#limitsChanged(),
            started: (conversationId, view) => this.alerts.limitWait(conversationId, view),
            log: (line) => this.#log(line),
            file: join(options.dataDir, "provider-limits.json"),
            ...(options.limits === undefined ? {} : { tuning: options.limits }),
        });
        this.folderLocks = new FolderLocks({
            dataDir: options.dataDir,
            log: (line) => this.#log(line),
            ...(options.sandboxBwrap === undefined ? {} : { bwrap: options.sandboxBwrap }),
        });
        this.sandbox = new Sandbox({
            log: (line) => this.#log(line),
            notify: (message) => this.ownerNotice("warning", message),
            ...(options.sandboxBwrap === undefined ? {} : { bwrap: options.sandboxBwrap }),
        });
        this.browsers = new Browsers({
            dataDir: options.dataDir,
            ...(options.browser === undefined ? {} : { executable: options.browser }),
            log: (line) => this.#log(line),
            load: async (id) =>
                (await this.harness.snapshot(
                    BrowserDoc,
                    id as unknown as ConversationId,
                    context,
                )) ?? undefined,
            save: (id, saved) => {
                void this.harness
                    .commit(async (tx) => {
                        const doc = await tx.doc(BrowserDoc, id as unknown as ConversationId);

                        if (saved.url !== undefined && doc.url !== saved.url) {
                            doc.url = saved.url;
                        }

                        const viewport = saved.viewport;

                        if (
                            viewport !== undefined &&
                            JSON.stringify(doc.viewport) !== JSON.stringify(viewport)
                        ) {
                            doc.viewport = { ...viewport };
                        }
                    }, context)
                    .catch((error: unknown) =>
                        this.#log(`browser page not saved: ${describe(error)}`),
                    );
            },
        });
        this.themes = new Themes({
            builtIn: join(APP_ROOT, "web", "themes"),
            dataDir: options.dataDir,
            notify: (message) => this.ownerNotice("warning", message),
            // Everyone's tabs: a theme anyone may have chosen changed, or one came or went.
            changed: () => {
                const lists = { owner: this.themes.list(true), others: this.themes.list(false) };

                for (const client of this.#clients.clients) {
                    client.send(
                        "themes",
                        client.user.role === "owner" ? lists.owner : lists.others,
                    );
                }

                void this.#themeDefaultStillHere();
            },
            log: (line) => this.#log(line),
        });
        this.webs = new ExtensionWebs({
            changed: (access) => this.#clients.websChanged(access),
            deliver: (part, access, event, data, to) => {
                for (const client of this.#clients.clients) {
                    if (
                        (to === undefined || client.user.id === to) &&
                        mayUse(client.user, access)
                    ) {
                        client.send("ext", { module: part.module, event, data });
                    }
                }
            },
            // Everyone's tabs hear the new list in `hello`: commands are for guests too, not by a browser module's access.
            commandsChanged: () => this.#clients.websChanged("all"),
            presentationsChanged: () => {
                // A new build in `hello`: what tabs kept shows the inputs as presented before.
                this.#clients.websChanged("all");
                this.#rooms.each((room) => room.reproject());
            },
            log: (line) => this.#log(line),
            // Something about a module only the owner can mend: their tabs, as what it says can name the server's folders.
            warn: (message) => this.ownerNotice("warning", message),
            links: this.publicLinks,
            settings: (module) => this.config.extensionSettings(module),
        });
        this.#clients = new Clients({
            state: this.#state,
            rooms: this.#rooms,
            openRoom: (id) => this.room(id),
            releaseRoom: (room) => this.releaseRoom(room),
            config: this.config,
            dataDir: this.dataDir,
            hello: (user) => this.hello(user),
            sessionList: (user) => this.sessionList(user),
            subagents: (user) => this.subagents(user),
            canSee: (user, id) => this.canSee(user, id),
            rootOf: (id) => this.rootOf(id),
            themes: () => this.themes,
            browsers: () => this.browsers,
            pip: () => this.pip,
            gpu: () => this.gpu,
            pushStore: () => this.pushStore,
            isClosing: () => this.#closing !== undefined,
            log: (line) => this.#log(line),
        });
        this.#policy = new Policy({
            state: this.#state,
            folderLocks: this.folderLocks,
            locality: this.locality,
            workspace: this.workspace,
            hosts: this.hosts,
            sandbox: this.sandbox,
            hidden: this.hidden,
            commandEnvs: this.commandEnvs,
            providers: this.providers,
            models: () => this.models,
            harness: () => this.harness,
            cwdOf: (id) => this.cwdOf(id),
            sendAll: (event, data) => this.#clients.sendAll(event, data),
            scheduleSessions: () => this.#clients.scheduleSessions(),
        });
        this.#sessionViews = new SessionListView({
            state: this.#state,
            approvals: this.approvals,
            limits: this.limits,
            clients: this.#clients.clients,
            folderLocks: this.folderLocks,
            models: () => this.models,
            home: this.#home,
            canSee: (user, id) => this.canSee(user, id),
            sealedPolicy: (id) => this.sealedPolicy(id),
            ensureLoaded: (id) => this.ensureLoaded(id),
        });
        this.#lifecycle = new ConversationLifecycle({
            state: this.#state,
            attribution: this.attribution,
            background: this.background,
            harness: () => this.harness,
            hasClients: () => this.#clients.clients.size > 0,
            scheduleSessions: () => this.#clients.scheduleSessions(),
            log: (line) => this.#log(line),
        });
        this.#commits = new Commits({
            state: this.#state,
            lifecycle: this.#lifecycle,
            rooms: this.#rooms,
            clients: this.#clients,
            attribution: this.attribution,
            spend: this.spend,
            providers: this.providers,
            alerts: this.alerts,
            cacheKeeper: this.cacheKeeper,
            pipCompaction: this.pipCompaction,
            events: this.events,
            folderFavorites: this.folderFavorites,
            memory: this.memory,
            ledger: this.ledger,
            harness: () => this.harness,
            scheduleSessions: () => this.#clients.scheduleSessions(),
            log: (line) => this.#log(line),
        });
        this.#skills = new Skills({
            settings: () => this.settings,
            home: this.#home,
            workspaceScheme: (cwd) => this.workspaceScheme(cwd),
            cwdOf: (id) => this.cwdOf(id),
        });
        this.#artifacts = new Artifacts({
            state: this.#state,
            harness: () => this.harness,
            config: this.config,
            canSee: (user, id) => this.canSee(user, id),
        });
    }

    /**
     * A module's model provider goes into HADAL's runtime in place of the one in force, and stays until its removal. HADAL
     * merges a registration into the one before, so the one before goes first: a new version starts from its own config
     * alone. When HADAL refuses the config, the one before comes back and the registration throws.
     */
    #registerModelProvider(provider: string, config: ProviderConfig): () => void {
        const token = Symbol(provider);
        const registrations = this.#modelProviders.get(provider) ?? [];
        const previous = registrations.at(-1);

        if (previous !== undefined) {
            this.models.unregisterProvider(provider);
        }

        try {
            this.models.registerProvider(provider, config);
        } catch (error) {
            if (previous !== undefined) {
                this.models.registerProvider(provider, previous.config);
            }

            throw error;
        }

        // Only once HADAL took it: a registration that failed has no removal, and must not stand in for the one before.
        registrations.push({ token, config });
        this.#modelProviders.set(provider, registrations);
        this.#modelProviderChanged(provider);

        return () => this.#removeModelProvider(provider, token);
    }

    /** A registration goes. When it was in force, the one before it (another module's, or an older version's) is back. */
    #removeModelProvider(provider: string, token: symbol): void {
        const registrations = this.#modelProviders.get(provider);
        const index =
            registrations?.findIndex((registration) => registration.token === token) ?? -1;

        if (registrations === undefined || index < 0) {
            return;
        }

        const inForce = index === registrations.length - 1;

        registrations.splice(index, 1);

        if (registrations.length === 0) {
            this.#modelProviders.delete(provider);
        }

        if (!inForce) {
            return;
        }

        this.models.unregisterProvider(provider);
        const before = registrations.at(-1);

        if (before !== undefined) {
            try {
                this.models.registerProvider(provider, before.config);
            } catch (error) {
                this.#log(`Model provider ${provider} could not be put back: ${describe(error)}`);
            }
        }

        this.#modelProviderChanged(provider);
    }

    /** HADAL refreshes a provider locally once it changes: tabs get the models it has then, and sessions their state. */
    #modelProviderChanged(provider: string): void {
        if (this.#closing !== undefined) {
            return;
        }

        void this.models
            .refresh({ allowNetwork: false, providers: [provider] })
            .catch((error: unknown) => {
                this.#log(`Model provider ${provider} not refreshed: ${describe(error)}`);
            })
            .finally(() => {
                if (this.#closing === undefined) {
                    this.providers.modelsChanged();
                }
            });
    }

    /** While an update moves HADAL's checkout, edited web files and modules load nothing (`updates.ts`). */
    reloadsPaused = false;

    pauseReloads(paused: boolean): void {
        this.reloadsPaused = paused;
        this.loader?.pause(paused);
        this.themes?.pause(paused);
    }

    /** Publish an extension that a module changed in place (its tools or namespaces), so the registry sees it now. */
    refreshExtension(extension: Extension): void {
        const registry = this.#registry;

        if (registry?.snapshot().extension(extension.name) !== extension) {
            return;
        }

        registry.install(extension);
    }

    /** Write a line to the server log. */
    log(line: string): void {
        this.#log(line);
    }

    static async open(options: OpenOptions): Promise<HadalApp> {
        const app = new HadalApp(options);

        try {
            await app.#open();
        } catch (error) {
            if (app.#releaseLock !== undefined) {
                await app.close();
            }

            throw error;
        }

        return app;
    }

    async #open(): Promise<void> {
        this.#releaseLock = takeLock(this.#lockFile);

        try {
            this.pushStore = new PushStore(this.dataDir);
        } catch (error) {
            this.#log(`Push notifications are off: ${describe(error)}`);
        }

        this.settings = SettingsManager.create(this.defaultCwd);

        try {
            configureHttp(
                this.settings.getHttpIdleTimeoutMs() || 2_147_483_647,
                this.settings.getGlobalSettings().httpProxy,
            );
        } catch (error) {
            this.#log(`HTTP setup failed, using Node defaults: ${describe(error)}`);
        }

        const signIns = new FileCredentialStore();

        this.accounts = new AccountStore(join(this.dataDir, "accounts.json"));
        this.accountAuth = new AccountCredentialStore(signIns, this.accounts);
        this.models = await ModelRuntime.create({ credentials: this.accountAuth });
        // Closest to the wire: a sealed session's request to a model that is not local fails before anything is sent,
        // whichever wrapper above sends it (a retry, a replay, a route to another model).
        installLockGate(this.models as never, this.folderLocks, this.locality, (sessionId) =>
            this.#policy.sealedSession(sessionId),
        );
        // Innermost: observe the adapter payload only after the caller and all extension shapers finish.
        this.cacheKeeper.installPayloadObserver(this.models);
        installRequestShaping(this.models, this.#shapers, this.#log);
        this.providers.modelRefresh.watch(this.models);
        this.#configureModels?.(this.models);
        // Inside the timing wrapper: think tags escaped for DeepSeek-format models, and a looping answer stopped and cut.
        installThinkGuard(this.models, this.#log);
        measureModelStreams(this.models);
        // Outside the timing wrapper: each attempt is timed on its own, not the wait before it.
        this.limits.install(this.models);

        // Inside the cache keeper: a request it replays takes its turn on the card like any other.
        // HADAL_GPU_LANE=0 sends every request straight on, as before the lane.
        if (env("GPU_LANE") !== "0") {
            installGpuLane(this.models, this.gpu);
        }

        // Endpoint providers register before the model list is read; requests on them take a fair queue slot here.
        this.endpoints.attach(this.models);

        try {
            this.endpoints.load();
        } catch (error) {
            this.#log(`Endpoints config could not be loaded: ${describe(error)}`);
        }

        installEndpointLane(this.models, this.endpoints, {
            personOf: async (sessionId) => {
                const conversation = await this.#conversationOfSession(sessionId).catch(
                    () => undefined,
                );

                return conversation === undefined
                    ? undefined
                    : this.attribution.requesterOf(conversation as ConversationId);
            },
        });

        this.gpu.onChange(() => this.#clients.sendGpu());
        // Outermost: it sees each real request finish, and replays it through the wrappers below.
        this.cacheKeeper.install(this.models);
        await this.models.getAvailable().catch(() => []);
        this.endpoints.start();

        const registry = createRegistry();

        registry.install(CodingTools);
        // Durable work of the app itself, whatever extension modules are on.
        registry.install(
            defineExtension({
                name: "pocket-core",
                tasks: [
                    ResendTask,
                    this.commands.interruptTask,
                    this.shell.task,
                    this.commands.followTask,
                    this.extensionCommands.task,
                ],
                // Values extensions hide (`host.hide`) leave every tool's result before it is stored.
                hooks: [
                    hook(ToolTask, {
                        afterTool: (_call, result, api) => {
                            const cleaned = this.hidden.result(result, api.conversationId);

                            return cleaned === result ? undefined : cleaned;
                        },
                    }),
                ],
            }),
        );
        const host: HadalHost = {
            guard: this.guard,
            approvals: this.approvals,
            agentDir: getAgentDir(),
            dataDir: this.dataDir,
            pocketVersion: hadalVersion(),
            modelInfo: (spec) => modelInfo(this.models, spec),
            profileFor: (spec) => this.profileFor(spec),
            profileForConversation: (conversationId) => this.profileForConversation(conversationId),
            profileHasAnchoredEdit: () => this.profiles.hasAnchoredEditStyle(),
            skillPaths: () => {
                try {
                    return this.settings.getSkillPaths();
                } catch {
                    return [];
                }
            },
            skills: (cwd) => this.skills(cwd),
            resolveModel: (spec) => resolveModel(this.models, spec, this.signInNeeded),
            subagentModels: () => this.config.subagentModels,
            routerFor: (conversationId) => this.routerFor(conversationId),
            modelProblem: (ref, fresh) => this.providers.problem(ref, fresh),
            envFor: (conversationId) => this.envFor(conversationId),
            sandbox: this.sandbox,
            registerModelProvider: (provider, config) =>
                this.#registerModelProvider(provider, config),
            registerWorkspaceProvider: (scheme, provider) =>
                this.registerWorkspaceProvider(scheme, provider),
            shapeModelRequests: (shape) => {
                this.#shapers.push(shape);

                return () => {
                    const index = this.#shapers.indexOf(shape);

                    if (index >= 0) {
                        this.#shapers.splice(index, 1);
                    }
                };
            },
            fetchPublic: createPublicFetch(),
            requesterOf: (conversationId) => this.attribution.requesterOf(conversationId),
            folderLockCall: (conversationId, call) => this.folderLockCall(conversationId, call),
            loopGuard: this.loopGuard,
            roleOf: (personId) => this.config.userById(personId)?.role,
            on: (event, listener) => this.events.on(event, listener),
            ask: (request, askContext) => ask(this.approvals, request, askContext),
            hide: (value) => this.hidden.add(value),
            commandEnv: (provider) => this.commandEnvs.add(provider),
            browser: (conversationId, options) =>
                browserFor(
                    this.browsers,
                    () => this.browserOn(),
                    Number(conversationId),
                    options?.open === true,
                ),
            notice: (level, message, conversationId) => this.notice(level, message, conversationId),
            heldBack: (conversationId) => this.spend.heldBack(conversationId),
            onLimitsChanged: (listener) => this.spend.onLimitsChanged(listener),
            linkedSessions: this.linkedSessions,
            sessions: this.extensionSessions,
            cwdOf: (conversationId) => this.cwdOf(conversationId),
            schedules: this.schedules,
            background: this.background,
            autoArchive: this.autoArchive,
            goals: this.goals,
            browsers: this.browsers,
            pip: this.pip,
            pipCompaction: this.pipCompaction,
            pruner: this.pruner,
            watches: this.watches,
            repoWatches: this.repoWatches,
            memory: this.memory,
            ledger: this.ledger,
            endpoints: this.endpoints,
            readOnlyCalls: new Map(),
            reloadModule: async (file) => {
                await this.loader.reload(file);
            },
            refreshExtension: (extension) => this.refreshExtension(extension),
            gallery: this.gallery,
            updates: this.updates,
            text: Object.freeze({ quoted, defang }),
            thinkingLevels: THINKING_LEVELS,
            hosts: this.hosts,
            toolNames: () =>
                registry
                    .snapshot()
                    .tools()
                    .map(({ tool }) => tool.name),
        };

        this.#registry = registry;
        const dropIn = join(this.dataDir, "extensions");

        try {
            prepareDropInFolder(
                dropIn,
                modulesWith("@earendil-works/pi-durable"),
                Object.fromEntries(
                    Object.keys(hadalPackage.dependencies ?? {}).map((name) => [
                        name,
                        modulesWith(name),
                    ]),
                ),
            );
        } catch (error) {
            this.#log(`Drop-in extensions cannot import HADAL's packages: ${describe(error)}`);
        }

        try {
            linkTypes(dropIn, join(APP_ROOT, "types", "hadal.d.ts"));
        } catch (error) {
            this.#log(`The drop-in folder has no _hadal.d.ts or _pocket.d.ts: ${describe(error)}`);
        }

        this.loader = new ExtensionLoader(
            registry,
            host,
            { builtIn: join(APP_ROOT, "src", "server", "extensions"), dropIn },
            (file) => this.config.extensionChoice(file),
            // What a module's load says can name the server's folders, or quote a provider: the owner's to read.
            {
                webs: this.webs,
                notify: (level, message) => this.ownerNotice(level, message),
                scope: (file) => this.config.extensionScope(file),
            },
        );
        await this.themes.load().catch((error: unknown) => {
            this.#log(`Themes could not be read: ${describe(error)}`);
        });
        // A gallery update the server stopped in the middle of goes back first, so no extension loads half of one, and
        // a theme it had out of its folder is back before the owner's default is checked.
        await this.gallery.recover().catch((error: unknown) => {
            this.#log(`The extension gallery could not check its updates: ${describe(error)}`);
        });
        await this.#themeDefaultStillHere();
        await this.loader.loadAll();

        const renamed = migrateDatabase(this.dataDir);

        if (renamed !== undefined) {
            this.#log(renamed);
        }

        const databasePath = join(this.dataDir, DATABASE);
        let migration: PendingSqliteMigration | undefined;

        try {
            migration = pendingSqliteMigration(databasePath);
        } catch (error) {
            throw new Error(
                `Could not check whether ${DATABASE} needs a schema migration: ${describe(error)}. The database was not changed.`,
            );
        }

        if (migration !== undefined) {
            let backupPath: string;

            try {
                backupPath = await backupSqliteDatabase(
                    databasePath,
                    join(this.dataDir, BACKUP_DIR),
                    { schemaVersion: migration.from },
                );
            } catch (error) {
                throw new Error(
                    `Could not back up ${DATABASE} before migrating its SQLite schema from version ${String(migration.from)} to ${String(migration.to)}: ${describe(error)}. The database was not changed. Fix the backup folder or free disk space, then start HADAL again.`,
                );
            }

            this.#log(
                `Backed up ${DATABASE} to ${backupPath} before migrating its SQLite schema from version ${String(migration.from)} to ${String(migration.to)}.`,
            );
        }

        const storage = await openNodeSqliteStorage(databasePath);

        this.#openingStorage = storage;
        this.#lifecycle.setStorage(storage);
        this.harness = await Harness.open(
            storage,
            {
                models: this.models,
                registry,
                settings: this.#harnessSettings(),
                now: this.now,
                env: ({ conversationId, cwd }) =>
                    this.#policy.envForCwd(conversationId, cwd ?? this.defaultCwd),
                conversationCreated: async (tx, conversation) => {
                    // Every conversation gets the app's documents up front, so views can read them from the start.
                    await tx.doc(AuthorsDoc, conversation.id);
                    await tx.doc(ArtifactsDoc, conversation.id);
                    await tx.doc(SubagentsDoc, conversation.id);
                },
                onReport: (report) => this.notice("warning", describe(report.error)),
            },
            context,
        );

        this.#openingStorage = undefined;
        const recovered = await this.#lifecycle.recover(storage);

        await this.spend.load(recovered.conversations, {
            cold: recovered.cold,
            reconcile: recovered.reconcile,
        });

        // An observer that throws is detached for good: one commit's error must not stop the app hearing of the rest.
        const commits = this.harness.observeCommits({
            advance: (publication) => {
                try {
                    this.#commits.committed(publication);
                } catch (error) {
                    this.notice("warning", describe(error));
                }
            },
            end: () => {},
        });

        this.#unsubscribeCommits = () => commits.detach();
        this.#unsubscribeRunEnds = this.linkedSessions.watch();
        this.#unsubscribeApprovalAsked = this.approvals.onAsked((request) => {
            this.ledger.approvalRequested(request);
        });
        this.#unsubscribeApprovals = this.approvals.subscribe((id) => {
            this.#rooms.with(id, (room) => room.schedule());
            const root = this.rootOf(id);

            // A subagent's call waits on its session's peek tile too.
            if (root !== id) {
                this.#rooms.with(root, (room) => room.schedulePeek());
            }

            this.#clients.scheduleSessions();
            this.alerts.announceApprovals();
        });
        // A browser page's address, title, and loading go to the tabs watching its conversation, as they change.
        this.#unsubscribeBrowsers = this.browsers.subscribe((id, state) => {
            const conversationId = id as unknown as ConversationId;

            this.#clients.sendBrowser(conversationId, state);
        });

        if (this.guardOn()) {
            void this.guard.warm().catch(() => {});
        }

        await this.pip.tuneAll((line) => this.#log(line));
        // Work a previous process left unfinished continues now.
        this.harness.resume();
    }

    /**
     * Load the heavy documents of the session conversation `id` belongs to, once: when a room opens, or when a
     * request, a scheduled message, or an extension asks for a cold archived session.
     */
    async ensureLoaded(id: ConversationId): Promise<void> {
        return this.#lifecycle.ensureLoaded(id);
    }

    /** Read one cold conversation's authors and recover who HADAL works for, for spend reconciliation. */
    async ensureAttribution(id: ConversationId): Promise<void> {
        return this.#lifecycle.ensureAttribution(id);
    }

    /** A room read its documents for `id`: load the session's heavy state, reusing room documents already read. */
    async roomOpened(id: ConversationId, seed: RoomSeed): Promise<void> {
        return this.#lifecycle.roomOpened(id, seed);
    }

    /** How model requests stream here: Pi's timeout and retries. Pi Durable's requests and Lantern's summaries use them. */
    streamSettings(): { timeoutMs: number; maxRetryDelayMs?: number; maxRetries?: number } {
        const read = <T>(get: () => T): T | undefined => {
            try {
                return get();
            } catch {
                return undefined;
            }
        };

        const provider = read(() => this.settings.getProviderRetrySettings());
        const idle = read(() => this.settings.getHttpIdleTimeoutMs()) ?? 300_000;

        return {
            timeoutMs: provider?.timeoutMs ?? (idle === 0 ? 2_147_483_647 : idle),
            ...(provider?.maxRetryDelayMs === undefined
                ? {}
                : { maxRetryDelayMs: provider.maxRetryDelayMs }),
            ...(provider?.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
        };
    }

    #harnessSettings(): HarnessSettings {
        const settings = this.settings;

        const safe = <T>(read: () => T): T | undefined => {
            try {
                return read();
            } catch {
                return undefined;
            }
        };

        const registry = () => this.#registry;
        const stream = () => this.streamSettings();
        // Every model HADAL knows, so each gets room for its summary when HADAL's settings set no reserve (`compaction.ts`).
        const compaction = compactionReader(
            settings,
            (line) => this.#log(line),
            () => safe(() => this.models.getModels()) ?? [],
            () => {
                const snapshot = safe(() => this.profiles.snapshot());

                return (model) =>
                    snapshot === undefined ? undefined : snapshot.profileForModel(model);
            },
        );

        return {
            // A phase can wait for hours without changing state; repeated process kills must not park it.
            restartLimit: Infinity,
            // Every installed extension, in install order, but Lantern's: its tools and prompt are for its conversation only,
            // which selects it by name (`pip.ts`).
            get extensions() {
                return registry()
                    ?.snapshot()
                    .installed()
                    .filter((extension) => extension.name !== PIP_EXTENSION);
            },
            get stream() {
                return stream();
            },
            get compaction() {
                return withBackground(safe(compaction) ?? {}, settings);
            },
            get retry() {
                return safe(() => settings.getRetrySettings()) ?? {};
            },
            // Every message that waits goes in at once, so a queue of agents' messages and reports costs one turn, not
            // one each. HADAL's own setting, when the owner set one, still wins.
            get steeringMode() {
                return safe(() => settings.getSettings().steeringMode) ?? "all";
            },
            get followUpMode() {
                return safe(() => settings.getSettings().followUpMode) ?? "all";
            },
        } as HarnessSettings;
    }

    registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void {
        return this.#policy.registerWorkspaceProvider(scheme, provider);
    }

    workspaceScheme(cwd: string): string | undefined {
        return this.#policy.workspaceScheme(cwd);
    }

    /** A workspace URI reaches a provider's machines and keys: they are the owner's. */
    requireWorkspaceOwner(user: User, cwd: string): void {
        this.#policy.requireWorkspaceOwner(user, cwd);
    }

    async resolveCwd(cwd: string, signal?: AbortSignal): Promise<string> {
        return this.#policy.resolveCwd(cwd, signal);
    }

    /** Where a conversation's commands run: its folder here, or its workspace provider's env. */
    envFor(id: ConversationId): ExecutionEnv {
        return this.#policy.envFor(id);
    }

    // ─── Folder locks ───────────────────────────────────────────────────────

    /**
     * The policy a conversation is sealed to, and the folder that sealed it: it is sealed, works in a locked folder
     * (which seals it), or is a subagent of one that is. A narrower policy found on the way wins.
     */
    sealedPolicy(id: ConversationId): SealedPolicy | undefined {
        return this.#policy.sealedPolicy(id);
    }

    /** Whether a conversation must keep to the models its folder's policy allows. */
    sealedConversation(id: ConversationId): boolean {
        return this.#policy.sealedConversation(id);
    }

    /**
     * Which lock policies a conversation's current model passes. A lock keeps out the models its policy does not
     * allow; it does not keep an allowed model in. With no model known, none.
     */
    lockPermits(id: ConversationId): Permits {
        return this.#policy.lockPermits(id);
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
        return this.#policy.folderLockCall(conversationId, call);
    }

    /** Why a conversation may not use a model, under its lock's policy; undefined when it may. */
    async lockModelProblem(
        id: ConversationId,
        ref: { provider: string; modelId: string },
    ): Promise<string | undefined> {
        return this.#policy.lockModelProblem(id, ref);
    }

    /** Whether a conversation's current model is local. */
    localModel(id: ConversationId): boolean {
        return this.#policy.localModel(id);
    }

    /**
     * Whether `viewer` may read sealed conversation `target`: only on a model the target's policy allows, and reading
     * seals the viewer to that policy too. Any other pair is free.
     */
    mayRead(viewer: ConversationId, target: ConversationId): boolean {
        return this.#policy.mayRead(viewer, target);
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
        return this.#policy.lockFolder(user, path, hide, policy, remote);
    }

    unlockFolder(user: User, path: string): boolean {
        return this.#policy.unlockFolder(user, path);
    }

    /** Change a lock's policy (owner only). A session already sealed keeps the narrower policy it has. */
    setFolderPolicy(user: User, path: string, policy: LockPolicy) {
        return this.#policy.setFolderPolicy(user, path, policy);
    }

    folderLockView() {
        return this.#policy.folderLockView();
    }

    // ─── Clients ────────────────────────────────────────────────────────────

    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void {
        this.#clients.notice(level, message, conversationId);
    }

    /** A notice for the owner's tabs alone: about what only they may change. */
    ownerNotice(level: "info" | "warning" | "error", message: string): void {
        this.#clients.ownerNotice(level, message);
    }

    /** The conversation whose generation or compaction sends requests under a provider session id: only those wait. */
    async #conversationOfSession(sessionId: string): Promise<number | undefined> {
        for (const id of new Set([...this.#state.busyIds(), ...this.#state.compactingIds()])) {
            const mine = await this.harness
                .snapshot(ProviderDoc, id, context)
                .catch(() => undefined);

            if (mine?.sessionId === sessionId) {
                return Number(id);
            }
        }

        return undefined;
    }

    /** Conversations that were in a wait for a limit, or are now: their views and the session list show the change. */
    #limitWaiting = new Set<number>();

    #limitsChanged(): void {
        const now = new Set(this.limits.waits().map((wait) => wait.conversationId));
        const changed = new Set([...this.#limitWaiting, ...now]);

        this.#limitWaiting = now;

        for (const id of changed) {
            const conversation = id as unknown as ConversationId;

            // A subagent's wait shows in its session's subagents bar too.
            for (const room of new Set([conversation, this.rootOf(conversation)])) {
                this.#rooms.with(room, (open) => open.schedule());
            }
        }

        if (changed.size > 0) {
            this.#clients.scheduleSessions();
        }
    }

    /** Every open view builds itself again: what it shows from outside its documents changed (a model's sign-in). */
    refreshViews(): void {
        this.#rooms.each((room) => room.schedule());
    }

    /** Every connected tab. */
    get clients(): ReadonlySet<Client> {
        return this.#clients.clients;
    }

    /** Tell every browser to reload, after a web file changed. */
    reloadClients(file: string): void {
        this.#clients.reloadClients(file);
    }

    /**
     * Start sending a tab its events. The tab may close during the waits here (opening a room, or the guard's status
     * right after a restart, when every browser reconnects at once): `detach` has then run, and the tab must not be added.
     */
    async attach(client: Client): Promise<void> {
        return this.#clients.attach(client);
    }

    /**
     * Show a tab another session, or none (the list), on the connection it has (`connection`, the id its `hello`
     * carried): it leaves the room of the one it showed, and gets what the new one has as a new connection would, with
     * what it kept of it (`have`). No new connection means no hello, session list, or Lantern state again, and nobody sees
     * this person leave and come back. `switched` goes first: every event of a session after it is the new one's. A switch
     * numbered `seq` below one already taken arrived late, and is dropped. False when no such connection is open (it
     * closed, or the server started again): the tab connects again instead.
     */
    switchTo(
        user: User,
        connection: string,
        id: ConversationId | undefined,
        have: Client["have"],
        seq: number,
    ): boolean {
        return this.#clients.switchTo(user, connection, id, have, seq);
    }

    detach(client: Client): void {
        this.#clients.detach(client);
    }

    /**
     * The sessions a connection shows as peek tiles on its screen now, and the subagents its subagents bar shows. Each
     * gets short `peek` updates while it stays there; the rest stop, and their views close as they do when the last tab
     * leaves. Conversations this person may not see are left out. `connection` is the id its `hello` carried. A list
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setPeeks(user: User, connection: string, ids: readonly ConversationId[], seq?: number): void {
        this.#clients.setPeeks(user, connection, ids, seq);
    }

    /**
     * A tab opened or closed its Lantern panel. While it is open, the tab gets Lantern's conversation as `pipview` events, from a
     * view of its own beside the one the tab shows, and counts as looking at Lantern, so its answers push nothing. Opening
     * makes this person's Lantern the first time. A request numbered `seq` below one already taken arrived late, and is
     * dropped.
     */
    async setPip(user: User, connection: string, on: boolean, seq?: number): Promise<void> {
        return this.#clients.setPip(user, connection, on, seq);
    }

    /** A tab was hidden or shown: hidden tabs show their person as away, and let push notifications through. */
    setVisible(user: User, tab: string, visible: boolean): void {
        this.#clients.setVisible(user, tab, visible);
    }

    /**
     * Send a notification to this person's embedders (apps that show HADAL and its notifications
     * themselves), over their live connections: Web Push cannot reach them. Each connected one gets
     * it; the embedder shows one per tag. Returns how many got it.
     */
    notifyEmbedders(userId: string, message: EmbedderMessage): number {
        return this.#clients.notifyEmbedders(userId, message);
    }

    /** Whether any embedder that shows notifications is connected now. */
    hasEmbedders(): boolean {
        return this.#clients.hasEmbedders();
    }

    /** Is this person looking at this conversation right now, in a visible tab? */
    watching(userId: string, id: ConversationId): boolean {
        return this.#clients.watching(userId, id);
    }

    /** Change someone's name: shown at once on their messages, in the people lists, and on their avatar. */
    rename(user: User, name: string): void {
        this.#clients.rename(user, name);
    }

    /** Set (bytes) or clear (undefined) someone's picture; everyone's lists show it at once. */
    setAvatar(user: User, bytes: Buffer | undefined): void {
        this.#clients.setAvatar(user, bytes);
    }

    /**
     * The people with access to this server as `viewer` may see them: who is online now, and when the others were last
     * here. People invited to one session see only those who share it, and not which sessions others are limited to.
     */
    people(viewer: User) {
        return this.#clients.people(viewer);
    }

    // ─── Access ─────────────────────────────────────────────────────────────

    /** A session's conversations: itself and the subagents under it that are known here. */
    conversationsOf(root: ConversationId): ConversationId[] {
        return [
            ...new Set([root, ...this.#state.agentIds().filter((id) => this.rootOf(id) === root)]),
        ];
    }

    /** The conversation that spawned a subagent's; undefined for any other conversation. */
    parentOf(id: ConversationId): ConversationId | undefined {
        return this.#state.parentOf(id);
    }

    /** The session a conversation belongs to: itself, or the session its subagent chain started from. */
    rootOf(id: ConversationId): ConversationId {
        return this.#state.rootOf(id);
    }

    /**
     * People invited to one session see only that session and its subagents. A Lantern is its own person's alone: its tools
     * act as them, so anyone else who could write to it would act as them too.
     */
    canSee(user: User, id: ConversationId): boolean {
        const root = this.rootOf(id);
        const pip = this.#state.meta(root)?.pip;

        if (pip !== undefined && pip !== user.id) {
            return false;
        }

        return user.sessions === undefined || user.sessions.includes(String(root));
    }

    requireSee(user: User, id: ConversationId): void {
        if (!this.canSee(user, id)) {
            throw new HttpError(404, "This session is not shared with you.");
        }
    }

    /** Viewers read, chat, and react; they never make HADAL do anything. */
    requireSteer(user: User): void {
        if (user.role === "viewer") {
            throw new HttpError(
                403,
                "You can view this session but not steer HADAL. Ask the owner for steering rights.",
            );
        }
    }

    /** While take turns is on, only the driver sends to HADAL or changes its settings. */
    async requireDriver(id: ConversationId, user: User): Promise<void> {
        this.requireSteer(user);
        const turns = await this.harness.snapshot(TurnsDoc, this.rootOf(id), context);

        if (turns?.on !== true || turns.driver === user.id) {
            return;
        }

        const driver = turns.driver === undefined ? undefined : this.config.userById(turns.driver);

        throw new HttpError(
            409,
            driver === undefined
                ? "Take turns is on: take the wheel first."
                : `${driver.name} is driving. Ask to drive first.`,
        );
    }

    /**
     * Every subagent in the sessions this person can see, for the subagents board, but a session's oldest finished ones
     * past `BOARD_FINISHED`. Archived sessions are left out, unless one of their subagents works or waits there.
     */
    subagents(user?: User) {
        return this.#sessionViews.subagents(user);
    }

    /**
     * A tab opened or closed the subagents board: while open, it gets every subagent with each session list. A request
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setBoard(user: User, connection: string, on: boolean, seq?: number): void {
        this.#clients.setBoard(user, connection, on, seq);
    }

    /** A conversation's shared view, opened when no tab has it open. Hand it to `releaseRoom` when done with it. */
    async room(id: ConversationId): Promise<Room> {
        return this.#rooms.room(id);
    }

    /** A conversation's shared view if it is open now; undefined otherwise, without opening it. */
    openRoom(id: ConversationId): Promise<Room> | undefined {
        return this.#rooms.open(id);
    }

    /** Close a room shortly after its last tab (or peek tile) left, unless one comes back first. */
    releaseRoom(room: Room): void {
        this.#rooms.release(room);
    }

    /** All signed-in models, with HADAL's enabledModels scope marked for the picker. */
    async modelList() {
        // HADAL settings are read from JSON; the SDK expects an array of strings.
        const configured = this.settings.getEnabledModels();
        const patterns = Array.isArray(configured)
            ? configured.filter((pattern): pattern is string => typeof pattern === "string")
            : [];
        // The scope asks HADAL which models are available, which reads its sign-ins: one that cannot be read leaves the
        // scope out, as in a picker without one, rather than failing `hello` and with it every tab.
        const { scopedModels } =
            patterns.length > 0
                ? await resolveModelScopeWithDiagnostics(patterns, this.models).catch(() => ({
                      scopedModels: [],
                  }))
                : { scopedModels: [] };

        const list = modelList(
            this.models,
            this.config,
            this.signInNeeded,
            scopedModels,
            (provider) => {
                const accounts = this.accounts.accountsOf(provider);

                return accounts.length > 1 ? accounts.find((each) => each.active)!.name : undefined;
            },
        );

        // Which are local, for a locked session's picker: names are looked up once, then kept for ten minutes. With
        // nothing locked, only what needs no lookup (an address, localhost) is marked: no request waits on DNS.
        if (this.folderLocks.guarding) {
            await Promise.all(
                this.models.getAvailableSnapshot().map((model) => this.locality.check(model)),
            ).catch(() => []);
        }

        return list.map((summary) => {
            const model = this.models.getModel(summary.provider, summary.id);
            const local = model !== undefined && this.locality.known(model) === true;
            const origin = classify({ provider: summary.provider, id: summary.id, local });

            return {
                ...summary,
                ...(local ? { local: true as const } : {}),
                origin,
            };
        });
    }

    /** The active profile for `provider/modelId` (or a bare id), with local facts and the reason for the choice. */
    profileFor(spec: string): ProfileSelection {
        return this.#profilesView.forSpec(spec);
    }

    /** The active profile for a conversation's current model; never loads a model or contacts a provider. */
    async profileForConversation(conversationId: ConversationId): Promise<ProfileSelection> {
        return this.#profilesView.forConversation(conversationId);
    }

    /**
     * Someone started writing in a session: when its model is a llama-swap model that is not on the card and nothing
     * else uses the card, start loading it now, so the answer does not wait for the load (`Gpu.warm`).
     */
    async warmFor(id: ConversationId, user: User): Promise<boolean> {
        this.requireSee(user, id);
        this.requireSteer(user);

        const ref = (await this.agentState(id))?.model;
        const model =
            ref === undefined ? undefined : this.models.getModel(ref.provider, ref.modelId);

        return model === undefined ? false : await this.gpu.warm(model);
    }

    async hello(user: User) {
        return {
            user: {
                id: user.id,
                name: user.name,
                role: user.role,
                ...(user.sessions === undefined ? {} : { sessions: user.sessions.map(Number) }),
            },
            users: this.people(user),
            models: await this.modelList(),
            gpu: this.gpu.status(),
            folderLocks: this.folderLockView(),
            guard: await this.guardStatus(),
            server: {
                pocketVersion: hadalVersion(),
                supervised: this.supervised,
                startedAt: this.startedAt,
                home: homedir(),
                defaultCwd: this.defaultCwd,
                extensions: this.loader.extensionNames(),
                // The browser modules this person's tabs load (`extension-ui.js`), each with the tools its module
                // installs: the only ones whose calls it may describe (`pocket.toolCall`).
                ui: this.#browserModules(user),
                // The commands this person may run: viewers none, guests the ones for conversations.
                extensionCommands: this.webs
                    .commands()
                    .filter(
                        (command) =>
                            user.role === "owner" ||
                            (user.role === "guest" && command.scope === "conversation"),
                    ),
                // Tells the web app this server has people chat and typing indicators.
                chat: true,
                // Manual refresh reloads shared model configuration and catalogs; only the owner may start it.
                refreshModels: user.role === "owner",
                // Tells the web app this server sends peek tiles (`POST /api/peeks`, `peek` events).
                peeks: true,
                // Tells the web app it may show another session on the connection it has (`POST /api/switch`).
                switches: true,
                // Sessions tabs keep are good for servers of this build (`have`).
                build: this.build,
                // Whether a browser may keep sessions on the device (IndexedDB), for every tab and across reloads:
                // `HADAL_SESSION_CACHE=off` keeps them in each tab's memory only, and has browsers drop what they
                // kept on the device.
                deviceCache: env("SESSION_CACHE") !== "off",
                // This server's clock: peek tiles compare the browser's looks with when runs ended here.
                now: Date.now(),
                // Collaboration features: 2 adds roles, take turns, reactions, pins, notes, mentions, and push.
                collab: 2,
                reactions: REACTIONS,
                approvalRule: this.config.approvalRule,
                // The model and thinking level new sessions start with, or null for the last one picked.
                defaultModel: this.config.defaultModel ?? null,
                // The theme and colors of browsers that have not chosen their own, or null for the app's own.
                themeDefault: this.config.themeDefault ?? null,
                // The models HADAL may start subagents on: the owner's to see and change.
                ...(user.role === "owner"
                    ? { subagentModels: [...this.config.subagentModels] }
                    : {}),
                // Other machines HADAL may work on over SSH: the owner's to see and change.
                ...(user.role === "owner"
                    ? {
                          hosts: this.config.hosts.map((each) => ({ ...each })),
                          // This machine's name, so the run log can say where "here" is.
                          hostname: hostname(),
                      }
                    : {}),
                // This person may have a Lantern, the assistant over every screen (`pip.ts`).
                pip: this.pip.available(user),
                // Tokens of context above which Lantern compacts itself once idle; 0: only as sessions do.
                pipCompactAt: this.pipCompaction.compactAt,
                // The most hours a run waits for a provider's limit to clear; 0: it does not wait (`limit-gate.ts`).
                limitWaitHours: this.config.limitWaitHours,
            },
            // Read after the guard's wait, so a connecting device does not replace a live update with an older list.
            folderFavorites: await this.folderFavorites.list(user),
            // Every theme folder, for Appearance and for the look this tab uses (`theme.js`).
            themes: this.themes.list(user.role === "owner"),
        };
    }

    #browserModules(user: User) {
        const tools = new Map(
            this.loader
                .list()
                .map((each) => [
                    each.file.replace(/\.ts$/, ""),
                    each.extensions.flatMap((extension) => extension.tools),
                ]),
        );

        return this.webs
            .clients(user)
            .map((each) => ({ ...each, tools: tools.get(each.module) ?? [] }));
    }

    /**
     * Send the session list to every attached tab now, cancelling a debounce that waits behind it. Bulk archive calls
     * this once per batch so tabs update once per 50 archived sessions, not once per session.
     */
    flushSessionList(): void {
        this.#clients.flushSessionList();
    }

    /** The session list, with who is in each session and its newest chat message. Scoped people see only theirs. */
    sessions(user?: User) {
        return this.#sessionViews.sessions(user);
    }

    /**
     * The session list for a browser: active rows only, with the archive count and its newest effective `updatedAt`.
     * Archived rows are not built here; `archivedPage` builds one page of them on request.
     */
    sessionList(user?: User) {
        return this.#sessionViews.sessionList(user);
    }

    /** One session's row for a browser opening it by address, when the list does not carry it. */
    sessionSummary(user: User, id: ConversationId) {
        return this.#sessionViews.sessionSummary(user, id);
    }

    /**
     * One session's row after loading a cold archived session's room documents, for opening it by address. Access is
     * checked first, so an unseen session loads nothing.
     */
    async sessionSummaryLoaded(user: User, id: ConversationId) {
        return this.#sessionViews.sessionSummaryLoaded(user, id);
    }

    /** Whether a session's title, folder, or model matches a server search `needle` (already lower case). */
    matchesSessionQuery(
        session: { title?: string; cwd?: string; model?: string },
        needle: string,
    ): boolean {
        return this.#sessionViews.matchesSessionQuery(session, needle);
    }

    /**
     * One page of archived sessions the person can see, newest first by effective `updatedAt` then id. `before` is the
     * cursor after which the page continues; `q` filters title, folder, and model. Rows are built only for the slice.
     */
    archivedPage(
        user: User | undefined,
        options: { before?: SessionCursor; limit?: number; q?: string } = {},
    ) {
        return this.#sessionViews.archivedPage(user, options);
    }

    /**
     * The model a subagent runs on, for its row in the subagents bar and on the board, and whether it is another model
     * than its parent's; none before its agent is known.
     */
    subagentModel(id: ConversationId) {
        return this.#sessionViews.subagentModel(id);
    }

    isBusy(id: ConversationId): boolean {
        return this.#state.isBusy(id);
    }

    /**
     * Why the session's last run failed, while it is idle after it: also a failure that left no failed answer, such as
     * a compaction that could not be written. Undefined once a run starts again.
     */
    runFailure(id: ConversationId): string | undefined {
        return this.#state.isBusy(id) ? undefined : this.#state.failureOf(id);
    }

    /** The conversations with a run going. */
    busyConversations(): ConversationId[] {
        return this.#state.busyIds();
    }

    /** The catalogue entry of a session; undefined for subagents and other conversations. */
    sessionMeta(id: ConversationId): SessionMeta | undefined {
        return this.#state.meta(id);
    }

    /** When a session last moved up: the newer of its catalogue time and its stored activity. */
    sessionUpdatedAt(id: ConversationId): number | undefined {
        const meta = this.#state.meta(id);

        return meta === undefined
            ? undefined
            : Math.max(meta.updatedAt, this.#state.activityOf(String(id)) ?? 0);
    }

    /** Every session's catalogue entry, Lantern's included, by id. */
    sessionCatalogue(): Readonly<Record<string, SessionMeta>> {
        return this.#state.sessions;
    }

    /** When a session's last run ended, since this server started. */
    endedAt(id: ConversationId): number | undefined {
        return this.#state.endedAt(id);
    }

    async conversationTitle(id: ConversationId): Promise<string> {
        const meta = this.#state.meta(id);

        if (meta !== undefined) {
            return meta.title ?? "New session";
        }

        return `Conversation ${String(id)}`;
    }

    conversationInfo(room: Room) {
        const meta = this.#state.meta(room.id);
        const agent = (room.value?.docs["pi.agent"] ?? {}) as AgentState;
        const forkedFrom = meta?.forkedFrom;
        const root = this.rootOf(room.id);
        const subagent = meta === undefined && room.parent !== undefined;
        // A subagent shows what it cost itself: the session's spend and limit are on the session.
        const budget = subagent ? undefined : this.#state.meta(root)?.budget;
        const sealed = this.folderLocks.guarding ? this.sealedPolicy(room.id) : undefined;

        return {
            id: room.id,
            kind:
                meta === undefined
                    ? room.parent === undefined
                        ? "conversation"
                        : "subagent"
                    : "session",
            title:
                meta?.title ??
                room.subagentName ??
                (meta === undefined ? `Conversation ${String(room.id)}` : "New session"),
            cwd: agent.cwd ?? meta?.cwd ?? this.defaultCwd,
            archived: meta?.archived === true,
            // Lantern's own conversation, opened as a page: some session things (a PR to watch) are not for it.
            ...(meta?.pip === undefined ? {} : { pip: true }),
            ...(room.parent === undefined ? {} : { parent: room.parent }),
            // Kept to the models its folder's policy allows, or to the stricter one it read (`folder-lock.ts`).
            ...(sealed === undefined
                ? {}
                : {
                      sealed: true as const,
                      sealedPolicy: sealed.policy,
                      ...(sealed.path === undefined ? {} : { sealedPath: sealed.path }),
                  }),
            ...(room.subagentName === undefined ? {} : { subagentName: room.subagentName }),
            // Each browser finds the source's title in its own session list, so only people who can open it get a link.
            ...(forkedFrom === undefined ? {} : { forkedFrom }),
            // The session's spend with its subagents', and its limit, with what counts against it.
            spend: {
                spent: subagent
                    ? this.spend.conversationSpent(room.id)
                    : budget === undefined
                      ? this.spend.sessionSpent(root)
                      : this.spend.budgetSpent(root),
                ...(budget === undefined ? {} : { budget }),
            },
            ...(meta?.worktree === undefined
                ? {}
                : { worktree: { branch: meta.worktree.branch, source: meta.worktree.source } }),
            // Whether a fork could get a worktree of its own.
            ...(meta === undefined
                ? {}
                : { inRepository: this.workspace.inRepository(agent.cwd ?? meta.cwd) }),
        };
    }

    /** What a conversation runs with: its model, thinking level, folder, and instructions. */
    /** An installed tool by name, as the registry holds it now; undefined when no extension that is on has it. */
    toolNamed(name: string): ToolRegistration | undefined {
        return this.#registry
            ?.snapshot()
            .installed()
            .flatMap((extension) => extension.tools ?? [])
            .find((tool) => tool.name === name);
    }

    async agentState(id: ConversationId): Promise<AgentState | undefined> {
        await this.ensureLoaded(id);

        return (
            this.#state.agentOf(id) ??
            ((await this.harness.snapshot(AgentDoc, id, context)) as AgentState | undefined)
        );
    }

    /** A conversation's handle; 404 when it does not exist. */
    /** Where a conversation's context goes: system prompt by section, tool schemas, and history by kind. */
    async contextMeter(id: ConversationId): Promise<ContextMeter> {
        return contextMeter((await (await this.conversation(id)).context(context)).messages);
    }

    /** The context baseline the owner took here, if any: what the context measured like before a change. */
    async contextBaseline(id: ConversationId) {
        const baseline = await this.harness.snapshot(ContextBaselineDoc, id, context);

        return baseline?.takenAt === 0 ? undefined : baseline;
    }

    /** Take the conversation's context meter as the baseline the next meter is diffed against. */
    async takeContextBaseline(id: ConversationId) {
        const meter = await this.contextMeter(id);
        const takenAt = Date.now();

        await this.harness.commit(async (tx) => {
            Object.assign(await tx.doc(ContextBaselineDoc, id), {
                takenAt,
                measured: meter.measured,
                tokens: meter.tokens,
                rows: meter.rows,
            });
        }, context);

        return { takenAt, measured: meter.measured, tokens: meter.tokens, rows: meter.rows };
    }

    /** Forget the baseline, so the next meter stands on its own. */
    async clearContextBaseline(id: ConversationId) {
        await this.harness.commit(async (tx) => {
            Object.assign(await tx.doc(ContextBaselineDoc, id), {
                takenAt: 0,
                measured: false,
                tokens: 0,
                rows: [],
            });
        }, context);
    }

    async conversation(id: ConversationId): Promise<Conversation> {
        await this.ensureLoaded(id);
        const conversation = await this.harness.conversation(id, context);

        if (conversation === undefined) {
            throw new HttpError(404, `Conversation ${String(id)} does not exist`);
        }

        return conversation;
    }

    /**
     * Why this person may not allow a call, or undefined when they may. With the "others" rule, a guest cannot allow a
     * call their own message led to; the owner always can. Denying is open to anyone who can steer.
     */
    cannotAllow(user: User, request: ApprovalRequest): string | undefined {
        if (user.role === "viewer") {
            return "You can view this session but not steer HADAL.";
        }

        // An ask (`host.ask`) is answered by the person HADAL works for: what it asks for is theirs. With nobody known, the
        // owner answers it. Anyone who can steer can decline it.
        if (request.form !== undefined) {
            const answerer =
                request.requestedBy ?? this.config.users.find((each) => each.role === "owner")?.id;

            return answerer === user.id
                ? undefined
                : "Only the person HADAL works for here can answer this.";
        }

        if (this.config.approvalRule !== "others" || user.role === "owner") {
            return undefined;
        }

        // Not knowing who asked is not knowing that it was someone else.
        if (request.requestedBy === undefined) {
            return "Nobody is known to have asked for this call, so only the owner can allow it.";
        }

        return request.requestedBy === user.id
            ? "Someone else has to allow a call that your message led to."
            : undefined;
    }

    async answerApproval(
        id: string,
        allow: boolean,
        user: User,
        values?: unknown,
    ): Promise<boolean> {
        this.requireSteer(user);
        const request = this.approvals.all().find((each) => each.id === id);

        if (request === undefined || !this.canSee(user, request.conversationId)) {
            return false;
        }

        const refused = allow ? this.cannotAllow(user, request) : undefined;

        if (refused !== undefined) {
            throw new HttpError(403, refused);
        }

        let given: Record<string, string> | undefined;

        // An ask's answer is what was typed, each field filled in: a plain Allow (from a notification, say) is not one.
        if (allow && request.form !== undefined) {
            try {
                given = checkValues(request.form.fields, values);
            } catch (error) {
                throw new HttpError(400, describe(error));
            }
        }

        if (
            !this.approvals.answer(id, {
                allow,
                by: user.name,
                ...(given === undefined ? {} : { values: given }),
            })
        ) {
            return false;
        }

        this.ledger.approvalDecided(request, allow);

        const conversationId = request.conversationId;

        if (request.callId !== undefined) {
            const callId = request.callId;

            await this.harness
                .commit(async (tx) => {
                    (await tx.doc(DecisionsDoc, conversationId)).calls[callId] = {
                        allow,
                        by: user.name,
                        userId: user.id,
                        at: Date.now(),
                        ...(request.form === undefined ? {} : { ask: true as const }),
                    };
                }, context)
                .catch((error: unknown) => this.#log(`decision not recorded: ${describe(error)}`));
        }

        const form = request.form;
        const what =
            form === undefined
                ? `${allow ? "allowed" : "denied"} the ${request.tool} call: ${request.subject}`
                : `${allow ? "answered" : "declined"}: ${form.fields.some((field) => field.choices) ? request.reason : request.subject}`;

        await this.collab.activity(conversationId, user, snippet(what, 160));

        return true;
    }

    /** The owner changes what someone may do: their role, or which session they may open. */
    setAccess(owner: User, userId: string, patch: { role?: unknown; sessions?: unknown }): void {
        this.#clients.setAccess(owner, userId, patch);
    }

    removeUser(owner: User, userId: string): void {
        this.#clients.removeUser(owner, userId);
    }

    /**
     * How other devices reach this server, from the launcher. People who signed in through another Cloudflare quick
     * tunnel can never sign in again (its address is gone, and their cookie works only there), so they are removed.
     */
    setReach(access: AccessInfo | undefined): void {
        this.access = access;
        let current: string | undefined;

        try {
            current = access?.url === undefined ? undefined : new URL(access.url).host;
        } catch {}

        for (const user of [...this.config.users]) {
            if (user.role !== "owner" && user.tunnel !== undefined && user.tunnel !== current) {
                this.#clients.forget(user.id);
            }
        }
    }

    /**
     * Every artifact in the sessions this person can see, for the artifacts overview: one entry for each, with its
     * current (latest) version and how many versions it has. Archived sessions are left out. Newest first.
     */
    async artifactOverview(user: User): Promise<ArtifactOverviewEntry[]> {
        return this.#artifacts.artifactOverview(user);
    }

    async artifactBody(id: ConversationId, artifact: string, version?: number) {
        return this.#artifacts.artifactBody(id, artifact, version);
    }

    /** One manifest asset. Missing names must not load the rest of a potentially large bundle. */
    async artifactAsset(id: ConversationId, artifact: string, version: number, name: string) {
        return this.#artifacts.artifactAsset(id, artifact, version, name);
    }

    /** A complete bundle for rendering and export. Callers must check conversation access first. */
    async artifactBundle(id: ConversationId, artifact: string, version?: number) {
        return this.#artifacts.artifactBundle(id, artifact, version);
    }

    /** The folder a conversation works in. */
    cwdOf(id: ConversationId): string {
        return this.#state.agentOf(id)?.cwd ?? this.#state.meta(id)?.cwd ?? this.defaultCwd;
    }

    /** HADAL's skills for a session working in `cwd`, from the places HADAL looks (`skills.ts`). */
    skills(cwd: string): Skill[] {
        return this.#skills.skills(cwd);
    }

    /**
     * Whether HADAL trusts the project a conversation works in, and the project skills that wait for it. The owner's: the
     * skills may be in folders above the session's, which someone invited to it cannot see.
     */
    projectTrust(id: ConversationId, user: User): ProjectTrust {
        return this.#skills.projectTrust(id, user);
    }

    /** The owner's answer to "trust this project?", saved where Pi's CLI keeps its own, as its `/trust` does. */
    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): ProjectTrust {
        return this.#skills.setProjectTrust(id, user, choice);
    }

    /** HADAL's skills in a conversation's folder, to run as `/skill:name`. */
    skillCommands(id: ConversationId): SkillCommand[] {
        return this.#skills.skillCommands(id);
    }

    /** HADAL's prompt templates, as a conversation in its folder offers them. */
    promptTemplates(id: ConversationId): PromptTemplate[] {
        return this.#skills.promptTemplates(id);
    }

    // ─── Extensions ─────────────────────────────────────────────────────────

    /** Whether Lancet Guard's module is on here; HADAL's own setting may still turn the guard off. */
    guardOn(): boolean {
        return this.loader.enabled(GUARD_FILE);
    }

    /** Lancet Guard as it applies here: HADAL's own setting, unless the guard extension is off in HADAL. */
    async guardStatus(): Promise<GuardStatus> {
        const status = await this.guard.status();

        if (this.guardOn()) {
            return status;
        }

        return {
            available: status.available,
            enabled: false,
            detail: "Lancet Guard is off in HADAL: bash, background, write, and edit calls run unchecked here.",
        };
    }

    /** The extension modules, as this person may see them: where the server keeps files is for the owner only. */
    async extensions(
        user: User,
    ): Promise<{ modules: ExtensionInfo[]; guard: GuardStatus; dropIns?: string }> {
        const owner = user.role === "owner";
        // A load error can name the server's folders too.
        // Modules' routes are the owner's to know: others see only whose tabs load a browser module.
        const modules = this.loader.list().map(({ path, error, web, ...module }) =>
            owner
                ? {
                      ...module,
                      ...(path === undefined ? {} : { path }),
                      ...(web === undefined ? {} : { web }),
                      ...(error === undefined ? {} : { error }),
                  }
                : {
                      ...module,
                      ...(web?.client === undefined || !mayUse(user, web.client)
                          ? {}
                          : { web: { routes: [], client: web.client } }),
                      ...(error === undefined ? {} : { error: "It failed to load." }),
                  },
        );

        // The guard row shows HADAL's own setting, so the owner can tell "off here" from "off everywhere".
        return {
            modules,
            guard: await this.guard.status(),
            ...(owner ? { dropIns: join(this.dataDir, "extensions") } : {}),
        };
    }

    /** Turn an extension module on or off for every session, now and after restarts. */
    async setExtensionEnabled(user: User, file: string, enabled: boolean): Promise<void> {
        const module = this.loader.list().find((each) => each.file === file);

        if (module === undefined) {
            throw new HttpError(404, `There is no extension module ${file}`);
        }

        if (module.required && !enabled) {
            throw new HttpError(400, `${module.title} is required and cannot be turned off`);
        }

        if (module.enabled === enabled) {
            return;
        }

        this.config.setExtensionEnabled(file, enabled);

        try {
            await this.loader.apply(file);
        } catch (error) {
            throw new HttpError(
                500,
                `${module.title} is on but failed to load: ${describe(error)}`,
            );
        } finally {
            await this.#clients.refresh();
        }

        if (file === GUARD_FILE && enabled) {
            void this.guard.warm().catch(() => {});
        }

        if (file === BROWSER_FILE && !enabled) {
            await this.browsers.closeAll();
        }

        if (file === PIP_FILE && !enabled) {
            await this.pip.stopAll();
        }

        this.notice(
            enabled ? "info" : "warning",
            `${user.name} turned ${module.title} ${enabled ? "on" : "off"}.`,
        );
    }

    async reloadExtension(file: string): Promise<void> {
        const module = this.loader.list().find((each) => each.file === file);

        if (module === undefined) {
            throw new HttpError(404, `There is no extension module ${file}`);
        }

        if (!module.enabled) {
            throw new HttpError(409, `${module.title} is off`);
        }

        try {
            await this.loader.reload(file);
        } catch (error) {
            throw new HttpError(500, `${module.title} failed to load: ${describe(error)}`);
        } finally {
            await this.#clients.refresh();
        }
    }

    /**
     * The owner starts the LANCET model download. It runs on in the background; every tab hears each step in the guard's
     * status, and everyone in the app is told how it ended.
     */
    async setupGuardModel(user: User): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (this.guard.directory === undefined) {
            throw new HttpError(400, "specpi-lancet-guard is not installed in Pi");
        }

        if ((await this.guard.model())?.state === "ready") {
            return;
        }

        const refresh = () => void this.#clients.refresh().catch(() => {});
        const run = this.guard.setupModel(refresh);

        this.notice("info", `${user.name} started the LANCET model download.`);
        refresh();
        run.then(
            () => {
                this.notice("info", "The LANCET model is installed.");

                if (this.guardOn()) {
                    void this.guard.warm().catch(() => {});
                }
            },
            (error: unknown) =>
                this.notice("warning", `The LANCET model download failed: ${describe(error)}`),
        ).finally(refresh);
    }

    /** The owner changes who may allow risky calls. */
    /** The owner's SSH hosts, all of them at once: what the Hosts sheet saves. Returns them as kept. */
    async setHosts(user: User, value: unknown): Promise<readonly HostEntry[]> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const chosen = checkHosts(value);

        if (JSON.stringify(chosen) !== JSON.stringify(this.config.hosts)) {
            this.config.hosts = chosen;

            // The tools take `host` only while some host is usable: rebuilt now, for the next request of every session.
            if (this.loader.enabled(HOSTS_FILE)) {
                try {
                    await this.loader.reload(HOSTS_FILE);
                } catch (error) {
                    this.notice("error", `SSH hosts failed to reload: ${describe(error)}`);
                }
            }

            await this.#clients.refresh((each) => each.role === "owner");
        }

        return this.config.hosts;
    }

    /** Connect to one of the owner's hosts and run a no-op there: the Hosts sheet's Test button. */
    async testHost(user: User, name: unknown): Promise<HostTest> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof name !== "string") {
            throw new HttpError(400, "Name the host to test.");
        }

        return this.hosts.test(name);
    }

    async setApprovalRule(user: User, rule: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (rule !== "anyone" && rule !== "others") {
            throw new HttpError(400, "approvalRule must be anyone or others");
        }

        if (rule === this.config.approvalRule) {
            return;
        }

        this.config.approvalRule = rule;
        await this.#clients.refresh();
        this.notice(
            "info",
            rule === "others"
                ? `${user.name} made approvals need someone other than who asked.`
                : `${user.name} let anyone who can steer allow risky calls.`,
        );
    }

    /**
     * The owner chooses how many hours a run waits for a provider's limit to clear, at most; 0 turns waiting off, and
     * runs that wait now go on at once.
     */
    async setLimitWaitHours(user: User, hours: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof hours !== "number" || !LIMIT_WAIT_CHOICES.includes(hours)) {
            throw new HttpError(
                400,
                `limitWaitHours must be one of ${LIMIT_WAIT_CHOICES.join(", ")}`,
            );
        }

        if (hours === this.config.limitWaitHours) {
            return;
        }

        this.config.limitWaitHours = hours;

        // Off: the runs that wait go on at once. Another time: each wait is cut to the new longest.
        if (hours === 0) {
            this.limits.releaseAll();
        } else {
            this.limits.reconsider();
        }

        await this.#clients.refresh();
    }

    /**
     * A module's settings as `user` may see them: the owner, and whoever its browser module is for. A secret's value
     * never leaves the server: only whether it is set. 404 for anyone else, and for a module that is off or has none.
     */
    extensionSettings(user: User, module: string) {
        const fields = this.webs.settingsOf(module);
        const access = this.webs.clientAccess(module);

        if (
            fields === undefined ||
            (user.role !== "owner" && (access === undefined || !mayUse(user, access)))
        ) {
            throw new HttpError(404, "That module has no settings here.");
        }

        return shownSettings(fields, this.config.extensionSettings(module), false);
    }

    /** The owner changes a module's settings; the module hears it (`web.onSettings`). */
    setExtensionSettings(user: User, module: string, change: unknown) {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const fields = this.webs.settingsOf(module);

        if (fields === undefined) {
            throw new HttpError(404, "That module has no settings here.");
        }

        let next: Record<string, string | number | boolean>;

        try {
            next = changeSettings(fields, this.config.extensionSettings(module), change);
        } catch (error) {
            throw new HttpError(400, describe(error));
        }

        this.config.setExtensionSettings(module, next);
        this.webs.settingsChanged(module);

        return shownSettings(fields, next, false);
    }

    /** The owner chooses when Lantern compacts itself: above so many tokens of context once idle, or (0) as sessions do. */
    async setPipCompactAt(user: User, tokens: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof tokens !== "number" || !PIP_COMPACT_CHOICES.includes(tokens)) {
            throw new HttpError(
                400,
                `pipCompactAt must be one of ${PIP_COMPACT_CHOICES.join(", ")}`,
            );
        }

        if (tokens === this.pipCompaction.compactAt) {
            return;
        }

        this.config.pipCompactAt = tokens;
        await this.#clients.refresh();
    }

    /**
     * The theme and colors browsers start with until their person chooses (`config.themeDefault`): the owner's to set,
     * or `null` for the app's own. Everyone's tabs hear it in `hello`.
     */
    async setThemeDefault(user: User, choice: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner sets the default theme");
        }

        if (choice === null) {
            this.config.themeDefault = undefined;
        } else {
            const { look, colors } = (choice ?? {}) as { look?: unknown; colors?: unknown };

            if (
                typeof look !== "string" ||
                typeof colors !== "string" ||
                !THEME_ID.test(look) ||
                !THEME_ID.test(colors.replace(/@(dark|light)$/, ""))
            ) {
                throw new HttpError(
                    400,
                    "The default is { look, colors }: a theme's id and colors' id, or null",
                );
            }

            if (!this.themes.list().some((each) => each.id === look && each.usable)) {
                throw new HttpError(404, "No such theme");
            }

            // Colors that are not here (the desktop's, on a machine without Omarchy) would leave new browsers on none.
            if (!(await this.themes.hasColors(colors))) {
                throw new HttpError(404, "No such colors here");
            }

            this.config.themeDefault = { look, colors };
        }

        await this.#clients.refresh();
    }

    /**
     * The owner's default after a theme went (removed in Appearance or the gallery, or its folder deleted): a theme that
     * is gone gives way to Pocket, and colors that went with it (its own) to the desktop's; with both gone, no default.
     * Everyone's tabs hear it.
     */
    async #themeDefaultStillHere(): Promise<void> {
        const before = this.config.themeDefault;

        // When the owner's themes could not be read at the start, they are not gone: keep the default for the next start.
        if (before === undefined || this.themes.failure !== undefined) {
            return;
        }

        try {
            const lookGone =
                before.look !== BASE_THEME &&
                !this.themes.list().some((each) => each.id === before.look);
            // The desktop's colors are the app's own default: they never go.
            const colorsGone =
                before.colors !== "desktop" && !(await this.themes.hasColors(before.colors));

            if (!lookGone && !colorsGone) {
                return;
            }

            const look = lookGone ? BASE_THEME : before.look;
            const colors = colorsGone ? "desktop" : before.colors;

            this.config.themeDefault =
                look === BASE_THEME && colors === "desktop" ? undefined : { look, colors };
            await this.#clients.refresh();
        } catch (error) {
            this.#log(`The default theme could not be checked: ${describe(error)}`);
        }
    }

    /**
     * The owner picks the model and thinking level new sessions start with: a signed-in model, its level kept to one it
     * has. Null leaves it to the last model picked, as before there was a choice.
     */
    async setDefaultModel(user: User, choice: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (choice === null) {
            if (this.config.defaultModel !== undefined) {
                this.config.defaultModel = undefined;
                await this.#clients.refresh();
            }

            return;
        }

        const asked = (typeof choice === "object" ? choice : {}) as {
            provider?: unknown;
            modelId?: unknown;
            thinkingLevel?: unknown;
        };

        if (
            typeof asked.provider !== "string" ||
            typeof asked.modelId !== "string" ||
            (asked.thinkingLevel !== undefined && !isThinkingLevel(asked.thinkingLevel))
        ) {
            throw new HttpError(
                400,
                `defaultModel must be null, or { provider, modelId, thinkingLevel? } with thinkingLevel one of ${THINKING_LEVELS.join(", ")}`,
            );
        }

        const model = this.models
            .getAvailableSnapshot()
            .find((each) => each.provider === asked.provider && each.id === asked.modelId);

        if (model === undefined) {
            throw new HttpError(
                400,
                `Model ${asked.provider}/${asked.modelId} is not available: sign in to its provider first.`,
            );
        }

        const thinkingLevel = clampThinkingLevel(
            model,
            (asked.thinkingLevel ?? "off") as ModelThinkingLevel,
        );
        const before = this.config.defaultModel;

        if (
            before?.provider === model.provider &&
            before.modelId === model.id &&
            before.thinkingLevel === thinkingLevel
        ) {
            return;
        }

        this.config.defaultModel = { provider: model.provider, modelId: model.id, thinkingLevel };
        await this.#clients.refresh();
    }

    /**
     * Whether a provider's sign-in expired and needs a person to sign in again: the model menu and a session's model chip
     * mark its models, and subagents on another model are refused them (`resolveModel`). A session's own run still tries.
     */
    readonly signInNeeded = (provider: string): boolean =>
        this.providers.needsSignIn(provider) !== undefined;

    /** Routers, read again at most every few seconds: rooms and prompts ask for them often. */
    #routers: { at: number; list: RouterConfig[] } | undefined;

    /** Every router (`routers.ts`): detected on this machine, and saved from the router editor. */
    routers(fresh = false): RouterConfig[] {
        const now = Date.now();

        if (fresh || this.#routers === undefined || now - this.#routers.at > 3000) {
            this.#routers = {
                at: now,
                list: allRouters(
                    this.dataDir,
                    (id) => {
                        const model = findModel(this.models, id);

                        return model === undefined
                            ? undefined
                            : { provider: model.provider, modelId: model.id };
                    },
                    this.#home,
                ),
            };
        }

        return this.#routers.list;
    }

    /** The router a conversation runs as; a subagent's is its session's, as its stages work for that router. */
    async routerFor(id: ConversationId): Promise<RouterConfig | undefined> {
        const chosen = (await this.harness.snapshot(RouterDoc, id, context))?.router;

        return chosen === undefined
            ? undefined
            : this.routers().find((router) => router.id === chosen);
    }

    /** Save a router from the editor (the owner): a new one, or one that takes a detected one's place. */
    saveRouter(user: User, input: unknown): RouterConfig {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        let router: RouterConfig;

        try {
            router = checkRouter(
                input,
                (spec) => this.resolveModelSpec(spec),
                THINKING_LEVELS,
                listAgents(this.dataDir).map((agent) => agent.name),
                this.skills(this.defaultCwd).map((skill) => skill.name),
            );
        } catch (error) {
            throw new HttpError(400, describe(error));
        }

        saveRouter(this.dataDir, router);

        return this.routers(true).find((each) => each.id === router.id)!;
    }

    /** Delete a saved router (the owner); a detected one with its id shows again. */
    deleteRouter(user: User, id: unknown): void {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof id !== "string" || !deleteRouter(this.dataDir, id)) {
            throw new HttpError(404, "No saved router by that id");
        }

        this.routers(true);
    }

    /** What the router editor shows: the routers, each with its prompt as it is now, and the roles there are. */
    routerEditorState() {
        return {
            routers: this.routers(true).map((router) => ({
                ...router,
                promptText: promptOf(router) ?? "",
            })),
            thinkingLevels: THINKING_LEVELS,
            // What a stage can start from, and the skills installed here that a stage can read first.
            templates: TEMPLATE_INFO,
            skills: this.skills(this.defaultCwd).map((skill) => ({
                name: skill.name,
                description: skill.description,
            })),
            roles: listAgents(this.dataDir).map((agent) => ({
                name: agent.name,
                ...(agent.model === undefined ? {} : { model: agent.model }),
                ...(agent.description === undefined ? {} : { description: agent.description }),
            })),
        };
    }

    /** `provider/modelId` (or a bare model id) to a model HADAL may use now, or an error that says why not. */
    resolveModelSpec(spec: string): ModelRef {
        return resolveModel(this.models, spec, this.signInNeeded);
    }

    /** Agent definitions, read again at most every few seconds: a room asks for them each time it sends its state. */
    #definitions: { at: number; list: AgentDefinition[] } | undefined;

    /**
     * What a session's subagents may run on, for its people: its choice (`SubagentPolicyDoc`), that choice in a word for
     * the message box's chip, and the models it allows besides the session's own and the owner's.
     */
    subagentsView(
        policy: SubagentPolicy | undefined,
        own: ModelRef | undefined,
    ): { mode: SubagentMode; label: string; models: string[]; allowed: string[] } {
        const now = Date.now();

        if (this.#definitions === undefined || now - this.#definitions.at > 5000) {
            this.#definitions = { at: now, list: listAgents(this.dataDir) };
        }

        const mode = policy?.mode ?? "auto";
        const allowed = policyModels(policy, own, this.#definitions.list, (spec) =>
            this.resolveModelSpec(spec),
        ).filter((spec) => own === undefined || spec !== `${own.provider}/${own.modelId}`);

        return { mode, label: policyLabel(mode, allowed), models: policy?.models ?? [], allowed };
    }

    /**
     * The owner picks the models HADAL may start subagents on (`provider/modelId`, models HADAL
     * knows). Empty, the default: none, and the subagent tool offers HADAL no choice of model at all. The tool is rebuilt
     * to match, so its description and parameters say what HADAL may do. This replaces the whole list; the Providers sheet
     * changes one model at a time (`allowSubagentModel`).
     */
    async setSubagentModels(user: User, models: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (
            !Array.isArray(models) ||
            models.length > MAX_SUBAGENT_MODELS ||
            models.some((each) => typeof each !== "string")
        ) {
            throw new HttpError(
                400,
                `subagentModels must be a list of at most ${String(MAX_SUBAGENT_MODELS)} models, each provider/modelId`,
            );
        }

        const chosen: string[] = [];

        for (const spec of models as string[]) {
            const slash = spec.indexOf("/");
            const model =
                slash > 0
                    ? this.models.getModel(spec.slice(0, slash), spec.slice(slash + 1))
                    : undefined;

            if (model === undefined) {
                throw new HttpError(400, `${spec} is not a model HADAL knows (provider/modelId).`);
            }

            const key = `${model.provider}/${model.id}`;

            if (!chosen.includes(key)) {
                chosen.push(key);
            }
        }

        await this.#saveSubagentModels(chosen);
    }

    /**
     * The owner allows one model for subagents, or stops allowing it, and keeps the rest as they are now: what the
     * Providers sheet sends, so two quick taps, or two tabs, never undo each other. The list is read and written with no
     * wait between, so changes that come together all count. A model stopped need not be one HADAL still knows. Returns the
     * list as it is then.
     */
    async allowSubagentModel(
        user: User,
        model: unknown,
        allowed: unknown,
    ): Promise<readonly string[]> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof model !== "string" || typeof allowed !== "boolean") {
            throw new HttpError(400, "Send model (provider/modelId) and allowed (true or false).");
        }

        const current = this.config.subagentModels;
        let chosen = current.filter((each) => each !== model);

        if (allowed) {
            const slash = model.indexOf("/");
            const found =
                slash > 0
                    ? this.models.getModel(model.slice(0, slash), model.slice(slash + 1))
                    : undefined;

            if (found === undefined) {
                throw new HttpError(400, `${model} is not a model HADAL knows (provider/modelId).`);
            }

            const key = `${found.provider}/${found.id}`;

            chosen = current.includes(key) ? [...current] : [...current, key];

            if (chosen.length > MAX_SUBAGENT_MODELS) {
                throw new HttpError(
                    400,
                    `At most ${String(MAX_SUBAGENT_MODELS)} models can be allowed for subagents.`,
                );
            }
        }

        await this.#saveSubagentModels(chosen);

        return this.config.subagentModels;
    }

    /**
     * Keep the models for subagents, rebuild the subagent tool to match, and tell the owner's tabs, the only ones whose
     * hello carries the list.
     */
    async #saveSubagentModels(chosen: readonly string[]): Promise<void> {
        const before = this.config.subagentModels;

        if (JSON.stringify(before) === JSON.stringify(chosen)) {
            return;
        }

        this.config.subagentModels = chosen;

        // The tool offers a model only while some are allowed: rebuilt now, for the next request of every session.
        if (this.loader.enabled(SUBAGENTS_FILE)) {
            try {
                await this.loader.reload(SUBAGENTS_FILE);
            } catch (error) {
                // A module's error can name the server's folders: the owner's to read.
                this.ownerNotice("error", `Subagents failed to reload: ${describe(error)}`);
            }
        }

        await this.#clients.refresh((user) => user.role === "owner");
        // What changed: the checklist shows the rest.
        const added = chosen.filter((each) => !before.includes(each));
        const removed = before.filter((each) => !chosen.includes(each));
        const said = [
            ...(added.length === 0 ? [] : [`${added.join(", ")} allowed for subagents`]),
            ...(removed.length === 0
                ? []
                : [`${removed.join(", ")} no longer allowed for subagents`]),
        ];

        if (said.length > 0) {
            this.ownerNotice("info", `${said.join("; ")}.`);
        }
    }

    // ─── Browser ────────────────────────────────────────────────────────────

    /** The browser is on while its extension module is: the owner turns both off together in Extensions. */
    browserOn(): boolean {
        return this.loader.extensionNames().includes(BROWSER_EXTENSION);
    }

    // ─── Shutdown ───────────────────────────────────────────────────────────

    close(): Promise<void> {
        this.#closing ??= (async () => {
            this.#clients.beginClose();
            this.alerts.close();
            this.themes.close();
            await this.cacheKeeper.close();
            this.spend.close();
            this.limits.close();
            this.background.close();
            this.#unsubscribeCommits?.();
            this.#unsubscribeRunEnds?.();
            this.#unsubscribeApprovals?.();
            this.#unsubscribeApprovalAsked?.();
            this.#unsubscribeBrowsers?.();
            this.guard.close();

            // Modules' cleanups may wait (closing a connection), but not for long: the rest must close too.
            const cleaned = this.loader?.close();

            // After the loader: its last changes could set it again.
            this.#clients.afterLoaderClose();
            this.#clients.sendClosing();
            this.#rooms.each((room) => room.close());

            this.providers.close();
            this.endpoints.close();

            // A timer that holds the process: with nothing else to do, Node would end it here, before the rest closed.
            let limit: NodeJS.Timeout | undefined;

            await Promise.race([
                cleaned,
                new Promise<void>((resolve) => {
                    limit = setTimeout(resolve, CLEANUP_LIMIT_MS);
                }),
            ]);
            clearTimeout(limit);

            await this.ledger.close();

            let storageClosed = false;

            try {
                // Close writes no outcome: running work resumes when the next process opens the storage.
                if (this.harness !== undefined) {
                    await this.harness.close(context);
                } else {
                    await this.#openingStorage?.close(context);
                }

                storageClosed = true;

                await this.#policy.cleanupEnvs();

                await this.hosts.close().catch(() => {});
            } finally {
                // After the harness: a browser call cut off by the stop resumes as interrupted, not as failed.
                await this.browsers.closeAll({ final: true }).catch(() => {});
                this.sandbox.close();

                if (storageClosed) {
                    this.#releaseLock?.();
                }
            }
        })();

        return this.#closing;
    }
}

/**
 * Continue on the runtime's calls: after HADAL and the caller shaped a request, each shaper may replace the payload, the
 * last one closest to the wire. With no shaper, the call goes on untouched. A shaper may answer with a promise. One
 * that throws is logged and skipped: a faulty module must not fail the model call. A shaped call sends its whole
 * request: an Anthropic thread continuation would leave out the system blocks and tools a shaper may have changed.
 */
/**
 * Requests to a llama-swap take their turn on its card (`Gpu.acquire`): the turn starts once the request is built, as
 * it is about to go, and ends when its answer does. The first event of the answer says the model is on the card.
 */
export function installGpuLane(
    models: { streamSimple: ModelRuntime["streamSimple"] },
    gpu: Gpu,
): void {
    const stream = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) => {
        if (!Gpu.may(model)) {
            return stream(model, context, options);
        }

        let held: ReturnType<Gpu["acquire"]> | undefined;
        const answer = stream(model, context, {
            ...options,
            onPayload: async (payload, payloadModel) => {
                const asked = await options?.onPayload?.(payload, payloadModel);

                held ??= gpu.acquire(model, options?.signal);
                await held;

                return asked;
            },
        });
        const push = answer.push.bind(answer);
        let first = true;

        answer.push = (event) => {
            if (first && held !== undefined) {
                first = false;
                void held.then((turn) => turn.started());
            }

            push(event);
        };

        // An answer that called tools means the run goes on: its model keeps the card for the next turn.
        answer.result().then(
            (message) => void held?.then((turn) => turn.release(message.stopReason === "toolUse")),
            () => void held?.then((turn) => turn.release()),
        );

        return answer;
    };
}

export function installRequestShaping(
    models: { streamSimple: ModelRuntime["streamSimple"] },
    shapers: readonly ModelRequestShaper[],
    log: (line: string) => void,
): void {
    const stream = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) => {
        if (shapers.length === 0) {
            return stream(model, context, options);
        }

        return stream(model, context, {
            ...options,
            disableContinuation: true,
            onPayload: async (payload, payloadModel) => {
                const asked = await options?.onPayload?.(payload, payloadModel);
                let next = asked ?? payload;
                let shaped = asked;

                for (const shape of [...shapers]) {
                    try {
                        const replaced = await shape(next, model);

                        if (replaced !== undefined) {
                            next = replaced;
                            shaped = replaced;
                        }
                    } catch (error) {
                        log(`A model request shaper failed and was skipped: ${describe(error)}`);
                    }
                }

                return shaped;
            },
        });
    };
}

/** @deprecated Use `HadalApp`. This alias stays for code written before the rename. */
export { HadalApp as PocketApp };
