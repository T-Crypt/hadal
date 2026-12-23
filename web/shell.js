// The U2 shell: the floating Dock on the left, the Navigator (pinned or floating), the Stage's context strip, and the
// collapsible, resizable Inspector on the right. The Dock keeps every action the old rail had (and the extension hooks),
// the Navigator is the same session list, and the Inspector's tabs drive the existing panels and peek tiles through
// their own state (browserOpen, filesOpen, peopleOpen, peeks).
import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { MARK } from "./brand.js";
import { Avatar, folderColor, initials } from "./avatar.js";
import { BrowserButton } from "./browser-panel.js";
import { browserAvailable, setBrowserOpen, toggleBrowser } from "./browser.js";
import { PeopleButton } from "./chat.js";
import { closePeople, peopleDocked } from "./store.js";
import { useChanges } from "./diff.js";
import { ExtensionRailButtons, closeExtPanel, extPanelShown } from "./extension-ui.js";
import { FilesButton, filesAvailable, setFilesOpen, toggleFiles } from "./files-panel.js";
import { hostReadout } from "./host-runs.js";
import {
    PeeksButton,
    PeekHost,
    PeeksRailButton,
    peekTiles,
    peeksOn,
    togglePeeks,
} from "./peeks.js";
import { PipRailButton, closePip, pipBoard } from "./pip.js";
import {
    canSteer,
    closeSheet,
    collab,
    navigate,
    openSheet,
    scoped,
    sessionById,
    store,
} from "./store.js";
import { sessionNow } from "./agent-now.js";
import {
    failing,
    envLight,
    needsYouCount,
    ResizeHandle,
    SessionList,
    subagentTotals,
    toSessions,
    toggleBoard,
} from "./sessions.js";
import { openSubagent, openSubagents } from "./subagents.js";
import { openHub, toggleHub } from "./hubs.js";
import { toggleRouters } from "./routers.js";
import { showContext } from "./commands.js";
import { branchAvailable, headLabel } from "./sheets/branch.js";
import { defineItem, slotItems } from "./slots.js";
import { prefs, setPrefs } from "./theme.js";
import {
    APPLE,
    dragWidth,
    drawnFor,
    formatTokens,
    html,
    Icon,
    modelLabel,
    railState,
    shortPath,
    useEdge,
    useScrollMore,
} from "./ui.js";
import { shortModel } from "./composer.js";

// ─── Navigation state ─────────────────────────────────────────────────────────────

/** The navigator's mode and whether its floating panel shows. Saved sidebar "open" is pinned, "rail" is floating. */
export function navigatorState(state = store.state) {
    const pinned = prefs().sidebar !== "rail";

    return { pinned, open: pinned || state.navigatorOpen === true };
}

/** Show the navigator: pinned stays, floating opens over the stage. */
export function openNavigator() {
    if (prefs().sidebar !== "rail") {
        setPrefs({ sidebar: "open" });
    }

    store.set({ navigatorOpen: true });
}

/** Hide the navigator: a floating panel closes; a pinned one folds to its floating mode. */
export function closeNavigator() {
    if (prefs().sidebar !== "rail") {
        setPrefs({ sidebar: "rail" });
    }

    store.set({ navigatorOpen: false });
}

/** The mark and Mod+B toggle the navigator: pinned folds, floating opens or closes. */
export function toggleNavigator() {
    if (!navigatorState().open) {
        openNavigator();
    } else {
        closeNavigator();
    }
}

/** Go to the Environments place: the Atlas, with the navigator open (and pinned if it is pinned). */
export function goEnvironments() {
    const state = store.state;
    const home =
        state.conversationId === null &&
        !state.hub &&
        !state.board &&
        !state.routersOpen &&
        !state.page;

    if (!home) {
        navigate(null);
    }

    store.set((current) => ({
        hub: null,
        board: false,
        boardAgents: null,
        routersOpen: false,
        page: null,
        ...(prefs().sidebar === "rail" ? { navigatorOpen: true } : {}),
    }));
}

// ─── Inspector state ──────────────────────────────────────────────────────────────

/** The inspector's open state, tab, and width (saved with the appearance preferences). */
export const inspectorPrefs = () => prefs().inspector;

/** Show the inspector on `tab`, creating the preferences when a browser saved none. */
export function setInspectorTab(tab, patch = {}) {
    const current = prefs().inspector ?? { open: false, tab: "agent", width: 360 };

    setPrefs({ inspector: { ...current, ...patch, open: true, tab } });
}

/** Close the side panels that the inspector hosts (Files, Browser, People, an extension's panel). */
function closeSidePanels() {
    const state = store.state;

    if (state.filesOpen) {
        setFilesOpen(false);
    }

    if (state.browserOpen) {
        setBrowserOpen(false);
    }

    if (state.peopleOpen) {
        closePeople();
    }

    if (state.extPanel !== null) {
        closeExtPanel();
    }
}

/** Open or close the inspector; closing it also closes the panels it hosts. */
export function toggleInspector() {
    const state = store.state;
    const current = prefs().inspector ?? { open: false, tab: "agent", width: 360 };
    const hasPanel =
        state.filesOpen || state.browserOpen || state.peopleOpen || state.extPanel !== null;

    if (current.open || hasPanel) {
        closeSidePanels();
        setPrefs({ inspector: { ...current, open: false } });
    } else {
        setPrefs({ inspector: { ...current, open: true } });
    }
}

/** Whether the right-hand inspector shows: asked for, or hosting one of the side panels. */
export function inspectorVisible(state = store.state) {
    const current = prefs().inspector ?? { open: false, tab: "agent", width: 360 };

    return (
        current.open ||
        state.browserOpen ||
        state.filesOpen ||
        state.peopleOpen ||
        state.extPanel !== null
    );
}

// ─── Dock ─────────────────────────────────────────────────────────────────────────

