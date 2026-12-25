import assert from 'node:assert/strict'
import { test } from 'node:test'

export { assert, test }

export interface MockHostOptions {
  capabilities?: string[]
  settings?: Record<string, unknown>
  storage?: Record<string, unknown>
}

export interface MockHost {
  data(): {
    storage: Record<string, unknown>
    settings: Record<string, unknown>
    statusBar: unknown[]
    commands: string[]
    events: Array<{ name: string; payload: unknown }>
  }
  api: Record<string, unknown>
}

export function mockHost(opts: MockHostOptions = {}): MockHost {
  const storageMap: Record<string, unknown> = { ...(opts.storage ?? {}) }
  const settingsMap: Record<string, unknown> = { ...(opts.settings ?? {}) }
  const statusBarCalls: unknown[] = []
  const panelHandlers = new Map<string, (params?: unknown) => unknown | Promise<unknown>>()
  const commandHandlers = new Map<string, (...args: unknown[]) => unknown | Promise<unknown>>()
  const events: Array<{ name: string; payload: unknown }> = []
  const settingsListeners: Array<() => void> = []

  const api: Record<string, unknown> = {
    capabilities: opts.capabilities ?? [],
    storage: {
      async get(key: string) {
        return storageMap[key]
      },
      async set(key: string, val: unknown) {
        storageMap[key] = val
      },
      async delete(key: string) {
        delete storageMap[key]
      },
      async keys() {
        return Object.keys(storageMap)
      }
    },
    settings: {
      async get(key?: string) {
        if (key !== undefined) return settingsMap[key]
        return { ...settingsMap }
      },
      getAll() {
        return { ...settingsMap }
      },
      async set(key: string, val: unknown) {
        settingsMap[key] = val
        for (const l of settingsListeners) l()
      },
      onDidChange(listener: () => void) {
        settingsListeners.push(listener)
        return () => {
          const idx = settingsListeners.indexOf(listener)
          if (idx >= 0) settingsListeners.splice(idx, 1)
        }
      }
    },
    host: {
      has(name: string) {
        return name === 'statusBar.update' || name === 'panels.open'
      },
      async call(name: string, payload?: unknown) {
        if (name === 'statusBar.update') {
          statusBarCalls.push(payload)
        }
        events.push({ name, payload })
      }
    },
    commands: {
      register(id: string, handler: (...args: unknown[]) => unknown) {
        commandHandlers.set(id, handler)
        return () => { commandHandlers.delete(id) }
      },
      async execute(id: string, ...args: unknown[]) {
        const h = commandHandlers.get(id)
        return h ? h(...args) : undefined
      }
    },
    panels: {
      post(name: string, payload?: unknown) {
        events.push({ name, payload })
      },
      handle(name: string, handler: (params?: unknown) => unknown | Promise<unknown>) {
        panelHandlers.set(name, handler)
        return () => { panelHandlers.delete(name) }
      }
    },
    log() {},
    __panelHandlers: panelHandlers,
    __commandHandlers: commandHandlers
  }

  return {
    data() {
      return {
        storage: storageMap,
        settings: settingsMap,
        statusBar: statusBarCalls,
        commands: Array.from(commandHandlers.keys()),
        events
      }
    },
    api
  }
}

export async function mountWorker(
  mod: { default: (api: unknown) => unknown | Promise<unknown>; deactivate?: () => void | Promise<void> },
  opts: MockHost | { host: MockHost }
) {
  const host = 'host' in opts ? opts.host : opts
  await mod.default(host.api)
  const handlers = host.api.__panelHandlers as Map<string, (params?: unknown) => unknown | Promise<unknown>>
  return {
    async request(method: string, params?: unknown) {
      const h = handlers.get(method)
      if (!h) {
        throw new Error(`No handler registered for ${method}`)
      }
      return h(params)
    },
    async deactivate() {
      if (mod.deactivate) {
        await mod.deactivate()
      }
    }
  }
}
