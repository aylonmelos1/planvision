import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const authScript = readFileSync(path.join(process.cwd(), "public/auth.js"), "utf8");
const nextRedirectStorageKey = "planvision-auth-next-redirect";

function runLoginPage(
  address: string,
  authenticated: boolean,
  initialStorage: Record<string, string> = {}
) {
  const url = new URL(address);
  const storage = new Map(Object.entries(initialStorage));
  const notice = {
    textContent: "",
    hidden: true,
    dataset: {} as Record<string, string>,
    classList: { toggle: vi.fn() }
  };
  const form = { addEventListener: vi.fn() };
  const location = {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    origin: url.origin,
    replace: vi.fn()
  };
  const history = { state: { retained: true }, replaceState: vi.fn() };
  const document = {
    body: { dataset: { page: "login" } },
    querySelectorAll: () => [],
    getElementById: (id: string) => id === "login-form" ? form : id === "auth-notice" ? notice : null
  };
  const sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); }
  };

  vm.runInNewContext(authScript, {
    document,
    window: { location, history },
    URL,
    URLSearchParams,
    sessionStorage,
    fetch: vi.fn(async () => ({ ok: true, json: async () => ({ authenticated }) }))
  });

  return { location, history, notice, storage };
}

describe("redirecionamento de autenticação", () => {
  it("remove next da barra de endereço sem perder o destino capturado", async () => {
    const state = runLoginPage("http://127.0.0.1:3000/login?next=%2Fsettings.html&idioma=pt#ajuda", false);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(state.history.replaceState).toHaveBeenCalledWith(state.history.state, "", "/login?idioma=pt#ajuda");
    expect(state.location.replace).not.toHaveBeenCalled();
  });

  it("interrompe o redirecionamento automático quando o mesmo next volta ao login", async () => {
    const marker = JSON.stringify({ destination: "/settings.html", at: Date.now() });
    const state = runLoginPage(
      "http://127.0.0.1:3000/login?next=%2Fsettings.html",
      true,
      { [nextRedirectStorageKey]: marker }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(state.location.replace).not.toHaveBeenCalled();
    expect(state.notice.hidden).toBe(false);
    expect(state.notice.textContent).toContain("evitar um ciclo");
  });

  it("navega uma vez ao destino quando a sessão já está autenticada", async () => {
    const state = runLoginPage("http://127.0.0.1:3000/login?next=%2Fsettings.html", true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(state.location.replace).toHaveBeenCalledWith("/settings.html");
    expect(JSON.parse(state.storage.get(nextRedirectStorageKey) || "null")).toMatchObject({ destination: "/settings.html" });
  });
});