const DOCK_KEYS = [
    "hub",
    "board",
    "routersOpen",
    "page",
    "sessions",
    "users",
    "server",
    "me",
    "pinned",
    "unread",
    "peekSeen",
    "conversationId",
    "over",
    "chatRead",
    "chatReads",
    "appearance",
    "navigatorOpen",
    "pip",
    "pipOpen",
    "extPanel",
    "extensionsRev",
    "foldedLinked",
    "browser",
];

/** A Dock button's label, tooltip (after 800 ms on hover, at once on focus), and click. */
function DockButton({
    id,
    label,
    tip,
    icon,
    path,
    className = "",
    current,
    busy,
    count,
    badgeClass = "",
    trouble = false,
    onClick,
    children,
}) {
    return html`<button
        type="button"
        class=${`rail-button dock-button ${className} ${current ? "open" : ""} ${busy ? "lit" : ""}`}
        data-dock-button=${id}
        data-part="rail-button dock-button"
        data-state=${railState(current, busy)}
        data-tip=${tip ?? label}
        title=${tip ?? label}
        aria-label=${count > 0 ? `${label}, ${count}` : label}
        aria-current=${current ? "page" : undefined}
        aria-pressed=${current === undefined ? undefined : current}
        tabIndex=${-1}
        onClick=${onClick}
    >
        ${icon ? html`<${Icon} name=${icon} path=${path} size=${19} />` : children}
        ${count > 0 && html`<span class=${`rail-count ${badgeClass}`}>${count}</span>`}
        ${trouble && html`<span class="rail-trouble" aria-hidden="true"></span>`}
    </button>`;
}

function AccessMenu({ onClose }) {
    const ref = useRef(null);
    const people = collab();

    useEffect(() => {
        const away = (event) => {
            if (
                event.type === "keydown"
                    ? event.key === "Escape"
                    : !ref.current?.contains(event.target)
            ) {
                onClose();
            }
        };

        const pointer = (event) => ref.current && !ref.current.contains(event.target) && onClose();

        addEventListener("keydown", away);
        addEventListener("pointerdown", pointer, true);

        return () => {
            removeEventListener("keydown", away);
            removeEventListener("pointerdown", pointer, true);
        };
    }, [onClose]);

    return html`<div class="dock-menu" data-part="dock-menu" role="menu" aria-label="Access" ref=${ref}>
        <button
            type="button"
            role="menuitem"
            class="list-item"
            onClick=${() => {
                onClose();
                openSheet({ type: people ? "people" : "invite" });
            }}
        >
            <span>${people ? "People" : "Sign in another device"}</span>
            <span class="muted small">${people ? "who is here, invites" : "devices and invites"}</span>
        </button>
        <button
            type="button"
            role="menuitem"
            class="list-item"
            onClick=${() => {
                onClose();
                openSheet({ type: "invite" });
            }}
        >
            <span>Devices</span>
            <span class="muted small">sign in another device</span>
        </button>
    </div>`;
}

