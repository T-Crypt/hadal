/**
 * Connected browser tabs, the people behind them, and what goes to them: hello and session lists, rooms and peek
 * tiles, Lantern's panel, the subagents board, presence, notifications, and access changes that evict a tab. A tab
 * hears only committed state; what lives here is who is connected, what each tab was last sent, and when to send it.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import { removeAvatar, saveAvatar } from "../avatars.ts";
import type { ConfigStore, User } from "../config.ts";
import { mayUse } from "../extension-web.ts";
import type { WebAccess } from "../host.ts";
import type { BrowserState } from "../browser/page.ts";
import type { Browsers } from "../browser.ts";
import { describe, HttpError } from "../errors.ts";
import type { EmbedderMessage, PushStore } from "../push.ts";
import { type Client, type Room } from "../room.ts";
import type { Gpu } from "../gpu.ts";
import type { Pip } from "../pip.ts";
import type { Themes } from "../themes.ts";
import type { SessionListProjection, SubagentEntry } from "./session-list.ts";
import type { ConversationState } from "./state.ts";
import type { Rooms } from "./rooms.ts";

/**
 * The most conversations a tab gets live peeks for at once: the sessions on its screen, and the subagents working
 * there, each row asking for its own as the tiles do.
 */
export const MAX_PEEKS = 20;

type Hello = Awaited<ReturnType<import("../app.ts").PocketApp["hello"]>>;

/** What a tab's event handlers watch and the app services they ask. */
export interface ClientsContext {
    state: ConversationState;
    rooms: Rooms;
    openRoom(id: ConversationId): Promise<Room>;
    releaseRoom(room: Room): void;
    config: ConfigStore;
    dataDir: string;
    hello(user: User): Promise<Hello>;
    sessionList(user?: User): SessionListProjection;
    subagents(user?: User): SubagentEntry[];
    canSee(user: User, id: ConversationId): boolean;
    rootOf(id: ConversationId): ConversationId;
    themes(): Themes;
    browsers(): Browsers;
    pip(): Pip;
    gpu(): Gpu;
    pushStore(): PushStore | undefined;
    isClosing(): boolean;
    log(line: string): void;
}

function browserEvent(conversationId: ConversationId, state: BrowserState) {
    return { conversationId: Number(conversationId), ...state };
}

export class Clients {
    readonly #ctx: ClientsContext;
    readonly #clients = new Set<Client>();
    #websTimer: NodeJS.Timeout | undefined;
    /** Whose tabs the next `hello` for browser modules goes to: those who may use any of these. */
    readonly #websFor = new Set<WebAccess>();
    /** Whether everyone's tabs must hear `hello` again, for a change to the modules' commands. */
    #websAll = false;
    #sessionsTimer: NodeJS.Timeout | undefined;
    #gpuSent: NodeJS.Timeout | undefined;
    #gpuAgain = false;
    #gpuLoading = "";

    constructor(ctx: ClientsContext) {
        this.#ctx = ctx;
    }

    /** Every connected tab. */
    get clients(): ReadonlySet<Client> {
        return this.#clients;
    }

