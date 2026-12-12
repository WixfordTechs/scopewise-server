export interface RenderedEmail {
    readonly subject: string;
    readonly html: string;
    readonly text: string;
}

const palette = {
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

const font = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

export const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

interface Layout {
    readonly preheader: string;
    readonly heading: string;
    readonly paragraphs: readonly string[];
    readonly pill?: string;
    readonly buttonLabel: string;
    readonly link: string;
    readonly note: string;
}

const layout = (content: Layout): string => {
    const paragraphs = content.paragraphs
        .map(
            (p) =>
                `<p style="margin:0 0 16px;font-size:16px;line-height:26px;color:${palette.text};">${p}</p>`,
        )
        .join("");
    const pill = content.pill
        ? `<p style="margin:0 0 24px;"><span style="display:inline-block;padding:6px 12px;border-radius:999px;background:${palette.pillBg};color:${palette.accent};font-size:13px;font-weight:600;letter-spacing:0.02em;">${content.pill}</span></p>`
        : "";
    const link = escapeHtml(content.link);

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(content.heading)}</title>
</head>
<body style="margin:0;padding:0;background:${palette.canvas};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(content.preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:${palette.canvas};">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;font-family:${font};">
<tr><td style="background:${palette.frame};border-radius:12px 12px 0 0;padding:24px 32px;">
<span style="font-size:20px;font-weight:700;letter-spacing:-0.01em;color:#f2f1ee;">ScopeWise</span>
<span style="font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:${palette.accentSoft};padding-left:10px;">Staff console</span>
</td></tr>
<tr><td style="background:${palette.surface};padding:36px 32px 32px;border-left:1px solid ${palette.line};border-right:1px solid ${palette.line};">
<h1 style="margin:0 0 20px;font-size:24px;line-height:32px;font-weight:700;letter-spacing:-0.01em;color:${palette.text};">${escapeHtml(content.heading)}</h1>
${paragraphs}
${pill}
<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td style="border-radius:8px;background:${palette.accent};">
<a href="${link}" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(content.buttonLabel)}</a>
</td></tr></table>
<p style="margin:20px 0 0;font-size:14px;line-height:22px;color:${palette.muted};">${escapeHtml(content.note)}</p>
</td></tr>
<tr><td style="background:${palette.surface};padding:0 32px 32px;border-left:1px solid ${palette.line};border-right:1px solid ${palette.line};">
<hr style="border:0;border-top:1px solid ${palette.line};margin:0 0 20px;">
<p style="margin:0 0 6px;font-size:13px;line-height:20px;color:${palette.muted};">Button not working? Copy and paste this link into your browser:</p>
<p style="margin:0;font-size:13px;line-height:20px;word-break:break-all;"><a href="${link}" style="color:${palette.accent};text-decoration:underline;">${link}</a></p>
</td></tr>
<tr><td style="background:${palette.canvas};border:1px solid ${palette.line};border-top:0;border-radius:0 0 12px 12px;padding:20px 32px;">
<p style="margin:0;font-size:12px;line-height:18px;color:${palette.muted};">This message was sent by ScopeWise because of activity on the staff console. If you were not expecting it, you can safely ignore this email. Never share this link with anyone.</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
};

export interface InviteEmailInput {
    readonly roleLabel: string;
    readonly link: string;
    readonly expiresInHours: number;
    readonly invitedBy?: string;
}

export const renderInviteEmail = (input: InviteEmailInput): RenderedEmail => {
    const inviter = input.invitedBy ? escapeHtml(input.invitedBy) : "A ScopeWise administrator";
    const subject = "You're invited to the ScopeWise staff console";
    const html = layout({
        preheader: `${input.invitedBy ?? "An administrator"} invited you to join ScopeWise as ${input.roleLabel}.`,
        heading: "You're invited to ScopeWise",
        paragraphs: [
            `${inviter} has invited you to join the ScopeWise staff console.`,
            "Accept the invitation to choose your name and password. You can sign in right after.",
        ],
        pill: `Your role: ${escapeHtml(input.roleLabel)}`,
        buttonLabel: "Accept invitation",
        link: input.link,
        note: `This invitation expires in ${input.expiresInHours} hours and can be used once.`,
    });
    const text = [
        subject,
        "",
        `${input.invitedBy ?? "A ScopeWise administrator"} has invited you to join the ScopeWise staff console as ${input.roleLabel}.`,
        "",
        "Accept the invitation and choose your password:",
        input.link,
        "",
        `This link expires in ${input.expiresInHours} hours and can be used once.`,
        "If you were not expecting this email, you can ignore it.",
    ].join("\n");
    return { subject, html, text };
};

export interface PasswordResetEmailInput {
    readonly link: string;
    readonly expiresInMinutes: number;
}

export const renderPasswordResetEmail = (input: PasswordResetEmailInput): RenderedEmail => {
    const subject = "Reset your ScopeWise password";
    const html = layout({
        preheader: "Use this link to choose a new password for your ScopeWise staff account.",
        heading: "Reset your password",
        paragraphs: [
            "We received a request to reset the password for your ScopeWise staff account.",
            "Choose a new password using the button below. All your active sessions will be signed out once you do.",
        ],
        buttonLabel: "Choose a new password",
        link: input.link,
        note: `This link expires in ${input.expiresInMinutes} minutes and can be used once. If you did not request this, you can ignore this email and your password will stay the same.`,
    });
    const text = [
        subject,
        "",
        "We received a request to reset the password for your ScopeWise staff account.",
        "",
        "Choose a new password:",
        input.link,
        "",
        `This link expires in ${input.expiresInMinutes} minutes and can be used once.`,
        "If you did not request this, ignore this email; your password will stay the same.",
    ].join("\n");
    return { subject, html, text };
};