/** The floating glass Dock: the mark, the four places, New session, and the foot (Lantern, Access, Appearance, you). */
function DockView() {
    const state = store.state;
    const { sessions, board, me, routersOpen, hub, conversationId } = state;
    const navigator = navigatorState(state);
    const canStart = canSteer() && !scoped();
    const { busy, agents } = useMemo(
        () => ({
            busy: sessions.filter((session) => session.busy || session.background > 0).length,
            agents: subagentTotals(sessions),
        }),
        [sessions],
    );
    const live = agents.working + agents.waiting;
    const failed = failing(agents);
    const needs = useMemo(
        () => needsYouCount(sessions),
        [sessions, state.unread, state.peekSeen, state.server],
    );
    const keys = APPLE ? "⌘B" : "Ctrl+B";
    const role = me?.role === "owner" ? "owner" : me?.role === "viewer" ? "view only" : "guest";
    const more = useScrollMore();
    const [access, setAccess] = useState(false);
    const [tip, setTip] = useState(null);
    const tipTimer = useRef(0);
    const nav = useRef(null);

    const hideTip = () => {
        clearTimeout(tipTimer.current);
        setTip(null);
    };

    const showTip = (target, delay = 0) => {
        const text = target?.dataset?.tip ?? "";

        if (!text) {
            return;
        }

        clearTimeout(tipTimer.current);

        const place = () => {
            const rect = target.getBoundingClientRect();

            if (rect.width > 0) {
                setTip({
                    text,
                    top: Math.round(rect.top + rect.height / 2),
                    left: Math.round(rect.right + 12),
                });
            }
        };

        if (delay > 0) {
            tipTimer.current = setTimeout(place, delay);
        } else {
            place();
        }
    };

    useEffect(() => () => clearTimeout(tipTimer.current), []);

    // Roving tabindex: one tab stop in the Dock, arrow keys move between its buttons, Home/End jump to the ends.
    useLayoutEffect(() => {
        const box = nav.current;

        if (!box) {
            return;
        }

        const buttons = [...box.querySelectorAll("button:not([disabled]), a[href]")];

        if (buttons.length === 0) {
            return;
        }

        const active = box.contains(document.activeElement) ? document.activeElement : null;

        buttons.forEach((button, at) => {
            button.tabIndex = button === active || (active === null && at === 0) ? 0 : -1;
        });
    });

    const onFocus = (event) => {
        const box = nav.current;

        if (!box || !event.target.matches?.("button, a[href]")) {
            return;
        }

        for (const button of box.querySelectorAll("button, a[href]")) {
            button.tabIndex = button === event.target ? 0 : -1;
        }
    };

    const onKeyDown = (event) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) {
            return;
        }

        const box = nav.current;

        if (!box) {
            return;
        }

        const buttons = [...box.querySelectorAll("button:not([disabled]), a[href]")].filter(
            (button) => button.getClientRects().length > 0,
        );

        if (buttons.length === 0) {
            return;
        }

        const at = buttons.indexOf(document.activeElement);

        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            const next = buttons[(Math.max(at, 0) + step + buttons.length) % buttons.length];

            next.focus();
        } else if (event.key === "Home") {
            event.preventDefault();
            buttons[0].focus();
        } else if (event.key === "End") {
            event.preventDefault();
            buttons.at(-1).focus();
        }
    };

    const environmentsCurrent =
        hub === null &&
        board !== "subagents" &&
        board !== "running" &&
        !routersOpen &&
        state.page === null;
    const activityCurrent = hub === "activity" || board === "running";

    return html`<${Fragment}>
    <nav
        class="rail shell-dock"
        data-part="rail"
        data-shell-part="dock"
        aria-label="Dock"
        ref=${(element) => {
            nav.current = element;
            more(element);
        }}
        onFocusCapture=${(event) => {
            onFocus(event);
            const target = event.target.closest?.("[data-tip]");

            if (target) {
                showTip(target, 0);
            }
        }}
        onBlurCapture=${hideTip}
        onPointerOver=${(event) => {
            const target = event.target.closest?.("[data-tip]");

            if (target && !target.contains(event.relatedTarget)) {
                showTip(target, 800);
            }
        }}
        onPointerOut=${(event) => {
            const target = event.target.closest?.("[data-tip]");

            if (target && !target.contains(event.relatedTarget)) {
                hideTip();
            }
        }}
        onKeyDown=${onKeyDown}
    >
        <button
            type="button"
            class="rail-brand dock-mark"
            data-part="brand-mark"
            data-dock-button="navigator"
            data-tip=${`Navigator (${keys})`}
            title=${`Navigator (${keys})`}
            aria-label="Navigator"
            aria-expanded=${navigator.open}
            aria-controls="navigator"
            tabIndex=${-1}
            onClick=${toggleNavigator}
            dangerouslySetInnerHTML=${{ __html: MARK }}
        />
        <span class="rail-gap"></span>
        <div class="rail-place dock-places" data-part="rail-place" data-place="environments" role="group" aria-label="Environments">
            <${DockButton}
                id="environments"
                label="Environments"
                tip=${`Environments: the Atlas and session list (${keys})`}
                icon="environments"
                className=${`rail-environments ${environmentsCurrent ? "on" : ""}`}
                current=${environmentsCurrent}
                count=${needs}
                badgeClass=${needs > 0 ? "attn" : ""}
                onClick=${goEnvironments}
            />
        </div>
        <div class="rail-place dock-places" data-part="rail-place" data-place="agents" role="group" aria-label="Agents">
            <${DockButton}
                id="agents"
                label="Agents"
                tip="Agents: every subagent in every session"
                icon="agents"
                className=${`rail-agents ${board === "subagents" ? "open" : ""}`}
                current=${board === "subagents"}
                busy=${live > 0}
                count=${live}
                trouble=${failed > 0 || agents.waiting > 0}
                onClick=${() => toggleBoard("subagents")}
            />
        </div>
        <div class="rail-place dock-places" data-part="rail-place" data-place="capabilities" role="group" aria-label="Capabilities">
            <${DockButton}
                id="capabilities"
                label="Capabilities"
                tip="Capabilities: models, engines, extensions, hooks, memory"
                icon="capabilities"
                className=${`rail-capabilities ${hub === "capabilities" ? "open" : ""}`}
                current=${hub === "capabilities"}
                onClick=${() => toggleHub("capabilities")}
            />
            <button
                type="button"
                class=${`rail-button rail-routers dock-button ${routersOpen ? "open" : ""}`}
                data-dock-button="routers"
                data-part="rail-button"
                data-state=${railState(routersOpen)}
                data-tip="Routers: edit them, make new ones"
                title="Routers: edit them, make new ones"
                aria-label="Routers"
                aria-pressed=${routersOpen}
                tabIndex=${-1}
                onClick=${toggleRouters}
            >
                <${Icon} name="route" size=${18} />
            </button>
            <${ExtensionRailButtons} />
        </div>
        <div class="rail-place dock-places" data-part="rail-place" data-place="activity" role="group" aria-label="Activity">
            <${DockButton}
                id="activity"
                label="Activity"
                tip=${`Activity${busy > 0 ? `: ${busy} working` : ": running now, approvals, schedules, spend"}`}
                icon="activity"
                className=${`rail-running rail-activity ${activityCurrent ? "open" : ""}`}
                current=${activityCurrent}
                busy=${busy > 0}
                count=${busy}
                onClick=${() => (activityCurrent && hub === "activity" ? openHubClose() : toggleHub("activity"))}
            />
            <${PeeksRailButton} />
        </div>
        ${
            canStart &&
            html`<${DockButton}
                id="new"
                label="New session"
                tip="New session (Alt+N)"
                icon="plus"
                className="rail-new"
                onClick=${() => openSheet({ type: "cwd", mode: "new" })}
            />`
        }
        <span class="rail-fill"></span>
        <div class="rail-place rail-foot dock-foot" data-part="rail-place" data-place="lantern" role="group" aria-label="Lantern">
            <${PipRailButton} />
        </div>
        <div class="rail-place rail-foot dock-foot" data-part="rail-place" data-place="you" role="group" aria-label="You">
            <div class="dock-access-wrap">
                <${DockButton}
                    id="access"
                    label="Access"
                    tip=${collab() ? "Access: people and devices" : "Access: devices and invites"}
                    icon="users"
                    className="rail-access"
                    onClick=${() => setAccess((on) => !on)}
                />
                ${access && html`<${AccessMenu} onClose=${() => setAccess(false)} />`}
            </div>
            <${DockButton}
                id="appearance"
                label="Appearance"
                tip="Appearance: theme, colors, surfaces, motion"
                icon="palette"
                className="rail-appearance"
                onClick=${() => openSheet({ type: "appearance" })}
            />
            <button
                type="button"
                class="rail-button rail-me dock-button"
                data-dock-button="profile"
                data-part="rail-button"
                data-tip=${`${me?.name ?? ""} · ${role}`}
                title=${`${me?.name ?? ""} · ${role}`}
                aria-label=${`Your name: ${me?.name ?? ""}, ${initials(me?.name ?? "")}`}
                tabIndex=${-1}
                onClick=${() => openSheet({ type: "name" })}
            >
                ${me && html`<${Avatar} person=${store.state.users.find((each) => each.id === me.id) ?? me} size=${30} />`}
            </button>
        </div>
    </nav>
    ${tip && html`<div class="dock-tooltip" role="tooltip" style=${`top:${tip.top}px;left:${tip.left}px`}>${tip.text}</div>`}
    </${Fragment}>`;
}

