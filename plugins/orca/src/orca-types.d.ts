declare module "orca/worker" {
  export interface PluginWorkerContext {
    storage: {
      get(key: string): Promise<unknown>;
      set(key: string, value: unknown): Promise<void>;
      delete?(key: string): Promise<void>;
    };
    settings: {
      getAll(): Record<string, unknown>;
      get?(key: string): unknown;
      onDidChange?(listener: (settings: Record<string, unknown>) => void): () => void;
    };
    commands?: {
      register(id: string, handler: (...args: unknown[]) => unknown): () => void;
      execute?(id: string, ...args: unknown[]): Promise<unknown>;
    };
    statusBar?: {
      update(id: string, item: { text: string; tooltip?: string; tone?: string; icon?: string; command?: string }): void;
    };
    panel?: {
      postMessage(message: unknown): void;
      onDidReceiveMessage(listener: (message: unknown) => void): () => void;
      open?(): void;
    };
    onDidDispose?(listener: () => void): void;
    log?(message: string): void;
  }
  export function activate(ctx: PluginWorkerContext): void | Promise<void>;
}

declare module "orca/panel" {
  export interface PluginPanelAPI {
    postMessage(message: unknown): void;
    onMessage(listener: (message: unknown) => void): () => void;
    openExternal?(url: string): void;
  }
  export const api: PluginPanelAPI;
}
