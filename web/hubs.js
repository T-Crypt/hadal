// The two hubs on the stage: Capabilities (models and engines, routers, extensions, hooks, memory, browser use) and
// Activity (running now, approvals, schedules, spend, reports). Each is a master-detail view: its sections on the
// left, and the open section on the right. Sections reuse the existing sheet bodies through `SheetInline`, so the same
// components still serve phones, the launcher, and slash commands.
import { useState } from "preact/hooks";
import { browserAvailable, setBrowserOpen } from "./browser.js";
import { RouterEditor } from "./routers.js";
import { RunningBoard } from "./running-board.js";
import { AllArtifactsSheet } from "./sheets/all-artifacts.js";
import { ExtensionsSheet } from "./sheets/extensions.js";
import { HooksSheet } from "./sheets/hooks.js";
import { MemorySheet, memoryAvailable } from "./sheets/memory.js";
import { ProvidersSheet } from "./sheets/providers.js";
import { SchedulesSheet } from "./sheets/schedules.js";
import { SpendSheet } from "./sheets/spend.js";
import { navigate, openSheet, store } from "./store.js";
import { html, Icon, SheetInline, shortPath, timeAgo } from "./ui.js";

/** Open a hub in the stage. One place at a time: boards, the router editor, and a page close. */
export function openHub(which) {
    if (which !== "capabilities" && which !== "activity") {
        return;
    }

    store.set({
        hub: which,
        // Running now is the first Activity section, and the board its own data and keys live on.
        board: which === "activity" ? "running" : false,
        boardAgents: null,
        routersOpen: false,
        page: null,
        sheet: null,
        drawer: false,
        launcher: false,
        navigatorOpen: false,
    });
}

/** Close the open hub (and Running now, when Activity was showing it). */
export function closeHub() {
    store.set((state) => ({
        hub: null,
        ...(state.board === "running" ? { board: false, boardAgents: null } : {}),
    }));
}

/** Open `which`, or close it when it already shows. */
export function toggleHub(which) {
    if (store.state.hub === which) {
        closeHub();
    } else {
        openHub(which);
    }
}

/** The stage: `CapabilitiesHub` or `ActivityHub`, by `store.state.hub`. */
export function HubStage() {
    const hub = store.state.hub;

    if (hub === "capabilities") {
        return html`<${CapabilitiesHub} />`;
    }

    if (hub === "activity") {
        return html`<${ActivityHub} />`;
    }

    return null;
}

/** A hub's frame: a head with its title and close button, the sections, and the open section's body. */
function HubFrame({ id, title, sub, sections, section, onSection, children }) {
    return html`<section class=${`hub hub-${id}`} data-part="hub" data-hub=${id} aria-label=${title}>
        <header class="hub-head">
            <div class="hub-title">
                <h2>${title}</h2>
                ${sub && html`<div class="hub-sub">${sub}</div>`}
            </div>
            <button
                type="button"
                class="icon-button hub-close"
                aria-label=${`Close ${title}`}
                title="Back to what was open (Esc)"
                onClick=${closeHub}
            >
                <${Icon} name="close" />
            </button>
        </header>
        <div class="hub-body">
            <nav class="hub-nav" aria-label=${`${title} sections`}>
                ${sections.map(
                    (each) => html`<button
                        key=${each.id}
                        type="button"
                        class=${`hub-section ${section === each.id ? "on" : ""}`}
                        data-part="hub-section"
                        data-section=${each.id}
                        aria-current=${section === each.id ? "page" : undefined}
                        onClick=${() => onSection(each.id)}
                    >
                        <${Icon} name=${each.icon} size=${16} />
                        <span class="hub-section-name">${each.label}</span>
                        ${each.count !== undefined && each.count > 0 && html`<span class="hub-count">${each.count}</span>`}
                    </button>`,
                )}
            </nav>
            <div class="hub-detail" data-part="hub-detail">
                <${SheetInline.Provider} value=${true}>${children}</${SheetInline.Provider}>
            </div>
        </div>
    </section>`;
}

const CAPABILITIES = [
    { id: "models", label: "Models and engines", icon: "sparkle" },
    { id: "routers", label: "Routers", icon: "route" },
    { id: "extensions", label: "Extensions", icon: "grid" },
    { id: "hooks", label: "Hooks", icon: "pulse" },
    { id: "memory", label: "Memory", icon: "pin" },
    { id: "browser", label: "Browser use", icon: "globe" },
];

/** The model the next new session starts with, and the way to change it. */
function DefaultModel() {
    const chosen = store.state.server?.defaultModel ?? null;
    const name = chosen?.modelId ?? "First chosen per session";

    return html`<section class="hub-card" data-part="hub-default-model">
        <div class="hub-card-main">
            <div class="label">Default model for new sessions</div>
            <div class="hub-card-value">${name}</div>
            <div class="muted small">
                New sessions start with it; each session can still pick another model.
            </div>
        </div>
        <button
            type="button"
            class="button"
            onClick=${() => openSheet({ type: "model", id: "default", forDefault: true })}
        >
            Choose default
        </button>
    </section>`;
}