/** Opening Activity from its own button: close it when it already shows. */
function openHubClose() {
    store.set({ hub: null, board: false, boardAgents: null });
}

/** Drawn again only when what it reads changes. */
export const Dock = drawnFor(DOCK_KEYS, DockView);

// ─── Navigator ────────────────────────────────────────────────────────────────────

/** The 300px environments and sessions panel: pinned pushes the stage, floating opens over it. */
export function Navigator({ floating = false, onClose }) {
    const ref = useRef(null);

    useEffect(() => {
        if (!floating) {
            return undefined;
        }

        const onKey = (event) => {
            if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !store.state.sheet &&
                !store.state.launcher
            ) {
                event.preventDefault();
                onClose?.();
            }
        };

        const onPointer = (event) => {
            if (!ref.current?.contains(event.target) && !event.target.closest?.(".shell-dock")) {
                onClose?.();
            }
        };

        addEventListener("keydown", onKey);
        addEventListener("pointerdown", onPointer, true);

        return () => {
            removeEventListener("keydown", onKey);
            removeEventListener("pointerdown", onPointer, true);
        };
    }, [floating, onClose]);

    return html`<div
        id="navigator"
        class=${`navigator ${floating ? "floating" : "pinned"}`}
        data-part="navigator"
        data-state=${floating ? "floating" : "pinned"}
        role="region"
        aria-label="Navigator"
        ref=${ref}
    >
        ${
            floating &&
            html`<div class="navigator-bar">
                <span class="navigator-title">Navigator</span>
                <button
                    type="button"
                    class="icon-button navigator-pin"
                    aria-label="Pin navigator"
                    title="Pin the navigator beside the stage"
                    onClick=${() => {
                        setPrefs({ sidebar: "open" });
                        store.set({ navigatorOpen: false });
                    }}
                >
                    <${Icon} name="pin" size=${15} />
                </button>
                <button
                    type="button"
                    class="icon-button navigator-close"
                    aria-label="Close navigator"
                    title="Close (Esc)"
                    onClick=${onClose}
                >
                    <${Icon} name="close" size=${15} />
                </button>
            </div>`
        }
        <${SessionList} />
        ${!floating && html`<${ResizeHandle} />`}
    </div>`;
}

// ─── Context strip ────────────────────────────────────────────────────────────────

/** What changed in the session's folder: lines added and removed, and how many files. It opens Changes. */
function ChangesButton() {
    const { changes } = useChanges();
    const files = [...(changes?.files ?? []), ...(changes?.repo ? [] : (changes?.piOnly ?? []))];

    if (files.length === 0) {
        return null;
    }

    const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
    const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
    const lines = added > 0 || removed > 0;
    const count = files.length + (changes.more ?? 0);
    const counted = `${count} ${count === 1 ? "file" : "files"}`;

    return html`<button
        class="changes-button"
        title="Uncommitted changes in this session's folder"
        aria-label=${`Changes: ${counted}${lines ? `, ${added} lines added and ${removed} removed` : ""}`}
        onClick=${() => setFilesOpen(true, "changes")}
    >
        ${added > 0 && html`<span class="added">+${added}</span>`}
        ${removed > 0 && html`<span class="removed">−${removed}</span>`}
        <span class=${lines ? "changes-files" : ""}>${counted}</span>
    </button>`;
}

// The top bar's buttons after the title: the app's own items of the `topbar` slot (slots.js), which a person can hide
// and reorder in Appearance, with extensions' between them. The menu stays last.
defineItem("topbar", {
    id: "core:subagents",
    label: "Subagents working",
    order: 100,
    render() {
        const busy = (store.state.view.subagents ?? []).filter((agent) => agent.busy).length;

        return (
            busy > 0 &&
            html`<button
                class="icon-button"
                aria-label=${`Subagents: ${busy} working`}
                title="Subagents working"
                onClick=${openSubagents}
            >
                <span class="pulse"></span>
                <span class="count">${busy}</span>
            </button>`
        );
    },
});
defineItem("topbar", {
    id: "core:changes",
    label: "Changes",
    order: 200,
    render: () => filesAvailable() && html`<${ChangesButton} key=${store.state.conversationId} />`,
});
defineItem("topbar", {
    id: "core:peeks",
    label: "Peek tiles",
    order: 300,
    render: () => html`<${PeeksButton} />`,
});
defineItem("topbar", {
    id: "core:files",
    label: "Files",
    order: 400,
    render: () => html`<${FilesButton} />`,
});
defineItem("topbar", {
    id: "core:browser",
    label: "Browser",
    order: 500,
    render: () => html`<${BrowserButton} />`,
});
defineItem("topbar", {
    id: "core:artifacts",
    label: "Artifacts",
    order: 600,
    render() {
        const artifacts = store.state.view.artifacts?.length ?? 0;

        return html`<button
            class=${`icon-button badge-host ${artifacts > 0 ? "quiet-phone" : "quiet"}`}
            aria-label="Artifacts"
            title="Artifacts"
            onClick=${() => openSheet({ type: "artifacts" })}
        >
            <${Icon} name="artifact" />
            ${artifacts > 0 && html`<span class="badge">${artifacts}</span>`}
        </button>`;
    },
});
defineItem("topbar", {
    id: "core:people",
    label: "People",
    order: 700,
    render: () => html`<${PeopleButton} />`,
});
defineItem("topbar", {
    id: "core:menu",
    label: "Menu",
    order: 1000,
    fixed: true,
    render: () =>
        html`<button
            class="icon-button"
            aria-label="Menu"
            title="Menu"
            aria-haspopup="dialog"
            aria-expanded=${store.state.sheet?.type === "menu"}
            onClick=${() => openSheet({ type: "menu" })}
        >
            <${Icon} name="more" />
        </button>`,
});

