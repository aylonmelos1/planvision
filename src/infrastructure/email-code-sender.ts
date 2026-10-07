import nodemailer from "nodemailer";

export type EmailCodePurpose = "registration" | "email_update" | "password_reset";

export interface EmailCodeSender {
  isConfigured(): boolean;
  sendCode(input: { to: string; code: string; purpose: EmailCodePurpose }): Promise<void>;
}

export type EmailCodeSenderConfig = {
  apiUrl?: string;
  apiKey?: string;
  from?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  smtpUser?: string;
  smtpPass?: string;
  smtpFromEmail?: string;
  smtpFromName?: string;
};

type EmailCopy = {
  subject: string;
  preheader: string;
  title: string;
  description: string;
  codeLabel: string;
  safetyNote: string;
};

const EMAIL_COPY: Record<EmailCodePurpose, EmailCopy> = {
  registration: {
    subject: "Confirme seu e-mail | PlanVision",
    preheader: "Use seu código para confirmar o endereço de e-mail do cadastro.",
    title: "Confirme seu endereço de e-mail",
    description: "Use o código abaixo para confirmar o endereço de e-mail associado ao seu cadastro no PlanVision.",
    codeLabel: "CÓDIGO DE CONFIRMAÇÃO",
    safetyNote: "Se você não iniciou este cadastro, ignore esta mensagem. Nenhuma conta será ativada sem a confirmação."
  },
  email_update: {
    subject: "Confirme seu novo e-mail | PlanVision",
    preheader: "Confirme a alteração do endereço de e-mail da sua conta.",
    title: "Confirme o novo endereço",
    description: "Use o código abaixo para confirmar a alteração do endereço de e-mail da sua conta PlanVision. A mudança só será concluída depois da confirmação.",
    codeLabel: "CÓDIGO DE CONFIRMAÇÃO",
    safetyNote: "Se você não solicitou a alteração, ignore esta mensagem. O endereço da sua conta não será alterado."
  },
  password_reset: {
    subject: "Redefina sua senha | PlanVision",
    preheader: "Use seu código para continuar a redefinição de senha.",
    title: "Redefina sua senha",
    description: "Use o código abaixo para continuar a redefinição da senha da sua conta PlanVision. O código, por si só, não altera sua senha.",
    codeLabel: "CÓDIGO PARA REDEFINIR A SENHA",
    safetyNote: "Se você não solicitou a redefinição, ignore esta mensagem. Sua senha atual continuará válida."
  }
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character] ?? character);
}

