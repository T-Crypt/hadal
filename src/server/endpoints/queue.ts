/**
 * Per-endpoint concurrency and per-model fair queues. Each model keeps a FIFO per person (or session) and rotates
 * people round-robin, so one person with many queued requests cannot starve another. The endpoint runs up to its
 * concurrency limit of requests at once. Draining an unavailable endpoint rejects its waiting requests at once so the
 * registry can move them to another endpoint; in-flight requests keep their slot until they release it.
 */
import { DEFAULT_SERVICE_MS, MAX_QUEUE_WAITERS, type EndpointHealthState } from "./types.ts";

export type QueueWaitInfo = {
    endpoint: string;
    model: string;
    /** Position within the model's fair queue, 1 for next. */
    position: number;
    /** Requests waiting on this model. */
    waiting: number;
    /** Requests in flight on the endpoint. */
    inFlight: number;
    /** Estimated wait from now until a slot is granted, in milliseconds. */
    waitEstimateMs: number;
};

export type QueueAcquireOptions = {
    personId?: string;
    signal?: AbortSignal;
    onWait?: (info: QueueWaitInfo) => void;
};

export type QueueLease = {
    endpoint: string;
    model: string;
    position: number;
    waitEstimateMs: number;
    queuedMs: number;
    release: () => void;
};

export type QueueModelView = {
    model: string;
    waiting: number;
    oldestWaitMs: number;
    waitEstimateMs: number;
};

export type QueueView = {
    inFlight: number;
    queued: number;
    avgLatencyMs?: number;
    models: QueueModelView[];
};

/** The endpoint left rotation while this request waited; the registry retries another endpoint. */
export class EndpointUnavailableError extends Error {
    readonly endpoint: string;
    readonly model: string;

    constructor(endpoint: string, model: string, reason: string) {
        super(`Endpoint ${endpoint} became unavailable while serving ${model}: ${reason}`);
        this.name = "EndpointUnavailableError";
        this.endpoint = endpoint;
        this.model = model;
    }
}

/** Too many requests wait on one endpoint. */
export class QueueFullError extends Error {
    constructor(endpoint: string) {
        super(`The queue for endpoint ${endpoint} is full.`);
        this.name = "QueueFullError";
    }
}

/** The request's AbortSignal ended while it waited. */
export class RequestAbortedError extends Error {
    constructor() {
        super("Request aborted");
        this.name = "AbortError";
    }
}

type Waiter = {
    model: string;
    person: string;
    at: number;
    seq: number;
    position: number;
    settled: boolean;
    resolve: (lease: QueueLease) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    abort?: () => void;
    onWait?: (info: QueueWaitInfo) => void;
};

type ModelQueue = {
    persons: Map<string, Waiter[]>;
    order: string[];
    count: number;
};

export class EndpointQueue {
    readonly #endpoint: string;
    readonly #concurrency: number;
    readonly #maxWaiters: number;
    readonly #now: () => number;
    readonly #models = new Map<string, ModelQueue>();
    readonly #changed: () => void;
    #inFlight = 0;
    #queued = 0;
    #avgMs: number | undefined;
    #seq = 0;

    constructor(options: {
        endpoint: string;
        concurrency: number;
        maxWaiters?: number;
        now?: () => number;
        onChange?: () => void;
    }) {
        this.#endpoint = options.endpoint;
        this.#concurrency = Math.max(1, options.concurrency);
        this.#maxWaiters = options.maxWaiters ?? MAX_QUEUE_WAITERS;
        this.#now = options.now ?? Date.now;
        this.#changed = options.onChange ?? (() => {});
    }

    get inFlight(): number {
        return this.#inFlight;
    }

    get queued(): number {
        return this.#queued;
    }

    get avgLatencyMs(): number | undefined {
        return this.#avgMs;
    }

    /** Whether a slot is free now (ignoring queued requests). */
    hasRoom(): boolean {
        return this.#inFlight < this.#concurrency;
    }

    /** Requests waiting on one model's queue. */
    waitingFor(model: string): number {
        return this.#models.get(model)?.count ?? 0;
    }

    /** Estimated wait for a new request to `model` enqueued now. */
    waitEstimateForNew(model: string): number {
        return this.waitEstimateMs(model, this.waitingFor(model) + 1);
    }