// Lantern opened as a board (Appearance → Lantern → Board): its × closes it, back to what was in the session's place.
defineItem("topbar", {
    id: "core:pip-close",
    label: "Close Lantern",
    order: 1100,
    fixed: true,
    render: () =>
        pipBoard() &&
        html`<button
            class="icon-button"
            aria-label="Close Lantern"
            title="Close Lantern"
            onClick=${closePip}
        >
            <${Icon} name="close" />
        </button>`,
});

/** The Stage's one-line context strip: environment, title, branch, changes, readout, inspector toggle, and actions. */
export function ContextStrip() {
    const { view, server } = store.state;
    const conversation = view.conversation;
    const cwd = view.agent?.cwd ?? conversation?.cwd;
    const folder = String(cwd ?? "")
        .replace(/\/+$/, "")
        .split("/")
        .pop();
    const branch = headLabel(view.branch) || conversation?.worktree?.branch;
    const { sessions, conversationId } = store.state;
    const { listed, waiting } = useMemo(
        () => ({
            listed:
                sessions.find((session) => session.id === conversationId)?.title ??
                sessionById(conversationId)?.title,
            waiting: sessions.filter(
                (session) => session.waiting && !session.archived && session.id !== conversationId,
            ).length,
        }),
        [sessions, conversationId],
    );
    const title = conversation?.title ?? listed ?? (store.state.missing ? "Not found" : "Loading…");
    const hostInfo = useMemo(() => hostReadout(view, { cwd }), [view.entries, view.order, cwd]);
    const hostLatest = hostInfo.latest;
    const hostNames = hostInfo.summary.hosts.map((host) => host.name);
    const hostFailed = hostInfo.summary.hosts.some((host) => host.failed > 0);
    const hostRunning =
        view.live?.busy === true &&
        hostInfo.runs.at(-1)?.status === "running" &&
        hostInfo.runs.at(-1)?.host.local === false;
    const agent = view.agent;
    const ctxWindow = agent?.contextWindow;
    const ctxUsed = view.stats?.contextTokens ?? 0;
    const ctxPercent = ctxWindow ? Math.min(100, Math.round((ctxUsed / ctxWindow) * 100)) : null;
    const ctxSteps = ctxPercent === null ? 0 : Math.round(ctxPercent / 10);
    const railModel = agent ? modelLabel(agent) : null;
    const railThink =
        agent?.thinkingLevel && agent.thinkingLevel !== "off" ? agent.thinkingLevel : null;
    const railSpend = conversation?.spend?.spent ?? view.stats?.cost ?? 0;
    const here = store.state.presence.length || view.viewers?.length || 1;
    const railCache =
        view.stats?.cacheRate === undefined ? undefined : Math.round(view.stats.cacheRate * 100);
    const railNow = sessionNow(view);
    const railSchedules = view.schedules?.length ?? 0;
    const current =
        sessions.find((session) => session.id === conversationId) ?? sessionById(conversationId);
    const railAgents = (current?.subagents?.working ?? 0) + (current?.subagents?.waiting ?? 0);
    const envState = current
        ? envLight(sessions.filter((session) => session.cwd === current.cwd && !session.archived))
        : "idle";
    const envTitle =
        envState === "warn"
            ? "A session in this environment is waiting for you"
            : envState === "busy"
              ? "HADAL is working in this environment"
              : "Nothing here needs you";
    const edge = useEdge("--topbar-h", (rect) => rect.bottom);
    const inspecting = inspectorVisible();

    return html`<header class="topbar context-strip" data-part="topbar" role="region" aria-label="Context" ref=${edge}>
        <button
            class="icon-button badge-host topbar-back"
            aria-label=${waiting > 0 ? `Back to sessions, ${waiting} waiting for you` : "Back to sessions"}
            title="Sessions"
            onClick=${toSessions}
        >
            <${Icon} name="back" size=${22} />
            ${waiting > 0 && html`<span class="badge warn">${waiting}</span>`}
        </button>
        <div class="title">
            <button
                class="title-open"
                aria-label=${`${title}${folder ? `, in ${folder}` : ""}: session menu`}
                title=${cwd ? `${shortPath(cwd, server?.home)}\nSession menu` : "Session menu"}
                disabled=${!conversation}
                onClick=${() => openSheet({ type: "menu" })}
            ></button>
            <span class="title-main" data-part="topbar-title" aria-hidden="true">${title}</span>
            <span class="title-sub" data-part="topbar-sub">
                ${
                    folder &&
                    html`<span
                        class="folder-mark"
                        style=${`--folder:${folderColor(cwd)}`}
                        aria-hidden="true"
                    ></span>`
                }
                ${
                    conversation?.kind === "subagent"
                        ? html`<span class="title-folder title-parent">
                              subagent of ${conversation.parent?.title ?? "?"}
                          </span>
                          <button
                              class="title-model"
                              aria-label=${`Model: ${modelLabel(view.agent)}: change it`}
                              title=${`Model: ${modelLabel(view.agent)}`}
                              onClick=${() => openSheet({ type: "model" })}
                          >
                              <span class="title-model-name">${shortModel(view.agent)}</span>
                          </button>`
                        : html`${
                              folder &&
                              html`<span class="title-folder" aria-hidden="true">${folder}</span>`
                          }
                          ${
                              branch &&
                              (branchAvailable()
                                  ? html`<button
                                        class="title-branch"
                                        aria-label=${view.branch?.detached ? `No branch, at ${branch}: switch to one` : `Branch ${branch}: switch or make a branch`}
                                        title=${view.branch?.detached ? "No branch: switch to one" : "Switch or make a branch"}
                                        onClick=${() => openSheet({ type: "branch" })}
                                    >
                                        <${Icon} name="fork" size=${10} /><span class="title-branch-name">${branch}</span>
                                    </button>`
                                  : html`<span class="title-branch" title="The git branch">
                                        <${Icon} name="fork" size=${10} /><span class="title-branch-name">${branch}</span>
                                    </span>`)
                          }
                          ${
                              conversation?.worktree &&
                              html`<span class="title-worktree" aria-hidden="true">worktree</span>`
                          }`
                }
            </span>
        </div>
        <div class="rail-readout" data-part="rail-readout">
            <span class=${`rail-env rail-env--${envState}`} title=${envTitle} aria-hidden="true"></span>
            ${
                hostLatest &&
                html`<button
                    type="button"
                    class=${`rail-seg rail-seg--host rail-seg--extra ${hostFailed ? "warn" : ""} ${hostRunning ? "on" : ""}`}
                    title=${`Where commands ran: ${hostInfo.summary.local.count} here, ${hostInfo.summary.hosts.map((host) => `${host.count} on ${host.name}`).join(", ")}`}
                    onClick=${() => openSheet({ type: "hostRuns" })}
                >
                    <span class="lab">host</span>
                    <b>@${hostLatest.name}</b>
                    ${hostNames.length > 1 && html`<span class="num">+${hostNames.length - 1}</span>`}
                    ${hostFailed && html`<span class="failed" title="A call there failed">!</span>`}
                </button>`
            }
            ${railModel && html`<button type="button" class="rail-seg" title="Model and thinking" onClick=${() => openSheet({ type: "model" })}><span class="lab">model</span><b>${railModel}</b></button>`}
            ${current?.sealed && html`<span class="rail-seg rail-seg--seal" title="This session is locked to local models: its folder is locked"><span class="lab">seal</span><b>local</b></span>`}
            ${railThink && html`<button type="button" class="rail-seg rail-seg--think" title="Model and thinking" onClick=${() => openSheet({ type: "model" })}><span class="lab">think</span><b>${railThink}</b></button>`}
            ${
                ctxPercent !== null &&
                html`<button
                    type="button"
                    class="rail-seg"
                    title=${`${ctxUsed} of ${ctxWindow} tokens in context: where they go`}
                    onClick=${() => showContext()}
                >
                    <span class="lab">ctx</span>
                    <span class="meter" aria-hidden="true"
                        >${Array.from(
                            { length: 10 },
                            (_, i) => html`<i class=${i < ctxSteps ? "on" : ""}></i>`,
                        )}</span
                    ><b>${ctxPercent}%</b>
                </button>`
            }
            ${railCache !== undefined && html`<span class="rail-seg rail-seg--extra" title=${`${railCache}% of the input came from the cache`}><span class="lab">cache</span><b>${railCache}%</b></span>`}
            ${railSpend > 0 && html`<button type="button" class="rail-seg" title="Spend" onClick=${() => openSheet({ type: "spend" })}><span class="lab">spend</span><b>$${railSpend.toFixed(2)}</b></button>`}
            ${railNow && html`<span class="rail-seg rail-seg--now" title=${railNow}><span class="lab">now</span><b class="signal">${railNow}</b></span>`}
            <span class="rail-right">
                ${railAgents > 0 && html`<button type="button" class="rail-seg rail-seg--extra" title="Subagents at work" onClick=${() => toggleBoard("subagents")}><span class="lab">agents</span><b>${railAgents}</b></button>`}
                ${railSchedules > 0 && html`<button type="button" class="rail-seg rail-seg--extra" title="Scheduled messages" onClick=${() => openSheet({ type: "schedules" })}><span class="lab">sched</span><b>${railSchedules}</b></button>`}
                <button type="button" class="rail-seg" title=${`${here} here: people and invites`} onClick=${() => openSheet({ type: collab() ? "people" : "invite" })}><span class="lab">who</span><b>${here}</b></button>
            </span>
        </div>
        <button
            type="button"
            class=${`icon-button inspector-toggle ${inspecting ? "on" : ""}`}
            data-dock-button="inspector"
            data-part="inspector-toggle"
            aria-label="Inspector"
            aria-pressed=${inspecting}
            title=${`Inspector (Alt+I)`}
            onClick=${toggleInspector}
        >
            <${Icon} name="inspector" size=${18} />
        </button>
        ${slotItems("topbar").map(({ node }) => node)}
    </header>`;
}

