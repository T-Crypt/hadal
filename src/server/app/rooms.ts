/**
 * The open rooms: one conversation's shared live view, opened when a tab or peek tile needs it, and closed shortly
 * after the last one leaves unless a tab or tile comes back first.
 */
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { HttpError } from "../errors.ts";
import type { Room } from "../room.ts";

export interface RoomsContext {
    /** Read the conversation's committed record; undefined when it does not exist. */
    conversation(id: ConversationId): Promise<Conversation | undefined>;
    create(id: ConversationId): Room;
}

export class Rooms {
    readonly #ctx: RoomsContext;
    readonly #rooms = new Map<ConversationId, Promise<Room>>();

    constructor(ctx: RoomsContext) {
        this.#ctx = ctx;
    }

    /** A conversation's shared view, opened when no tab has it open. Hand it to `release` when done with it. */
    async room(id: ConversationId): Promise<Room> {
        let pending = this.#rooms.get(id);

        if (pending === undefined) {
            pending = (async () => {
                const conversation = await this.#ctx.conversation(id);

                if (conversation === undefined) {
                    throw new HttpError(404, `Conversation ${String(id)} does not exist`);
                }

                const room = this.#ctx.create(id);

                await room.open(conversation);

                return room;
            })();
            this.#rooms.set(id, pending);
            pending.catch(() => this.#rooms.delete(id));
        }

        return pending;
    }

    /** A conversation's shared view if it is open now; undefined otherwise, without opening it. */
    open(id: ConversationId): Promise<Room> | undefined {
        return this.#rooms.get(id);
    }

    /** Close a room shortly after its last tab (or peek tile) left, unless one comes back first. */
    release(room: Room): void {
        if (room.clients.size === 0 && room.peekers.size === 0) {
            room.closeLater(() => this.#rooms.delete(room.id));
        }
    }

    /** Run `action` with a room if it is open now; nothing when it is not, or fails to open. */
    with(id: ConversationId, action: (room: Room) => unknown): void {
        void this.#rooms.get(id)?.then(action, () => {});
    }

    /** Run `action` with every open room, skipping any that failed to open. */
    each(action: (room: Room) => unknown): void {
        for (const pending of this.#rooms.values()) {
            void pending.then(action, () => {});
        }
    }
}