    /**
     * Take a slot now or wait in the model's fair queue. Resolves to a lease whose `release` is idempotent. An aborted
     * signal rejects with `RequestAbortedError`; a drained endpoint rejects waiting requests with
     * `EndpointUnavailableError`.
     */
    acquire(model: string, options: QueueAcquireOptions = {}): Promise<QueueLease> {
        if (options.signal?.aborted === true) {
            return Promise.reject(new RequestAbortedError());
        }

        if (this.#queued >= this.#maxWaiters) {
            return Promise.reject(new QueueFullError(this.#endpoint));
        }

        const person = options.personId ?? "anonymous";
        const waiter: Waiter = {
            model,
            person,
            at: this.#now(),
            seq: this.#seq++,
            position: 0,
            settled: false,
            resolve: () => {},
            reject: () => {},
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.onWait === undefined ? {} : { onWait: options.onWait }),
        };

        const promise = new Promise<QueueLease>((resolve, reject) => {
            waiter.resolve = resolve;
            waiter.reject = reject;
        });
        const queue = this.#modelQueue(model);

        if (!queue.persons.has(person)) {
            queue.persons.set(person, []);
            queue.order.push(person);
        }

        queue.persons.get(person)!.push(waiter);
        queue.count++;
        this.#queued++;

        if (options.signal !== undefined) {
            const abort = () => {
                if (waiter.settled) {
                    return;
                }

                this.#remove(waiter);
                waiter.settled = true;
                waiter.reject(new RequestAbortedError());
                this.#notifyModel(model);
                this.#dispatch();
            };

            waiter.abort = abort;
            options.signal.addEventListener("abort", abort, { once: true });
        }

        this.#notifyModel(model);
        this.#dispatch();

        return promise;
    }

    /** Update the moving average duration of a completed request (EWMA). */
    recordDuration(ms: number): void {
        if (!Number.isFinite(ms) || ms < 0) {
            return;
        }

        this.#avgMs = this.#avgMs === undefined ? ms : this.#avgMs * 0.8 + ms * 0.2;
    }

    /** Estimated wait for a request at `position` in `model`'s queue, given current load. */
    waitEstimateMs(model: string, position = 1): number {
        const free = Math.max(0, this.#concurrency - this.#inFlight);

        if (position <= free) {
            return 0;
        }

        const batches = Math.ceil((position - free) / this.#concurrency);

        return batches * (this.#avgMs ?? DEFAULT_SERVICE_MS);
    }

    /** A bounded status view: counts, per-model queue length, and wait estimates. No person ids. */
    view(): QueueView {
        const now = this.#now();

        return {
            inFlight: this.#inFlight,
            queued: this.#queued,
            ...(this.#avgMs === undefined ? {} : { avgLatencyMs: Math.round(this.#avgMs) }),
            models: [...this.#models.entries()].map(([model, queue]) => {
                const head = queue.persons.get(queue.order[0] ?? "")?.[0];

                return {
                    model,
                    waiting: queue.count,
                    oldestWaitMs: head === undefined ? 0 : Math.max(0, now - head.at),
                    waitEstimateMs: this.waitEstimateMs(model, 1),
                };
            }),
        };
    }

    /** Reject every waiting request and empty the queues. In-flight leases stay valid. Returns how many moved. */
    drain(reason: string): number {
        let count = 0;

        for (const [model, queue] of this.#models) {
            for (const waiter of this.#waitersOf(queue)) {
                if (waiter.settled) {
                    continue;
                }

                waiter.settled = true;
                this.#detach(waiter);
                waiter.reject(new EndpointUnavailableError(this.#endpoint, model, reason));
                count++;
            }
        }

        this.#models.clear();
        this.#queued = 0;
        this.#changed();

        return count;
    }

    #modelQueue(model: string): ModelQueue {
        let queue = this.#models.get(model);

        if (queue === undefined) {
            queue = { persons: new Map(), order: [], count: 0 };
            this.#models.set(model, queue);
        }

        return queue;
    }

    #waitersOf(queue: ModelQueue): Waiter[] {
        const waiters: Waiter[] = [];

        for (const person of queue.order) {
            const list = queue.persons.get(person);

            if (list !== undefined) {
                waiters.push(...list);
            }
        }

        return waiters;
    }

    /** Remove a waiting request from its model queue. Returns whether it was there. */
    #remove(waiter: Waiter): boolean {
        const queue = this.#models.get(waiter.model);

        if (queue === undefined) {
            return false;
        }

        const list = queue.persons.get(waiter.person);
        const index = list?.indexOf(waiter) ?? -1;

        if (list === undefined || index < 0) {
            return false;
        }

        list.splice(index, 1);

        if (list.length === 0) {
            queue.persons.delete(waiter.person);
            const order = queue.order.indexOf(waiter.person);

            if (order >= 0) {
                queue.order.splice(order, 1);
            }
        }

        queue.count--;
        this.#queued--;
        this.#detach(waiter);

        if (queue.count === 0) {
            this.#models.delete(waiter.model);
        }

        return true;
    }

    #detach(waiter: Waiter): void {
        if (waiter.signal !== undefined && waiter.abort !== undefined) {
            waiter.signal.removeEventListener("abort", waiter.abort);
        }
    }

    /** The next waiter across models: oldest model head first, then round-robin by person within that model. */
    #takeNext(): Waiter | undefined {
        let selectedModel: string | undefined;
        let selectedQueue: ModelQueue | undefined;
        let oldest = Number.POSITIVE_INFINITY;
        let oldestSeq = Number.POSITIVE_INFINITY;

        for (const [model, queue] of this.#models) {
            if (queue.count === 0 || queue.order.length === 0) {
                continue;
            }

            const head = queue.persons.get(queue.order[0]!)![0]!;

            if (head.at < oldest || (head.at === oldest && head.seq < oldestSeq)) {
                selectedModel = model;
                selectedQueue = queue;
                oldest = head.at;
                oldestSeq = head.seq;
            }
        }

        if (selectedModel === undefined || selectedQueue === undefined) {
            return undefined;
        }

        const person = selectedQueue.order.shift()!;
        const list = selectedQueue.persons.get(person)!;
        const waiter = list.shift()!;
        const next = list.length > 0;

        if (next) {
            selectedQueue.order.push(person);
        } else {
            selectedQueue.persons.delete(person);
        }

        selectedQueue.count--;
        this.#queued--;

        if (selectedQueue.count === 0) {
            this.#models.delete(selectedModel);
        }

        return waiter;
    }

    #dispatch(): void {
        let granted = false;

        while (this.#inFlight < this.#concurrency) {
            const waiter = this.#takeNext();

            if (waiter === undefined) {
                break;
            }

            this.#grant(waiter);
            granted = true;
        }

        if (granted) {
            this.#notifyAll();
            this.#changed();
        }
    }

