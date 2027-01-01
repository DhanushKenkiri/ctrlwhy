// Some apps turn requests away while the computer is too busy. In a replay that says something about the computer the test runs
// on, and nothing about the code. So during a replay it always looks calm.
type Fn = (...a: unknown[]) => unknown;

/** They look how late a timer of theirs is: toobusy-js, and loopbench, which overload-protection is built on. */
const METERS = /[\\/]node_modules[\\/](?:toobusy-js|loopbench)[\\/]/;

export function calmDown(): void {
  const perf = require("node:perf_hooks") as typeof import("node:perf_hooks");       // the module itself, not a copy of it
  const put = (on: object, name: string, value: unknown): void => { try { Object.defineProperty(on, name, { value, writable: true, configurable: true, enumerable: true }); } catch { /* then it stays as it is */ } };
  // How late the event loop is: @fastify/under-pressure and others ask Node itself.
  const real = perf.monitorEventLoopDelay;
  put(perf, "monitorEventLoopDelay", (o?: { resolution?: number }) => {
    const h = real(o), each = (o?.resolution || 10) * 1e6;
    for (const k of ["min", "max", "mean"]) put(h, k, each);
    put(h, "stddev", 0); put(h, "exceeds", 0); put(h, "percentile", () => each);
    return h;
  });
  const idle = (): object => ({ idle: perf.performance.now(), active: 0, utilization: 0 });
  put(perf.performance, "eventLoopUtilization", idle);
  if ("eventLoopUtilization" in perf) put(perf, "eventLoopUtilization", idle);

  const every = globalThis.setInterval as unknown as Fn;
  const setInterval = function (this: unknown, f: unknown, ...rest: unknown[]): unknown {
    return every.call(this, METERS.test(new Error().stack || "") ? () => {} : f, ...rest);
  };
  Object.defineProperties(setInterval, Object.getOwnPropertyDescriptors(every));
  globalThis.setInterval = setInterval as unknown as typeof globalThis.setInterval;
}
