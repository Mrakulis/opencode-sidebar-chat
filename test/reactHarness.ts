import "./domEnv";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { rpc } from "../webview-src/lib/rpc";

export { act };

export interface RenderResult {
  container: HTMLElement;
  unmount: () => void;
  /** Re-render with a new element, as a streamed delta would. */
  rerender: (next: ReactNode) => void;
}

/** Mount a component element in a happy-dom container with act. */
export function render(element: ReactNode): RenderResult {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    unmount: () =>
      act(() => {
        root.unmount();
        container.remove();
      }),
    rerender: (next: ReactNode) =>
      act(() => {
        root.render(next);
      }),
  };
}

export interface RenderHookResult<T> {
  result: { current: T };
  rerender: () => void;
  unmount: () => void;
}

/** Render a hook in a real (happy-dom) container with React's act environment. */
export function renderHook<T>(useHook: () => T): RenderHookResult<T> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const result = { current: undefined as unknown as T };

  function Probe(): ReactNode {
    result.current = useHook();
    return null;
  }

  act(() => {
    root.render(createElement(Probe));
  });

  return {
    result,
    rerender: () => act(() => root.render(createElement(Probe))),
    unmount: () =>
      act(() => {
        root.unmount();
        container.remove();
      }),
  };
}

/** Flush pending microtasks and 0-delay timers inside act. */
export async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

export interface RpcStub {
  calls: RpcCall[];
  restore(): void;
}

/** Node's test context: only `after` is needed to clean up a stub. */
export interface TestContextLike {
  after(fn: () => void): void;
}

const originalRpcCall = rpc.call;

/**
 * Replace the webview's rpc singleton with a fake for one test. `handler`
 * receives the method and params and returns the resolved value; throw to
 * reject. Pass the node:test context so `t.after` restores it even when the
 * test throws; `restore()` remains available for explicit cleanup.
 */
export function stubRpc(
  handler: (method: string, params: Record<string, unknown>) => unknown,
  t?: TestContextLike,
): RpcStub {
  const calls: RpcCall[] = [];
  const fake = async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    const safeParams = params ?? {};
    calls.push({ method, params: safeParams });
    return handler(method, safeParams);
  };
  (rpc as unknown as { call: typeof fake }).call = fake;
  const restore = (): void => {
    // Always restore the real singleton, even if an earlier test leaked.
    (rpc as unknown as { call: typeof originalRpcCall }).call = originalRpcCall;
  };
  t?.after(restore);
  return { calls, restore };
}

/** Methods called with the given name, in order. */
export function callsFor(stub: RpcStub, method: string): RpcCall[] {
  return stub.calls.filter((c) => c.method === method);
}