function BrowserUse() {
    const { view, server, conversationId } = store.state;
    const available = browserAvailable();
    const on = view.browserUse === true;

    return html`<section class="hub-panel" data-part="hub-browser-use">
        <h3>Browser use</h3>
        <p class="muted small">
            HADAL opens pages in a real Chromium on this machine, reads them, and can click, type, and take
            screenshots. Each session switches browser use on for itself from its message box; HADAL asks
            before new sites, sign-ins, forms, and scripts.
        </p>
        ${
            !available
                ? html`<p class="muted">
                      The Browser extension is off. Turn it on under Extensions to let HADAL browse.
                  </p>`
                : html`<dl class="hub-facts">
                      <div><dt>Browser</dt><dd>${server?.browser?.available ? "ready" : "starts on first use"}</dd></div>
                      ${
                          conversationId !== null &&
                          html`<div><dt>This session</dt><dd>${on ? "on" : "off"}</dd></div>`
                      }
                  </dl>
                  ${
                      conversationId !== null &&
                      html`<div class="hub-actions">
                          <button
                              type="button"
                              class="button"
                              onClick=${() => {
                                  setBrowserOpen(true);
                                  closeHub();
                              }}
                          >
                              Open the browser panel
                          </button>
                      </div>`
                  }`
        }
    </section>`;
}

/** Capabilities: what HADAL can run and reach, one section at a time. */
export function CapabilitiesHub() {
    const [section, setSection] = useState("models");
    const { conversationId } = store.state;

    const body = {
        models: html`<div class="hub-stack">
            <${DefaultModel} />
            <${ProvidersSheet} />
        </div>`,
        routers: html`<${RouterEditor} embedded=${true} onClose=${() => setSection("models")} />`,
        extensions: html`<${ExtensionsSheet} />`,
        hooks: html`<${HooksSheet} />`,
        memory: memoryAvailable(conversationId)
            ? html`<${MemorySheet} />`
            : html`<section class="hub-panel" data-part="hub-memory">
                      <h3>Memory</h3>
                      <p class="muted small">
                          Short lessons HADAL keeps across sessions. Open a session to see its project's
                          lessons, or ask HADAL to remember one with /remember.
                      </p>
                  </section>`,
        browser: html`<${BrowserUse} />`,
    }[section];

    return html`<${HubFrame}
        id="capabilities"
        title="Capabilities"
        sub="Models, engines, extensions, and the tools HADAL can use"
        sections=${CAPABILITIES}
        section=${section}
        onSection=${setSection}
    >
        ${body}
    </${HubFrame}>`;
}

const ACTIVITY = [
    { id: "running", label: "Running now", icon: "pulse" },
    { id: "approvals", label: "Approvals", icon: "shield" },
    { id: "schedules", label: "Schedules", icon: "clock" },
    { id: "spend", label: "Spend", icon: "sparkle" },
    { id: "reports", label: "Reports", icon: "artifact" },
];

/** What needs the owner across every environment: approvals, failed runs, and failed subagents. */
function Approvals() {
    const { sessions, server } = store.state;
    const waiting = sessions.filter(
        (session) =>
            !session.archived &&
            (session.waiting ||
                session.approval ||
                session.failed ||
                (session.subagents?.failed ?? 0) > (session.subagents?.dealt ?? 0)),
    );

    if (waiting.length === 0) {
        return html`<p class="muted">Nothing waits for you.</p>`;
    }

    return html`<div class="hub-list" data-part="hub-approvals">
        ${waiting.map(
            (session) => html`<button
                key=${session.id}
                type="button"
                class="hub-row"
                onClick=${() => navigate(session.id)}
            >
                <span class=${`hub-row-mark ${session.waiting || session.approval ? "waiting" : "failed"}`} aria-hidden="true"></span>
                <span class="hub-row-main">
                    <span class="hub-row-title">${session.title ?? "New session"}</span>
                    <span class="muted small">
                        ${
                            session.approval
                                ? `${session.approval.tool} waits for approval: ${session.approval.subject}`
                                : session.waiting
                                  ? `Waits for approval${session.cwd ? ` in ${shortPath(session.cwd, server?.home)}` : ""}`
                                  : session.failed
                                    ? "Its last run failed"
                                    : `${session.subagents.failed} failed subagent${session.subagents.failed === 1 ? "" : "s"}`
                        }
                    </span>
                </span>
                <span class="muted small mono">${timeAgo(session.updatedAt)}</span>
            </button>`,
        )}
    </div>`;
}

function Schedules() {
    const { conversationId, view } = store.state;

    if (conversationId === null || !view.conversation) {
        return html`<p class="muted small">
            Open a session to see its scheduled messages, or ask HADAL in a session with /schedule.
        </p>`;
    }

    return html`<${SchedulesSheet} />`;
}

/** Activity: what runs now, what waits, what is scheduled, what it costs, and the reports made. */
export function ActivityHub() {
    const [section, setSectionState] = useState("running");
    const { sessions } = store.state;
    const busy = sessions.filter((session) => session.busy || session.background > 0).length;
    const waiting = sessions.filter(
        (session) =>
            !session.archived &&
            (session.waiting ||
                session.approval ||
                session.failed ||
                (session.subagents?.failed ?? 0) > (session.subagents?.dealt ?? 0)),
    ).length;

    const setSection = (next) => {
        setSectionState(next);
        store.set((state) => ({
            board: next === "running" ? "running" : false,
            boardAgents: next === "running" ? state.boardAgents : null,
        }));
    };

    // Landing on Activity shows Running now: the board fetches and keeps its keys.
    const sections = ACTIVITY.map((each) => ({
        ...each,
        count: each.id === "running" ? busy : each.id === "approvals" ? waiting : undefined,
    }));
    const body = {
        running: html`<${RunningBoard} />`,
        approvals: html`<${Approvals} />`,
        schedules: html`<${Schedules} />`,
        spend: html`<${SpendSheet} />`,
        reports: html`<${AllArtifactsSheet} />`,
    }[section];

    return html`<${HubFrame}
        id="activity"
        title="Activity"
        sub="What runs now, what waits for you, and what it costs"
        sections=${sections}
        section=${section}
        onSection=${setSection}
    >
        ${body}
    </${HubFrame}>`;
}
