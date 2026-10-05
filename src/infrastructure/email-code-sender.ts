export type EmailCodePurpose = "registration" | "login" | "email_update";

export interface EmailCodeSender {
  isConfigured(): boolean;
  sendCode(input: { to: string; code: string; purpose: EmailCodePurpose }): Promise<void>;
}

export type EmailCodeSenderConfig = {
  apiUrl?: string;
  apiKey?: string;
  from?: string;
};

const SUBJECTS: Record<EmailCodePurpose, string> = {
  registration: "Confirme seu e-mail do PlanVision",
  login: "Seu código de acesso ao PlanVision",
  email_update: "Confirme o novo e-mail do PlanVision"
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
    const response = await fetch(this.apiUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: this.from,
        to: input.to,
        subject: SUBJECTS[input.purpose],
        text: `Seu código de verificação do PlanVision é ${input.code}. Ele expira em 10 minutos. Se você não solicitou este código, ignore esta mensagem.`
      }),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error("Email provider rejected the message");
  }
}
