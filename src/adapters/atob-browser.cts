// Keep the browser entry's native validation without referencing window.
export = (input: string) => globalThis.atob(input);