/** The old name for the context strip, kept for imports. */
export const Topbar = ContextStrip;

// ─── Inspector ────────────────────────────────────────────────────────────────────

function useContextMeter(conversationId) {
    const [meter, setMeter] = useState(null);

    useEffect(() => {
        let live = true;

        setMeter(null);

        if (conversationId === null) {
            return undefined;
        }

        import("./store.js").then(({ api }) =>
            api(`c/${conversationId}/context-meter`).then(
                (answer) => live && setMeter(answer),
                () => {},
            ),
        );

        return () => {
            live = false;
        };
    }, [conversationId]);

    return meter;
}

function AgentTab() {
    const { view } = store.state;
    const live = sessionNow(view);
    const agents = (view.subagents ?? []).filter((agent) => agent.busy || !agent.seen);
    const approvals = view.approvals ?? [];
    const goal = view.goal;
    const busy = view.live?.busy === true;

    return html`<div class="inspector-tab inspector-agent" data-part="inspector-agent">
        <section class="inspector-section">
            <h3>Now</h3>
            <div class=${`inspector-live ${busy ? "busy" : ""}`} aria-live="polite">
                <span class=${`inspector-light ${busy ? "busy" : "idle"}`} aria-hidden="true"></span>
                <span>${live ?? (busy ? "working" : "Idle")}</span>
            </div>
        </section>
        ${
            goal &&
            html`<section class="inspector-section">
                <h3>Goal</h3>
                <div class="inspector-card">
                    <div class="mono small">${goal.check ?? goal.text ?? ""}</div>
                    <div class="muted small">${goal.status ?? (goal.until ? "watching" : "")}</div>
                </div>
            </section>`
        }
        <section class="inspector-section">
            <h3>Subagents <span class="hub-count">${(view.subagents ?? []).length}</span></h3>
            ${
                (view.subagents ?? []).length === 0
                    ? html`<p class="muted small">
                          No subagents in this session. HADAL starts them for work it can hand off.
                      </p>`
                    : html`<div class="inspector-list">
                          ${view.subagents.map(
                              (agent) => html`<button
                                  key=${agent.conversationId ?? agent.name}
                                  type="button"
                                  class="inspector-row"
                                  onClick=${() => openSubagent(agent.conversationId)}
                              >
                                  <span class=${`inspector-light ${agent.busy ? "busy" : (agent.state ?? "idle")}`} aria-hidden="true"></span>
                                  <span class="inspector-row-main">
                                      <span class="inspector-row-title">${agent.name}</span>
                                      <span class="muted small">${agent.asked ?? agent.state ?? ""}</span>
                                  </span>
                              </button>`,
                          )}
                      </div>`
            }
        </section>
        <section class="inspector-section">
            <h3>Approvals <span class="hub-count">${approvals.length}</span></h3>
            ${
                approvals.length === 0
                    ? html`<p class="muted small">Nothing waits for an answer.</p>`
                    : html`<div class="inspector-list">
                          ${approvals.map(
                              (approval) => html`<div class="inspector-card" key=${approval.id}>
                                  <div class="small">${approval.tool ?? "question"} · ${approval.subject ?? ""}</div>
                                  <div class="muted small">${approval.reason ?? ""}</div>
                              </div>`,
                          )}
                      </div>`
            }
        </section>
    </div>`;
}

