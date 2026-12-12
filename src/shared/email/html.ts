export const email_palette = {
    frame: "#121316",
    canvas: "#f3f2ee",
    surface: "#fbfbf9",
    text: "#121316",
    muted: "#5b5d63",
    line: "#e4e3de",
    accent: "#1f5fd1",
    accentSoft: "#74aaff",
    pillBg: "#e8f0fe",
} as const;

export const email_font =
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

export const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
