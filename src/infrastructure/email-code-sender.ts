import nodemailer from "nodemailer";

export type EmailCodePurpose = "registration" | "login" | "email_update" | "password_reset";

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

const SUBJECTS: Record<EmailCodePurpose, string> = {
  registration: "Confirme seu e-mail do PlanVision",
  login: "Seu código de acesso ao PlanVision",
  email_update: "Confirme o novo e-mail do PlanVision",
  password_reset: "Redefina sua senha do PlanVision"
};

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
    const purposeText = input.purpose === "registration"
      ? "confirmar seu endereço de e-mail"
      : input.purpose === "email_update"
        ? "confirmar o novo endereço de e-mail"
        : input.purpose === "password_reset"
          ? "redefinir sua senha"
          : "confirmar seu acesso";
    const response = await fetch(this.apiUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: this.from,
        to: input.to,
        subject: SUBJECTS[input.purpose],
        text: `Use este código para ${purposeText} no PlanVision: ${input.code}. Ele expira em 10 minutos. Se você não solicitou este código, ignore esta mensagem.`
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
    const purposeText = input.purpose === "registration"
      ? "confirmar seu endereço de e-mail"
      : input.purpose === "email_update"
        ? "confirmar o novo endereço de e-mail"
        : input.purpose === "password_reset"
          ? "redefinir sua senha"
          : "confirmar seu acesso";
    await this.transport.sendMail({
      from: { name: this.fromName, address: this.fromEmail },
      to: input.to,
      subject: SUBJECTS[input.purpose],
      text: `Seu código para ${purposeText} no PlanVision é ${input.code}. Ele expira em 10 minutos. Se você não solicitou este código, ignore esta mensagem.`,
      html: `<div style="font-family:Arial,sans-serif;color:#18344a;line-height:1.6"><p>Use este código para ${purposeText} no PlanVision:</p><p style="font-size:28px;font-weight:700;letter-spacing:8px;color:#087f73">${input.code}</p><p>O código expira em 10 minutos. Se você não solicitou, ignore esta mensagem.</p></div>`
    });
  }
}

/** Prefer SMTP when fully configured; retain the API sender as a fallback. */
export function createEmailCodeSender(config: EmailCodeSenderConfig): EmailCodeSender {
  const smtpSender = new SmtpEmailCodeSender(config);
  return smtpSender.isConfigured() ? smtpSender : new HttpEmailCodeSender(config);
}
