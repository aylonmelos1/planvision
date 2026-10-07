import { describe, expect, it } from "vitest";
import { buildEmailCodeMessage, type EmailCodePurpose } from "../src/infrastructure/email-code-sender";

describe("template de e-mail de autenticação", () => {
  it.each([
    ["registration", "Confirme seu endereço de e-mail", "cadastro"],
    ["email_update", "Confirme o novo endereço", "alteração do endereço"],
    ["password_reset", "Redefina sua senha", "redefinição da senha"]
  ] as const satisfies ReadonlyArray<readonly [EmailCodePurpose, string, string]>)
  ("gera conteúdo específico para %s", (purpose, title, plainTextContext) => {
    const message = buildEmailCodeMessage({ purpose, code: "123456" });

    expect(message.subject).toContain("PlanVision");
    expect(message.html).toContain(title);
    expect(message.html).toContain("width:100%;max-width:600px");
    expect(message.html).toContain("Este código expira em 10 minutos.");
    expect(message.html).toContain("Se você não");
    expect(message.html).toContain("123456");
    expect(message.text).toContain(plainTextContext);
    expect(message.text).toContain("123456");
    expect(message.text).toContain("expira em 10 minutos");
  });

  it("escapa conteúdo dinâmico no HTML e mantém o fallback em texto puro", () => {
    const message = buildEmailCodeMessage({
      purpose: "registration",
      code: "<img src=x onerror=alert(1)>"
    });

    expect(message.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(message.html).not.toContain("<img src=x");
    expect(message.text).toContain("<img src=x onerror=alert(1)>");
  });
});
