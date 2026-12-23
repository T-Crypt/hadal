/** Mermaid diagrams and inline math render with local browser libraries. */
import type { ExtensionWeb, HadalHost } from "../host.ts";

export default function (_host: HadalHost, web: ExtensionWeb): void {
    web.client("diagrams", { access: "view" });
}