function SessionTab() {
    const { view, conversationId, presence, server } = store.state;
    const meter = useContextMeter(conversationId);
    const agent = view.agent;
    const ctxUsed = view.stats?.contextTokens ?? 0;
    const ctxWindow = agent?.contextWindow;
    const percent = ctxWindow ? Math.min(100, Math.round((ctxUsed / ctxWindow) * 100)) : null;
    const spend = view.conversation?.spend?.spent ?? view.stats?.cost ?? 0;
    const groups = [
        ["system", "System prompt"],
        ["tools", "Tools"],
        ["history", "History"],
    ].map(([group, label]) => {
        const rows = (meter?.rows ?? []).filter((row) => row.group === group);
        const tokens = rows.reduce((sum, row) => sum + row.tokens, 0);

        return { group, label, tokens, rows: rows.sort((a, b) => b.tokens - a.tokens).slice(0, 4) };
    });
    const people = presence.length > 0 ? presence : (view.viewers ?? []).map((name) => ({ name }));

    return html`<div class="inspector-tab inspector-session" data-part="inspector-session">
        <section class="inspector-section">
            <h3>Model and context</h3>
            <dl class="hub-facts">
                <div><dt>model</dt><dd>${modelLabel(agent)}</dd></div>
                <div><dt>thinking</dt><dd>${agent?.thinkingLevel ?? "off"}</dd></div>
                ${
                    percent !== null &&
                    html`<div><dt>context</dt><dd>${formatTokens(ctxUsed)} / ${formatTokens(ctxWindow)} · ${percent}%</dd></div>`
                }
                <div><dt>spend</dt><dd>$${spend.toFixed(2)}</dd></div>
                <div><dt>workspace</dt><dd title=${agent?.cwd ?? ""}>${shortPath(agent?.cwd ?? "", server?.home)}</dd></div>
            </dl>
            ${
                percent !== null &&
                html`<div class="inspector-meter"><span style=${`width:${percent}%`}></span></div>`
            }
            <button type="button" class="button small ghost" onClick=${() => showContext()}>
                Where the context goes
            </button>
        </section>
        <section class="inspector-section">
            <h3>Context split</h3>
            ${
                meter === null
                    ? html`<p class="muted small">Measuring…</p>`
                    : html`<div class="inspector-split">
                          ${groups.map(
                              (each) => html`<div class="inspector-split-row" key=${each.group}>
                                  <span class="small">${each.label}</span>
                                  <span class="mono small">${formatTokens(each.tokens)}</span>
                                  <span class="inspector-split-bar"><span style=${`width:${meter.tokens ? Math.round((each.tokens / meter.tokens) * 100) : 0}%`}></span></span>
                              </div>`,
                          )}
                      </div>`
            }
        </section>
        <section class="inspector-section">
            <h3>Schedules <span class="hub-count">${view.schedules?.length ?? 0}</span></h3>
            ${
                (view.schedules?.length ?? 0) === 0
                    ? html`<p class="muted small">Nothing is scheduled here.</p>`
                    : html`<div class="inspector-list">
                          ${view.schedules.map(
                              (schedule) => html`<div class="inspector-card" key=${schedule.id}>
                                  <div class="small">${schedule.text}</div>
                              </div>`,
                          )}
                      </div>`
            }
            <button
                type="button"
                class="button small ghost"
                onClick=${() => openSheet({ type: "schedules" })}
            >
                Scheduled messages
            </button>
        </section>
        <section class="inspector-section">
            <h3>People here <span class="hub-count">${people.length || 1}</span></h3>
            <div class="inspector-people">
                ${people.map((person) => html`<span class="chip" key=${person.name}>${person.name}</span>`)}
            </div>
        </section>
    </div>`;
}