    /**
     * Browser modules came, went, or changed: the tabs of the people they are for hear which to load, once for changes
     * that come together.
     */
    websChanged(access: readonly WebAccess[] | "all"): void {
        if (this.#ctx.isClosing()) {
            return;
        }

        if (access === "all") {
            this.#websAll = true;
        } else {
            for (const each of access) {
                this.#websFor.add(each);
            }
        }

        if (this.#websTimer !== undefined) {
            return;
        }

        this.#websTimer = setTimeout(() => {
            const changed = [...this.#websFor];
            const all = this.#websAll;

            this.#websTimer = undefined;
            this.#websFor.clear();
            this.#websAll = false;
            void this.#refreshClients((user) => all || changed.some((each) => mayUse(user, each)));
        }, 50);
    }

    /** Tell every browser to reload, after a web file changed. */
    reloadClients(file: string): void {
        for (const client of this.#clients) {
            client.send("reload", { file });
        }
    }

    /**
     * Start sending a tab its events. The tab may close during the waits here (opening a room, or the guard's status
     * right after a restart, when every browser reconnects at once): `detach` has then run, and the tab must not be added.
     */
    async attach(client: Client): Promise<void> {
        const arriving = !this.#online(client.user.id);

        this.#clients.add(client);
        const hello = await this.#ctx.hello(client.user);

        if (!this.#clients.has(client)) {
            return;
        }

        const list = this.#ctx.sessionList(client.user);

        client.send("hello", this.#helloFor(client, hello, list));
        this.#sendSessions(client, list);
        this.#sendPip(client);

        if (client.user.role === "owner" && this.#ctx.themes().failure !== undefined) {
            client.send("notice", {
                level: "warning",
                message: this.#ctx.themes().failure,
            });
        }

        if (arriving) {
            this.#peopleChanged(client.user.id);
        }

        await this.#enter(client);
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
        let found = false;

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            found = true;

            if (seq <= (client.switchSeq ?? -Infinity)) {
                continue;
            }

            client.switchSeq = seq;
            const previous = client.conversationId;

            if (previous !== undefined) {
                this.#leaveRoom(client, previous);
            }

            client.conversationId = id;

            if (have === undefined) {
                delete client.have;
            } else {
                client.have = have;
            }

            client.send("switched", { seq, conversationId: id ?? null });
            void this.#enter(client);
            this.#sendSessions(client, this.#ctx.sessionList(client.user));

            if (id === undefined) {
                this.#scheduleSessions();
            }
        }

        return found;
    }

    /**
     * Put a tab in the room of the session it shows (`client.conversationId`), and send it what that session has: its
     * view, chat, notes, and browser. A later switch while the room opens wins: this one then leaves nothing behind.
     */
    async #enter(client: Client): Promise<void> {
        const visit = (client.visit = (client.visit ?? 0) + 1);
        const id = client.conversationId;

        if (id === undefined) {
            return;
        }

        if (!this.#ctx.canSee(client.user, id)) {
            client.send("missing", {
                conversationId: id,
                message: "This session is not shared with you.",
            });
            // Keep the tab for app-wide events only: nothing about that conversation reaches it, and it is not "there".
            client.conversationId = undefined;

            return;
        }

        try {
            const room = await this.#ctx.openRoom(id);

            if (!this.#clients.has(client) || client.visit !== visit) {
                this.#ctx.releaseRoom(room);

                return;
            }

            // The person's access can change while the room opens (`setAccess` evicts only tabs already there): asked
            // again now, as nothing of the session has gone yet.
            if (!this.#ctx.canSee(client.user, id)) {
                this.#ctx.releaseRoom(room);
                client.conversationId = undefined;
                client.send("missing", {
                    conversationId: id,
                    message: "This session is no longer shared with you.",
                });

                return;
            }

            room.keepOpen();
            room.clients.add(client);
            room.push(client, true);
            client.send("chat", { conversationId: room.id, full: true, messages: room.chat });
            client.send("notes", { conversationId: room.id, ...room.notes });
            // Also while the browser is off: turned on later, the panel has its state at once.
            client.send(
                "browser",
                browserEvent(room.id, this.#ctx.browsers().state(Number(room.id))),
            );

            for (const other of room.clients) {
                if (other !== client) {
                    room.push(other, false);
                }
            }

            room.pushPresence();
            this.#scheduleSessions();
        } catch (error) {
            if (client.visit === visit) {
                client.send("missing", { conversationId: id, message: describe(error) });
            }
        }
    }

    detach(client: Client): void {
        if (!this.#clients.delete(client)) {
            return;
        }

        for (const id of client.peeks ?? []) {
            this.#unpeek(client, id);
        }

        client.peeks = undefined;
        this.#closePip(client);

        if (!this.#online(client.user.id)) {
            this.#peopleChanged(client.user.id);
        }

        if (client.conversationId === undefined) {
            return;
        }

        this.#leaveRoom(client, client.conversationId);
    }

    /** Take a tab out of a conversation's room: the others see it go, and the room closes once no tab is left. */
    #leaveRoom(client: Client, id: ConversationId): void {
        this.#ctx.rooms.with(id, (room) => {
            if (!room.clients.delete(client)) {
                return;
            }

            if (!room.has(client.user.id)) {
                room.setTyping(client.user.id, null);
            }

            room.pushPresence();
            room.schedule();
            this.#scheduleSessions();
            this.#ctx.rooms.release(room);
        });
    }

    /**
     * The sessions a connection shows as peek tiles on its screen now, and the subagents its subagents bar shows. Each
     * gets short `peek` updates while it stays there; the rest stop, and their views close as they do when the last tab
     * leaves. Conversations this person may not see are left out. `connection` is the id its `hello` carried. A list
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setPeeks(user: User, connection: string, ids: readonly ConversationId[], seq?: number): void {
        // Sessions, and the subagents of sessions: the subagents bar shows what each does now.
        const wanted = new Set(
            ids
                .filter(
                    (id) =>
                        this.#ctx.state.hasSession(this.#ctx.rootOf(id)) &&
                        this.#ctx.canSee(user, id),
                )
                .slice(0, MAX_PEEKS),
        );

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.peekSeq ?? -Infinity)) {
                    continue;
                }

                client.peekSeq = seq;
            }

            const had = client.peeks ?? new Set<ConversationId>();

            client.peeks = new Set(wanted);

            for (const id of had) {
                if (!wanted.has(id)) {
                    this.#unpeek(client, id);
                }
            }

            for (const id of wanted) {
                if (!had.has(id)) {
                    void this.#peek(client, id);
                }
            }
        }
    }

    async #peek(client: Client, id: ConversationId): Promise<void> {
        let room: Room;

        try {
            room = await this.#ctx.openRoom(id);
        } catch {
            // A session that is gone has no tile to show.
            return;
        }

        // The tab left, or scrolled the tile away, while the view opened.
        if (!this.#clients.has(client) || client.peeks?.has(id) !== true) {
            this.#ctx.releaseRoom(room);

            return;
        }

        // Scrolled away and back while the view opened: the first of the two calls added it already.
        if (room.peekers.has(client)) {
            return;
        }

        room.keepOpen();
        room.peekers.add(client);
        room.pushPeek(client);
    }

    #unpeek(client: Client, id: ConversationId): void {
        this.#ctx.rooms.with(id, (room) => {
            if (room.peekers.delete(client)) {
                this.#ctx.rooms.release(room);
            }
        });
    }

    /**
     * A tab opened or closed its Lantern panel. While it is open, the tab gets Lantern's conversation as `pipview` events, from a
     * view of its own beside the one the tab shows, and counts as looking at Lantern, so its answers push nothing. Opening
     * makes this person's Lantern the first time. A request numbered `seq` below one already taken arrived late, and is
     * dropped.
     */
    async setPip(user: User, connection: string, on: boolean, seq?: number): Promise<void> {
        const id = on ? await this.#ctx.pip().ensure(user) : undefined;

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.pipSeq ?? -Infinity)) {
                    continue;
                }

                client.pipSeq = seq;
            }

            if (client.pip !== undefined && client.pip.conversationId !== id) {
                this.#closePip(client);
            }

            if (id !== undefined && client.pip === undefined) {
                void this.#openPip(client, id);
            }
        }

        // Made just now: the tab learns its id from the Lantern state.
        this.#scheduleSessions();
    }

    async #openPip(tab: Client, id: ConversationId): Promise<void> {
        const panel: Client = {
            id: tab.id,
            user: tab.user,
            connection: tab.connection,
            conversationId: id,
            get visible() {
                return tab.visible;
            },
            // The same code shows it: what the tab understands, the panel does.
            ...(tab.protocol === undefined ? {} : { protocol: tab.protocol }),
            sentEntries: new Set<number>(),
            orderKey: "",
            // Only the view: the panel has no chat, notes, or browser of its own.
            send: (event, data) => {
                if (event === "view") {
                    tab.send("pipview", data);
                }
            },
        };

        tab.pip = panel;
        let room: Room;

        try {
            room = await this.#ctx.openRoom(id);
        } catch (error) {
            if (tab.pip === panel) {
                tab.pip = undefined;
            }

            this.#ctx.log(`Lantern's view did not open: ${describe(error)}`);

            return;
        }

        // The tab left, or closed the panel, while the view opened.
        if (!this.#clients.has(tab) || tab.pip !== panel) {
            this.#ctx.releaseRoom(room);

            return;
        }

        room.keepOpen();
        room.clients.add(panel);
        room.push(panel, true);
    }

    #closePip(tab: Client): void {
        const panel = tab.pip;

        tab.pip = undefined;

        if (panel?.conversationId !== undefined) {
            this.#leaveRoom(panel, panel.conversationId);
        }
    }

    /** Send a tab its person's Lantern state, unless it is what the tab last got. */
    #sendPip(client: Client): void {
        const json = JSON.stringify(this.#ctx.pip().state(client.user));

        if (json !== client.pipSent) {
            client.pipSent = json;
            client.send("pip", JSON.parse(json) as unknown);
        }
    }

    /** A tab was hidden or shown: hidden tabs show their person as away, and let push notifications through. */
    setVisible(user: User, tab: string, visible: boolean): void {
        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.id !== tab || client.visible === visible) {
                continue;
            }

            client.visible = visible;
            const id = client.conversationId;

            if (id !== undefined) {
                this.#ctx.rooms.with(id, (room) => room.pushPresence());
            }
        }
    }

    #online(userId: string): boolean {
        for (const client of this.#clients) {
            if (client.user.id === userId) {
                return true;
            }
        }

        return false;
    }

    /**
     * Send a notification to this person's embedders (apps that show HADAL and its notifications
     * themselves), over their live connections: Web Push cannot reach them. Each connected one gets
     * it; the embedder shows one per tag. Returns how many got it.
     */
    notifyEmbedders(userId: string, message: EmbedderMessage): number {
        // Web Push clips; an embedder takes the same, and the whole call for an approval.
        message = {
            ...message,
            title: message.title.slice(0, 200),
            body: message.body.slice(0, 1000),
        };
        let sent = 0;

        for (const client of this.#clients) {
            if (client.user.id === userId && client.embedder !== undefined) {
                client.send(client.embedder, message);
                sent += 1;
            }
        }

        return sent;
    }

    /** Whether any embedder that shows notifications is connected now. */
    hasEmbedders(): boolean {
        for (const client of this.#clients) {
            if (client.embedder !== undefined) {
                return true;
            }
        }

        return false;
    }

    /** Is this person looking at this conversation right now, in a visible tab? */
    watching(userId: string, id: ConversationId): boolean {
        for (const client of this.#clients) {
            if (
                client.user.id === userId &&
                (client.conversationId === id || client.pip?.conversationId === id) &&
                client.visible !== false
            ) {
                return true;
            }
        }

        return false;
    }

    /** Change someone's name: shown at once on their messages, in the people lists, and on their avatar. */
    rename(user: User, name: string): void {
        this.#ctx.config.updateUser(user.id, { name });
        this.#peopleChanged();

        this.#ctx.rooms.each((room) => room.has(user.id) && room.pushPresence());
    }

    /** Set (bytes) or clear (undefined) someone's picture; everyone's lists show it at once. */
    setAvatar(user: User, bytes: Buffer | undefined): void {
        if (bytes === undefined) {
            removeAvatar(this.#ctx.dataDir, user.id);
            this.#ctx.config.updateUser(user.id, { avatar: undefined });
        } else {
            saveAvatar(this.#ctx.dataDir, user.id, bytes);
            this.#ctx.config.updateUser(user.id, { avatar: Date.now() });
        }

        this.#peopleChanged();

        this.#ctx.rooms.each((room) => room.has(user.id) && room.pushPresence());
    }

    /** Someone came, went, or changed: remember when they were last here and tell everyone. */
    #peopleChanged(userId?: string): void {
        if (userId !== undefined && this.#ctx.config.userById(userId) !== undefined) {
            // Only a timestamp: a full disk must not stop the server on every connect and close.
            try {
                this.#ctx.config.updateUser(userId, { lastSeen: Date.now() });
            } catch (error) {
                this.#ctx.log(`last seen not saved: ${describe(error)}`);
            }
        }

        for (const client of this.#clients) {
            client.send("users", this.people(client.user));
        }
    }

    /**
     * The people with access to this server as `viewer` may see them: who is online now, and when the others were last
     * here. People invited to one session see only those who share it, and not which sessions others are limited to.
     */
    people(viewer: User) {
        const scope = viewer.sessions;

        return this.#ctx.config.users
            .filter(
                (each) =>
                    scope === undefined ||
                    each.sessions === undefined ||
                    each.sessions.some((id) => scope.includes(id)),
            )
            .map((each) => ({
                id: each.id,
                name: each.name,
                role: each.role,
                ...(each.avatar === undefined ? {} : { avatar: each.avatar }),
                online: this.#online(each.id),
                ...(each.lastSeen === undefined ? {} : { lastSeen: each.lastSeen }),
                ...(each.sessions === undefined || scope !== undefined
                    ? {}
                    : { sessions: each.sessions.map(Number) }),
            }));
    }

    /**
     * A tab opened or closed the subagents board: while open, it gets every subagent with each session list. A request
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setBoard(user: User, connection: string, on: boolean, seq?: number): void {
        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.boardSeq ?? -Infinity)) {
                    continue;
                }

                client.boardSeq = seq;
            }

            client.board = on;
            client.boardSent = undefined;

            if (on) {
                this.#sendBoard(client, this.#ctx.subagents(client.user));
            }
        }
    }

    /** Send a tab's board its subagents, unless they are what it last got. */
    #sendBoard(client: Client, entries: SubagentEntry[]): void {
        const json = JSON.stringify(entries);

        if (json !== client.boardSent) {
            client.boardSent = json;
            client.send("subagents", entries);
        }
    }

    /**
     * Every tab hears what the card is doing: at once, then at most every quarter second, the last word always sent; a
     * load starting or ending is never held back.
     */
    sendGpu(): void {
        const status = this.#ctx.gpu().status();
        // A model starting or ending its load goes out at once, whatever was sent just before.
        const loading = status.loading.join(",");

        if (this.#gpuSent !== undefined && loading === this.#gpuLoading) {
            this.#gpuAgain = true;

            return;
        }

        clearTimeout(this.#gpuSent);
        this.#gpuLoading = loading;

        for (const client of this.#clients) {
            client.send("gpu", status);
        }

        this.#gpuSent = setTimeout(() => {
            this.#gpuSent = undefined;

            if (this.#gpuAgain) {
                this.#gpuAgain = false;
                this.sendGpu();
            }
        }, 250);
    }

    /** Send a browser page's state to the tabs watching its conversation. */
    sendBrowser(conversationId: ConversationId, state: BrowserState): void {
        this.#ctx.rooms.with(conversationId, (room) => {
            for (const client of room.clients) {
                client.send("browser", browserEvent(conversationId, state));
            }
        });
    }

    /** Send every tab an event, such as the folder locks view. */
    sendAll(event: string, data: unknown): void {
        for (const client of this.#clients) {
            client.send(event, data);
        }
    }

    /**
     * Send the session list to every attached tab now, cancelling a debounce that waits behind it. Bulk archive calls
     * this once per batch so tabs update once per 50 archived sessions, not once per session.
     */
    flushSessionList(): void {
        if (this.#sessionsTimer !== undefined) {
            clearTimeout(this.#sessionsTimer);
            this.#sessionsTimer = undefined;
        }

        if (this.#clients.size > 0) {
            this.#sendSessionLists();
        }
    }

    /** Send a session's new effective activity time to the tabs whose person may see it. */
    sendSessionTouched(id: ConversationId, updatedAt: number): void {
        for (const client of this.#clients) {
            if (client.user.sessions === undefined || client.user.sessions.includes(String(id))) {
                client.send("session-touched", { id: Number(id), at: updatedAt });
            }
        }
    }

    /** Send clients a fresh hello, every one or those of the people `to` names: what it carries changed. */
    async refresh(to: (user: User) => boolean = () => true): Promise<void> {
        await this.#refreshClients(to);
    }

    /** The owner changes what someone may do: their role, or which session they may open. */
    setAccess(owner: User, userId: string, patch: { role?: unknown; sessions?: unknown }): void {
        if (owner.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const target = this.#ctx.config.userById(userId);

        if (target === undefined) {
            throw new HttpError(404, "No such person");
        }

        if (target.role === "owner") {
            throw new HttpError(400, "The owner can do everything");
        }

        const change: { role?: "guest" | "viewer"; sessions?: string[] | undefined } = {};

        if (patch.role !== undefined) {
            if (patch.role !== "guest" && patch.role !== "viewer") {
                throw new HttpError(400, "role must be guest or viewer");
            }

            change.role = patch.role;
        }

        if (patch.sessions !== undefined) {
            if (patch.sessions === null) {
                change.sessions = undefined;
            } else if (
                Array.isArray(patch.sessions) &&
                patch.sessions.every((each) => this.#ctx.state.hasSession(String(each)))
            ) {
                change.sessions = patch.sessions.map(String);
            } else {
                throw new HttpError(400, "sessions must be null or a list of session ids");
            }
        }

        this.#ctx.config.updateUser(userId, change);
        const updated = this.#ctx.config.userById(userId);

        for (const client of [...this.#clients]) {
            if (client.user.id !== userId || updated === undefined) {
                continue;
            }

            if (
                client.conversationId !== undefined &&
                !this.#ctx.canSee(updated, client.conversationId)
            ) {
                this.#evict(client, "This session is no longer shared with you.");
            }

            for (const id of client.peeks ?? []) {
                if (!this.#ctx.canSee(updated, id)) {
                    client.peeks?.delete(id);
                    this.#unpeek(client, id);
                }
            }
        }

        void this.#refreshUser(userId);
        this.#peopleChanged();
    }

    removeUser(owner: User, userId: string): void {
        if (owner.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (this.#ctx.config.userById(userId)?.role === "owner") {
            throw new HttpError(400, "The owner cannot be removed");
        }

        this.forget(userId);
    }

    /** Remove a person and end their open tabs: their cookie no longer signs them in. */
    forget(userId: string): void {
        this.#ctx.config.removeUser(userId);
        removeAvatar(this.#ctx.dataDir, userId);
        this.#ctx.pushStore()?.removeUser(userId);

        // Their open tabs end now; reconnecting fails, so they land on the sign-in screen.
        for (const client of [...this.#clients]) {
            if (client.user.id !== userId) {
                continue;
            }

            client.send("closing", {});
            this.detach(client);
            client.close?.();
        }

        this.#peopleChanged();
    }

    /** Take a tab out of a conversation it may no longer see; it keeps app-wide events. */
    #evict(client: Client, message: string): void {
        const id = client.conversationId;

        if (id === undefined) {
            return;
        }

        client.conversationId = undefined;
        client.send("missing", { conversationId: id, message });
        this.#leaveRoom(client, id);
    }

    /** Someone's rights changed: their tabs get a fresh hello and session list. */
    async #refreshUser(userId: string): Promise<void> {
        const user = this.#ctx.config.userById(userId);

        if (user === undefined) {
            return;
        }

        for (const client of this.#clients) {
            if (client.user.id !== userId) {
                continue;
            }

            const list = this.#ctx.sessionList(user);

            client.send("hello", this.#helloFor(client, await this.#ctx.hello(user), list));
            this.#sendSessions(client, list);

            // An open board too: it must not keep subagents of sessions no longer shared.
            if (client.board === true) {
                client.boardSent = undefined;
                this.#sendBoard(client, this.#ctx.subagents(user));
            }
        }
    }

    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void {
        this.#ctx.log(`[${level}] ${message}`);

        for (const client of this.#clients) {
            // Server-wide notices can name other sessions' folders: people invited to one session do not get them. One
            // about Lantern reaches the tabs with its panel open too: the panel has no notices of its own.
            const reaches =
                conversationId === undefined
                    ? client.user.sessions === undefined
                    : (client.conversationId === conversationId ||
                          client.pip?.conversationId === conversationId) &&
                      this.#ctx.canSee(client.user, conversationId);

            if (reaches) {
                client.send("notice", { level, message });
            }
        }
    }

    /** A notice for the owner's tabs alone: about what only they may change. */
    ownerNotice(level: "info" | "warning" | "error", message: string): void {
        this.#ctx.log(`[${level}] ${message}`);

        for (const client of this.#clients) {
            if (client.user.role === "owner") {
                client.send("notice", { level, message });
            }
        }
    }

    /** Clear the timers that no longer need to fire as the server stops. */
    beginClose(): void {
        clearTimeout(this.#sessionsTimer);
        clearTimeout(this.#gpuSent);
    }

    /** After the extension loader stops: no late module change sends hello again. */
    afterLoaderClose(): void {
        clearTimeout(this.#websTimer);
    }

    /** Tell every tab the connection is closing. */
    sendClosing(): void {
        for (const client of this.#clients) {
            client.send("closing", {});
        }
    }

    #scheduleSessions(): void {
        if (this.#sessionsTimer !== undefined) {
            return;
        }

        this.#sessionsTimer = setTimeout(() => {
            this.#sessionsTimer = undefined;
            this.#sendSessionLists();
        }, 400);
    }

    /** Send a single session list to every tab now, and the board to tabs that show it. */
    scheduleSessions(): void {
        this.#scheduleSessions();
    }

    #sendSessionLists(): void {
        const all = this.#ctx.sessionList();
        const allJson = JSON.stringify(all);
        let board: SubagentEntry[] | undefined;

        for (const client of this.#clients) {
            const scope = client.user.sessions;

            if (scope === undefined) {
                this.#sendSessions(client, all, allJson);
            } else {
                // Scoped lists need their own metadata projection, not just a filter over the global list.
                this.#sendSessions(client, this.#ctx.sessionList(client.user));
            }

            this.#sendPip(client);

            if (client.board === true) {
                board ??= this.#ctx.subagents();
                this.#sendBoard(
                    client,
                    scope === undefined
                        ? board
                        : board.filter((entry) => scope.includes(String(entry.id))),
                );
            }
        }
    }

    /**
     * Send a tab its session list projection, unless it is what the tab last got: active rows and archive metadata are
     * small, and changes come often.
     */
    #sendSessions(client: Client, list: SessionListProjection, json = JSON.stringify(list)): void {
        if (json !== client.sessionsSent) {
            client.sessionsSent = json;
            client.send("sessions", list);
        }
    }

    /**
     * A tab's hello: what everyone gets, the projection of its active sessions and archive metadata, and the id of its
     * own connection, which its peek lists name.
     */
    #helloFor(client: Client, hello: Hello, list = this.#ctx.sessionList(client.user)) {
        return { ...hello, connection: client.connection, ...list };
    }

    /** Send clients a fresh hello, every one or those of the people `to` names: what it carries changed. */
    async #refreshClients(to: (user: User) => boolean = () => true): Promise<void> {
        for (const client of this.#clients) {
            if (to(client.user)) {
                const list = this.#ctx.sessionList(client.user);

                client.send(
                    "hello",
                    this.#helloFor(client, await this.#ctx.hello(client.user), list),
                );
            }
        }
    }
}
