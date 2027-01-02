// An immediate callback must not add a microtask turn or assimilate a
// returned thenable. A pending one suspends only the enclosing async caller.
export function capture(fn: (...args: unknown[]) => unknown) {
  return function (this: unknown, ...args: unknown[]) {
    let settled = false,
      error: unknown,
      value: unknown,
      wake: (() => void) | undefined;
    const result = () => {
      if (error) throw error;
      return { value };
    };
    const done = (err: unknown, data: unknown) => {
      if (settled) return;
      settled = true;
      error = err;
      value = data;
      wake?.();
    };
    Reflect.apply(fn, this, [...args, done]);
    return settled
      ? result()
      : {
          pending: new Promise<void>((resolve) => {
            wake = resolve;
          }).then(result),
        };
  };
}

export function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
