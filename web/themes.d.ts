// Types for web/themes.js, whose built-in palettes the accessibility UI test runs axe against.
export type Palette = { name: string; colors: Record<string, string> };

export declare const THEMES: Record<string, Palette>;