function ActivityTab() {
    const { tiles, wanted } = useMemo(() => {
        const list = peekTiles();

        return { tiles: list, wanted: peeksOn() };
    }, [
        store.state.sessions,
        store.state.conversationId,
        store.state.peekSeen,
        store.state.pinned,
        store.state.appearance,
    ]);

    return html`<div class="inspector-tab inspector-activity" data-part="inspector-activity">
        ${
            !wanted
                ? html`<p class="muted small">
                      Peek tiles are off. Turn them on with Alt+P, the top bar's tiles button, or the peeks
                      place.
                  </p>`
                : tiles.length === 0
                  ? html`<p class="muted small">
                        No other session is working, waiting, done since you looked, or pinned.
                    </p>`
                  : html`<${PeekHost} shown=${true} tiles=${tiles} replaced=${false} />`
        }
    </div>`;
}

const TABS = [
    ["agent", "Agent", "agents"],
    ["session", "Session", "inspector"],
    ["files", "Files", "folder"],
    ["browser", "Browser", "globe"],
    ["people", "People", "users"],
    ["activity", "Activity", "tiles"],
];

function InspectorResize({ box }) {
    const start = (event) => {
        if (event.button !== 0) {
            return;
        }

        event.preventDefault();
        const panel = box.current;

        if (!panel) {
            return;
        }

        const rect = panel.getBoundingClientRect();

        dragWidth(event, {
            element: panel,
            property: "width",
            widthAt: (each) => Math.round(Math.min(760, Math.max(300, rect.right - each.clientX))),
            done: (width) =>
                setPrefs({
                    inspector: {
                        ...(prefs().inspector ?? { open: true, tab: "agent", width: 360 }),
                        width,
                    },
                }),
        });
    };

    return html`<div
        class="resize-handle inspector-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize inspector"
        title="Drag to resize"
        onPointerDown=${start}
        onDblClick=${() =>
            setPrefs({
                inspector: {
                    ...(prefs().inspector ?? { open: true, tab: "agent", width: 360 }),
                    width: 360,
                },
            })}
    ></div>`;
}

/**
 * The right-hand inspector: its tabs drive the existing panels and peek tiles, and Agent, Session, and Activity show
 * their own readouts. `panelTab` and `panelNode` are the open panel (at >=1100px, App renders it inside the inspector;
 * narrower, the panel covers the screen on its own).
 */
export function Inspector({ panelTab = null, panelNode = null, overlay = false }) {
    const state = store.state;
    const current = prefs().inspector ?? { open: false, tab: "agent", width: 360 };
    const peeks = peeksOn();
    const people = peopleDocked(state);
    const activePanel =
        panelTab ??
        (state.filesOpen ? "files" : state.browserOpen ? "browser" : people ? "people" : null);
    const customTab =
        current.tab === "activity"
            ? peeks
                ? "activity"
                : "agent"
            : current.tab === "session"
              ? "session"
              : "agent";
    const active = activePanel ?? (customTab === "activity" ? "activity" : customTab);
    const box = useRef(null);
    const wide = active === "files" || active === "browser";

    const pick = (tab) => {
        if (tab === "files") {
            if (state.filesOpen) {
                setFilesOpen(false);
                setInspectorTab("agent");
            } else {
                closeSidePanels();
                setFilesOpen(true);
                setInspectorTab("files");
            }

            return;
        }

        if (tab === "browser") {
            if (state.browserOpen) {
                setBrowserOpen(false);
                setInspectorTab("agent");
            } else {
                closeSidePanels();
                setBrowserOpen(true);
                setInspectorTab("browser");
            }

            return;
        }

        if (tab === "people") {
            if (people) {
                closePeople();
                setInspectorTab("agent");
            } else {
                closeSidePanels();
                openSheet({ type: "chat" });
                setInspectorTab("people");
            }

            return;
        }

        if (tab === "activity") {
            if (!peeks) {
                closeSidePanels();
            }

            togglePeeks();
            setInspectorTab(peeks ? "agent" : "activity");

            return;
        }

        closeSidePanels();
        setInspectorTab(tab);
    };

    const content = panelNode
        ? panelNode
        : active === "activity"
          ? html`<${ActivityTab} />`
          : active === "session"
            ? html`<${SessionTab} />`
            : html`<${AgentTab} />`;

    return html`<aside
        class=${`inspector ${wide ? "wide" : ""} ${overlay ? "overlay" : ""} ${active === "activity" ? "peeks-hosted" : ""}`}
        data-part="inspector"
        data-tab=${active}
        data-state=${wide ? "wide" : "normal"}
        aria-label="Inspector"
        style=${`--inspector-w-current:${Math.min(760, Math.max(300, Number(current.width) || 360))}px`}
        ref=${box}
    >
        <${InspectorResize} box=${box} />
        <header class="inspector-head">
            <div class="inspector-tabs" role="tablist" aria-label="Inspector tabs">
                ${TABS.map(([id, label, icon]) => {
                    const selected = active === id;

                    return html`<button
                        key=${id}
                        type="button"
                        role="tab"
                        class=${`inspector-tab-button ${selected ? "on" : ""}`}
                        data-inspector-tab=${id}
                        aria-selected=${selected}
                        aria-label=${label}
                        title=${label}
                        onClick=${() => pick(id)}
                    >
                        <${Icon} name=${icon} size=${15} />
                        <span>${label}</span>
                    </button>`;
                })}
            </div>
            <button
                type="button"
                class="icon-button inspector-close"
                aria-label="Close inspector"
                title="Close inspector (Alt+I)"
                onClick=${toggleInspector}
            >
                <${Icon} name="close" size=${16} />
            </button>
        </header>
        <div class="inspector-body" data-part="inspector-body">${content}</div>
    </aside>`;
}
