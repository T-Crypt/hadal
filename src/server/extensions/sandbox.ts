/**
 * Sandbox mode runs local shell and codemode commands in bubblewrap on Linux: read-only, workspace-write (the default),
 * or full access. Restricted modes turn the network off by default and warn where bubblewrap is missing. Turning this
 * module off gives the previous behavior, as before the sandbox existed.
 */
import { defineExtension } from "@earendil-works/pi-durable";
import type { ExtensionWeb, PocketHost } from "../host.ts";

export default function createSandbox(host: PocketHost, web: ExtensionWeb) {
    const sandbox = host.sandbox;

    if (sandbox === undefined) {
        return defineExtension({ name: "pocket-sandbox" });
    }

    web.settings([
        {
            name: "mode",
            label: "Mode",
            description:
                "Read-only: commands read any file and change nothing. Workspace-write (default): the session folder and a private temp are writable, the rest is read-only. Full access: no bubblewrap, network allowed. Restricted modes turn the network off unless Allow network is on.",
            type: "choice",
            default: "workspace-write",
            choices: [
                { value: "read-only", label: "Read-only" },
                { value: "workspace-write", label: "Workspace-write (default)" },
                { value: "full-access", label: "Full access" },
            ],
        },
        {
            name: "network",
            label: "Allow network in restricted modes",
            description:
                "When on, read-only and workspace-write commands keep their filesystem limits but may use the network. Off by default. Full access always allows the network.",
            type: "boolean",
            default: false,
        },
    ]);

    let stop: (() => void) | undefined;

    const apply = () => {
        stop = sandbox.set({
            mode: web.setting("mode"),
            network: web.setting("network"),
        });
    };

    apply();
    web.onDispose(web.onSettings(apply));
    web.onDispose(() => {
        stop?.();
        stop = undefined;
    });

    return defineExtension({ name: "pocket-sandbox" });
}
