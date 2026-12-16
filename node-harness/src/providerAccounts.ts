import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getModelRuntime } from "./agent/modelCatalog.js";

type Runtime = Pick<ModelRuntime, "login" | "logout" | "listCredentials" | "checkAuth">;
type Flow = {
  id: string;
  controller: AbortController;
  url?: string;
  submit?: (input: string) => void;
  result?: string;
};

// Use only built-in providers. Never pass account inputs to extensions.
export class ProviderAccounts {
  private flow?: Flow;
  private writing = false;

  constructor(private readonly create: () => Promise<Runtime> = getModelRuntime) {}

  close() {
    this.flow?.controller.abort();
  }

  async handle(input: unknown) {
    try {
      return await this.dispatch(input as Record<string, unknown>);
    } catch {
      // SDK exceptions can contain secrets or provider responses.
      return { state: "failed" };
    }
  }

  private async dispatch({ action, provider, value, id }: Record<string, unknown>) {
    if (action === "providers") {
      const runtime = await this.create();
      const stored = await runtime.listCredentials();
      const status = async (name: string) => ({
        configured: !!await runtime.checkAuth(name),
        stored: stored.some(c => c.providerId === name),
      });
      return { state: "ready", codex: await status("openai-codex"), router: await status("openrouter") };
    }
    if (action === "status" || action === "cancel" || action === "callback") {
      const flow = this.flow;
      if (!flow || flow.id !== id) return { state: "expired" };
      if (action === "cancel") flow.controller.abort();
      if (action === "callback" && flow.submit && typeof value === "string") {
        const redirect = new URL(value.trim());
        if (redirect.origin !== "http://localhost:1455" || redirect.pathname !== "/auth/callback"
          || !redirect.searchParams.get("state") || !redirect.searchParams.get("code")) return { state: "invalid" };
        flow.submit(redirect.href);
        delete flow.submit;
      }
      return { state: flow.result ?? "pending", url: flow.url, manual: !!flow.submit };
    }
    if (this.writing) return { state: "busy" };
    if (action === "login" && typeof id === "string" && /^[a-f0-9]{32}$/.test(id)) {
      const flow = { id, controller: new AbortController() };
      this.flow = flow;
      this.writing = true;
      void this.login(flow);
      return { state: "pending" };
    }
    this.writing = true;
    try {
      if (action === "logout" && (provider === "openai-codex" || provider === "openrouter")) {
        await (await this.create()).logout(provider);
      } else if (action === "key" && typeof value === "string" && /^[A-Za-z0-9._-]{1,512}$/.test(value.trim())) {
        await (await this.create()).login("openrouter", "api_key", {
          notify() {},
          async prompt(p) {
            if (p.type !== "secret") throw new Error();
            return value.trim();
          },
        });
      } else return { state: "invalid" };
      return { state: "done" };
    } finally {
      this.writing = false;
    }
  }

  private async login(flow: Flow) {
    const { signal } = flow.controller;
    const timeout = setTimeout(() => flow.controller.abort(), 300_000);
    try {
      const runtime = await this.create();
      signal.throwIfAborted();
      await runtime.login("openai-codex", "oauth", {
        signal,
        notify(event) {
          if (event.type === "auth_url") {
            if (new URL(event.url).origin !== "https://auth.openai.com") throw new Error();
            flow.url = event.url;
          }
        },
        async prompt(p) {
          if (p.type === "select" && p.options.some(o => o.id === "browser")) return "browser";
          if (p.type !== "manual_code") throw new Error();
          const stop = p.signal ? AbortSignal.any([signal, p.signal]) : signal;
          stop.throwIfAborted();
          return new Promise<string>((resolve, reject) => {
            flow.submit = resolve;
            stop.addEventListener("abort", () => { delete flow.submit; reject(new Error()); }, { once: true });
          });
        },
      });
      flow.result = "done";
    } catch {
      flow.result = signal.aborted ? "cancelled" : "failed";
    } finally {
      clearTimeout(timeout);
      delete flow.url;
      delete flow.submit;
      this.writing = false;
    }
  }
}