    #grant(waiter: Waiter): void {
        if (waiter.settled) {
            return;
        }

        waiter.settled = true;
        this.#detach(waiter);
        this.#inFlight++;

        const queuedMs = Math.max(0, this.#now() - waiter.at);
        let released = false;

        const release = () => {
            if (released) {
                return;
            }

            released = true;
            this.#inFlight--;
            this.#notifyAll();
            this.#changed();
            this.#dispatch();
        };

        waiter.resolve({
            endpoint: this.#endpoint,
            model: waiter.model,
            position: 0,
            waitEstimateMs: 0,
            queuedMs,
            release,
        });
    }

    #notifyAll(): void {
        for (const model of this.#models.keys()) {
            this.#notifyModel(model);
        }
    }

    /** Update waiting positions and estimates, calling each waiter's listener. */
    #notifyModel(model: string): void {
        const queue = this.#models.get(model);

        if (queue === undefined) {
            return;
        }

        let position = 0;

        for (const person of queue.order) {
            const list = queue.persons.get(person);

            if (list === undefined) {
                continue;
            }

            for (const waiter of list) {
                position++;
                waiter.position = position;

                if (waiter.onWait === undefined || waiter.settled) {
                    continue;
                }

                try {
                    waiter.onWait({
                        endpoint: this.#endpoint,
                        model,
                        position,
                        waiting: queue.count,
                        inFlight: this.#inFlight,
                        waitEstimateMs: this.waitEstimateMs(model, position),
                    });
                } catch {
                    // A status callback must never break the queue.
                }
            }
        }
    }
}

export type { EndpointHealthState };