/** Builds the same accessible, self-contained HTML and plain-text email for each transport. */
export function buildEmailCodeMessage(input: { code: string; purpose: EmailCodePurpose }): { subject: string; text: string; html: string } {
  const copy = EMAIL_COPY[input.purpose];
  const safeCode = escapeHtml(input.code);
  const text = [
    `PlanVision · ${copy.title}`,
    "",
    copy.description,
    "",
    `${copy.codeLabel}: ${input.code}`,
    "",
    "Este código expira em 10 minutos.",
    copy.safetyNote,
    "",
    "PlanVision · Quantificação PPCI"
  ].join("\n");
  const html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="x-apple-disable-message-reformatting">
  <title>${escapeHtml(copy.subject)}</title>
  <style>
    @media only screen and (max-width: 620px) {
      .email-shell { width: 100% !important; }
      .email-content { padding: 28px 22px !important; }
      .email-code { font-size: 30px !important; letter-spacing: 8px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:#f2f6f9;color:#17324a;font-family:Arial,Helvetica,sans-serif;-webkit-text-size-adjust:100%;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${escapeHtml(copy.preheader)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:#f2f6f9;border-collapse:collapse;">
    <tr>
      <td align="center" style="padding:36px 16px;">
        <table class="email-shell" role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #d9e4ec;border-radius:16px;border-collapse:separate;overflow:hidden;">
          <tr>
            <td style="height:5px;background:#108779;font-size:0;line-height:0;">&nbsp;</td>
          </tr>
          <tr>
            <td class="email-content" style="padding:34px 42px 38px;">
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;">
                <tr>
                  <td align="center" valign="middle" width="38" height="38" style="width:38px;height:38px;border:1px solid #bfe5df;border-radius:11px;background:#eff9f7;color:#087f73;font-size:19px;font-weight:bold;">⌁</td>
                  <td style="padding-left:11px;color:#17324a;font-size:15px;font-weight:bold;letter-spacing:.2px;">PlanVision<span style="display:block;padding-top:3px;color:#71879b;font-size:9px;font-weight:normal;letter-spacing:1.3px;">QUANTIFICAÇÃO PPCI</span></td>
                </tr>
              </table>
              <p style="margin:34px 0 9px;color:#087f73;font-size:10px;font-weight:bold;letter-spacing:1.7px;">SEGURANÇA DA CONTA</p>
              <h1 style="margin:0;color:#17324a;font-size:27px;line-height:1.25;font-weight:700;">${escapeHtml(copy.title)}</h1>
              <p style="margin:14px 0 24px;color:#526b80;font-size:15px;line-height:1.65;">${escapeHtml(copy.description)}</p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background:#f4f8fa;border:1px solid #e0e9ef;border-radius:12px;border-collapse:separate;">
                <tr>
                  <td align="center" style="padding:19px 16px 20px;">
                    <p style="margin:0 0 9px;color:#71879b;font-size:10px;font-weight:bold;letter-spacing:1.4px;">${escapeHtml(copy.codeLabel)}</p>
                    <p class="email-code" style="margin:0;color:#087f73;font-family:Consolas,'Courier New',monospace;font-size:34px;font-weight:bold;letter-spacing:10px;line-height:1.35;">${safeCode}</p>
                  </td>
                </tr>
              </table>
              <p style="margin:16px 0 0;color:#526b80;font-size:13px;line-height:1.6;"><strong style="color:#17324a;">Este código expira em 10 minutos.</strong></p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;margin-top:23px;border-top:1px solid #e7edf1;border-collapse:collapse;">
                <tr>
                  <td style="padding:18px 0 0;color:#71879b;font-size:12px;line-height:1.6;">${escapeHtml(copy.safetyNote)}</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:17px 24px;background:#f8fafb;border-top:1px solid #e7edf1;color:#8294a3;text-align:center;font-size:11px;line-height:1.6;">PlanVision · Quantificação PPCI<br>Mensagem automática de segurança. Não responda a este e-mail.</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject: copy.subject, text, html };
}

/** Sends one-time codes through a configured email API (Resend compatible request shape). */
export class HttpEmailCodeSender implements EmailCodeSender {
  private readonly apiUrl: string;
  private readonly apiKey?: string;
  private readonly from?: string;

  public constructor(config: EmailCodeSenderConfig) {
    this.apiUrl = config.apiUrl?.trim() || "https://api.resend.com/emails";
    this.apiKey = config.apiKey?.trim() || undefined;
    this.from = config.from?.trim() || undefined;
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey && this.from);
  }

  public async sendCode(input: { to: string; code: string; purpose: EmailCodePurpose }): Promise<void> {
    if (!this.isConfigured()) throw new Error("Email transport is not configured");
    const message = buildEmailCodeMessage(input);
    const response = await fetch(this.apiUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: this.from,
        to: input.to,
        subject: message.subject,
        text: message.text,
        html: message.html
      }),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error("Email provider rejected the message");
  }
}

/** Sends authentication codes through the configured SMTP relay. */
export class SmtpEmailCodeSender implements EmailCodeSender {
  private readonly transport?: ReturnType<typeof nodemailer.createTransport>;
  private readonly fromEmail?: string;
  private readonly fromName: string;

  public constructor(config: EmailCodeSenderConfig) {
    const host = config.smtpHost?.trim();
    const port = config.smtpPort;
    const user = config.smtpUser?.trim();
    const pass = config.smtpPass;
    this.fromEmail = config.smtpFromEmail?.trim() || undefined;
    this.fromName = config.smtpFromName?.trim() || "PlanVision";
    const hasPartialCredentials = Boolean(user) !== Boolean(pass);
    if (host && port && this.fromEmail && !hasPartialCredentials) {
      this.transport = nodemailer.createTransport({
        host,
        port,
        secure: Boolean(config.smtpSecure),
        ...(user && pass ? { auth: { user, pass }, requireTLS: !config.smtpSecure } : {}),
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        tls: { minVersion: "TLSv1.2" },
        disableFileAccess: true,
        disableUrlAccess: true
      });
    }
  }

  public isConfigured(): boolean {
    return Boolean(this.transport && this.fromEmail);
  }

  public async sendCode(input: { to: string; code: string; purpose: EmailCodePurpose }): Promise<void> {
    if (!this.transport || !this.fromEmail) throw new Error("SMTP email transport is not configured");
    const message = buildEmailCodeMessage(input);
    await this.transport.sendMail({
      from: { name: this.fromName, address: this.fromEmail },
      to: input.to,
      subject: message.subject,
      text: message.text,
      html: message.html
    });
  }
}

/** Prefer SMTP when fully configured; retain the API sender as a fallback. */
export function createEmailCodeSender(config: EmailCodeSenderConfig): EmailCodeSender {
  const smtpSender = new SmtpEmailCodeSender(config);
  return smtpSender.isConfigured() ? smtpSender : new HttpEmailCodeSender(config);
}
