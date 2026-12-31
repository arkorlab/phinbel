// Only local Workers HTTP registrations. Never use fetch() on a loopback URL.
const { handleAsNodeRequest } = require('cloudflare:node') as {
  handleAsNodeRequest: (port: number, request: Request) => Promise<Response>;
};
export = handleAsNodeRequest;
