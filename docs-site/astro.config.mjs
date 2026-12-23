// HADAL's docs: Starlight, on GitHub Pages at https://t-crypt.github.io/hadal/docs/, beside the product site (site/).
// `site` is the origin only: Pages serves the project under /hadal, and `base` below carries that path.
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { satteri } from "@astrojs/markdown-satteri";
import {
    BASE,
    idOf,
    listedVersions,
    pages,
    REPO,
    repoMarkdown,
    SITE_BASE,
    VERSION,
} from "./src/repo-docs.mjs";
import { SIDEBAR } from "./src/sidebar.mjs";
import { writeVersions } from "./scripts/versions.mjs";

const listed = new Set(SIDEBAR.flatMap((group) => group.items.map(([path]) => path)));
const problems = [];

for (const path of pages()) {
    if (!listed.has(path)) {
        problems.push(`${path} is a page, but not in the sidebar (docs-site/src/sidebar.mjs)`);
    }
}

for (const path of listed) {
    if (!existsSync(join(REPO, path))) {
        problems.push(`${path} is in the sidebar, but not in the repository`);
    }
}

if (problems.length > 0) {
    throw new Error(`The sidebar and the pages differ:\n${problems.join("\n")}`);
}

const sidebar = SIDEBAR.map(({ label, collapsed, items }) => ({
    label,
    collapsed: collapsed ?? false,
    items: items.map(([path, text]) => ({ slug: idOf(path), label: text })),
}));

export default defineConfig({
    site: "https://t-crypt.github.io",
    base: BASE,
    trailingSlash: "always",
    devToolbar: { enabled: false },
    markdown: {
        processor: satteri({ mdastPlugins: [repoMarkdown] }),
    },
    vite: {
        // Pages and components get HADAL's version and docs base this way: what they import is bundled, away from
        // the repo, and repo-docs.mjs must not be bundled (its REPO comes from its own source location).
        define: {
            __HADAL_VERSION__: JSON.stringify(VERSION),
            __HADAL_BASE__: JSON.stringify(BASE),
            __HADAL_SITE_BASE__: JSON.stringify(SITE_BASE),
            __HADAL_VERSIONS__: JSON.stringify(listedVersions()),
        },
        server: { fs: { allow: [REPO] } },
    },
    integrations: [
        {
            // Copies of the public types beside the docs, for editors outside a HADAL: /hadal/docs/hadal.d.ts
            // and the legacy /hadal/docs/pocket.d.ts shim. Also writes versions.json, the version menu's first list;
            // the Pages workflow rewrites it after it copies the archived builds in.
            name: "hadal-files",
            hooks: {
                "astro:build:done": ({ dir }) => {
                    for (const [from, to] of [
                        ["hadal.d.ts", "hadal.d.ts"],
                        ["pocket.d.ts", "pocket.d.ts"],
                    ]) {
                        const types = join(REPO, "types", from);

                        if (existsSync(types)) {
                            copyFileSync(types, new URL(to, dir));
                        }
                    }

                    writeVersions(fileURLToPath(dir), VERSION, listedVersions());
                },
            },
        },
        starlight({
            title: "HADAL docs",
            description:
                "How to run HADAL, what it does, and how to extend it: quick start, remote access, the terminal client, the parts and how a message moves through them, and the extension API.",
            // A shared docs link gets the same card as the landing page; a phone gets the right chrome colour.
            head: [
                {
                    tag: "meta",
                    attrs: {
                        property: "og:image",
                        content: "https://t-crypt.github.io/hadal/og.png",
                    },
                },
                {
                    tag: "meta",
                    attrs: {
                        name: "twitter:image",
                        content: "https://t-crypt.github.io/hadal/og.png",
                    },
                },
                {
                    tag: "meta",
                    attrs: {
                        name: "theme-color",
                        content: "#0a1014",
                        media: "(prefers-color-scheme: dark)",
                    },
                },
                {
                    tag: "meta",
                    attrs: {
                        name: "theme-color",
                        content: "#eef1f4",
                        media: "(prefers-color-scheme: light)",
                    },
                },
            ],
            logo: { src: "./public/icon.svg", alt: "" },
            favicon: "/icon.svg",
            social: [
                {
                    icon: "github",
                    label: "GitHub",
                    href: "https://github.com/T-Crypt/hadal",
                },
            ],
            components: {
                Footer: "./src/components/Footer.astro",
                SocialIcons: "./src/components/SocialIcons.astro",
            },
            customCss: ["./src/styles/hadal.css"],
            markdown: { processedDirs: [REPO] },
            expressiveCode: { defaultProps: { wrap: true } },
            sidebar,
            lastUpdated: false,
            pagination: true,
            credits: false,
            disable404Route: true,
        }),
    ],
});
