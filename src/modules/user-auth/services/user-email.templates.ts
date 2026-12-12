import { email_font as font, email_palette as palette, escapeHtml } from "@shared/email/html.js";

export interface RenderedEmail {
    readonly subject: string;
    readonly html: string;
    readonly text: string;
}

const frame = (
    heading: string,
    preheader: string,
    body: string,
    note: string,
): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:0;background:${palette.canvas};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:${palette.canvas};">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;font-family:${font};">
<tr><td style="background:${palette.frame};border-radius:12px 12px 0 0;padding:24px 32px;">
<span style="font-size:20px;font-weight:700;letter-spacing:-0.01em;color:#f2f1ee;">ScopeWise</span>
</td></tr>
<tr><td style="background:${palette.surface};padding:36px 32px;border:1px solid ${palette.line};border-top:0;border-radius:0 0 12px 12px;">
<h1 style="margin:0 0 20px;font-size:24px;line-height:32px;font-weight:700;color:${palette.text};">${escapeHtml(heading)}</h1>
${body}
<p style="margin:20px 0 0;font-size:14px;line-height:22px;color:${palette.muted};">${escapeHtml(note)}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

const paragraph = (text: string): string =>
    `<p style="margin:0 0 16px;font-size:16px;line-height:26px;color:${palette.text};">${escapeHtml(text)}</p>`;

export const renderVerificationCodeEmail = (input: {
    readonly name: string;
    readonly code: string;
    readonly expiresInMinutes: number;
}): RenderedEmail => {
    const subject = `${input.code} is your ScopeWise verification code`;
    const note = `The code expires in ${input.expiresInMinutes} minutes. If you did not create a ScopeWise account, ignore this email.`;
    const html = frame(
        "Verify your email",
        `Your ScopeWise code is ${input.code}.`,
        `${paragraph(`Hi ${input.name}, enter this code to finish creating your account.`)}<p style="margin:0 0 8px;font-size:36px;line-height:44px;font-weight:700;letter-spacing:0.3em;font-family:'Courier New',monospace;color:${palette.accent};">${escapeHtml(input.code)}</p>`,
        note,
    );
    const text = [
        `Hi ${input.name},`,
        "",
        `Your ScopeWise verification code is ${input.code}.`,
        "",
        note,
    ].join("\n");
    return { subject, html, text };
};

export const renderAlreadyRegisteredEmail = (input: { readonly name: string }): RenderedEmail => {
    const subject = "You already have a ScopeWise account";
    const note =
        "If this was not you, you can ignore this email. Nothing about your account has changed.";
    const html = frame(
        "You already have an account",
        "Someone tried to sign up with this email.",
        paragraph(
            `Hi ${input.name}, someone tried to create a ScopeWise account with this email address, but you already have one. Sign in, or use Forgot password if you do not remember it.`,
        ),
        note,
    );
    const text = [
        `Hi ${input.name},`,
        "",
        "Someone tried to create a ScopeWise account with this email address, but you already have one. Sign in, or use Forgot password if you do not remember it.",
        "",
        note,
    ].join("\n");
    return { subject, html, text };
};

export const renderPasswordResetEmail = (input: {
    readonly name: string;
    readonly link: string;
    readonly expiresInMinutes: number;
}): RenderedEmail => {
    const subject = "Reset your ScopeWise password";
    const link = escapeHtml(input.link);
    const note = `This link expires in ${input.expiresInMinutes} minutes and can be used once. If you did not ask for this, ignore this email and your password stays the same.`;
    const html = frame(
        "Choose a new password",
        "Use this link to set a new ScopeWise password.",
        `${paragraph(`Hi ${input.name}, use the button below to choose a new password. You will be signed out everywhere once you do.`)}<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td style="border-radius:8px;background:${palette.accent};"><a href="${link}" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">Choose a new password</a></td></tr></table><p style="margin:20px 0 0;font-size:13px;line-height:20px;word-break:break-all;color:${palette.muted};">${link}</p>`,
        note,
    );
    const text = [`Hi ${input.name},`, "", "Choose a new password:", input.link, "", note].join(
        "\n",
    );
    return { subject, html, text };
};

export const renderGoogleActivatedEmail = (input: { readonly name: string }): RenderedEmail => {
    const subject = "Your ScopeWise account is active";
    const note =
        "If this was not you, use Forgot password right away to set a new password, then check your Google account security.";
    const html = frame(
        "Your account is active",
        "Google confirmed your email, so your account is now active.",
        paragraph(
            `Hi ${input.name}, your ScopeWise account was activated with Google. An unfinished sign-up with this email had a password; it has been removed. You can keep signing in with Google, or set a new password with Forgot password.`,
        ),
        note,
    );
    const text = [
        `Hi ${input.name},`,
        "",
        "Your ScopeWise account was activated with Google. An unfinished sign-up with this email had a password; it has been removed. You can keep signing in with Google, or set a new password with Forgot password.",
        "",
        note,
    ].join("\n");
    return { subject, html, text };
};

const button = (link: string, label: string): string =>
    `<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td style="border-radius:8px;background:${palette.accent};"><a href="${escapeHtml(link)}" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(label)}</a></td></tr></table><p style="margin:20px 0 0;font-size:13px;line-height:20px;word-break:break-all;color:${palette.muted};">${escapeHtml(link)}</p>`;

export const renderDeletionScheduledEmail = (input: {
    readonly name: string;
    readonly date: string;
}): RenderedEmail => {
    const subject = "Your ScopeWise account will be deleted";
    const note =
        "If you did not ask for this, sign in now to cancel it, and change your password with Forgot password.";
    const message = `Hi ${input.name}, you asked us to delete your ScopeWise account. It will be erased on ${input.date}. Signing in before then cancels the deletion.`;
    const html = frame(
        "Account deletion scheduled",
        "Sign in before the date to keep your account.",
        paragraph(message),
        note,
    );
    return { subject, html, text: [message, "", note].join("\n") };
};

export const renderAccountErasedEmail = (input: { readonly name: string }): RenderedEmail => {
    const subject = "Your ScopeWise account was deleted";
    const note = "This is the last email we will send to this address.";
    const message = `Hi ${input.name}, as you asked, your ScopeWise account and personal details have been erased.`;
    const html = frame(
        "Your account was deleted",
        "Your personal details have been erased.",
        paragraph(message),
        note,
    );
    return { subject, html, text: [message, "", note].join("\n") };
};

export const renderDataExportEmail = (input: {
    readonly name: string;
    readonly link: string;
    readonly expiresInHours: number;
}): RenderedEmail => {
    const subject = "Your ScopeWise data download";
    const note = `The link works once, for ${input.expiresInHours} hours, and only while you are signed in. If you did not ask for it, ignore this email.`;
    const message = `Hi ${input.name}, your data is ready. Use the button below while signed in to download it.`;
    const html = frame(
        "Your data is ready",
        "Download a copy of your ScopeWise data.",
        `${paragraph(message)}${button(input.link, "Download my data")}`,
        note,
    );
    return { subject, html, text: [message, "", input.link, "", note].join("\n") };
};
