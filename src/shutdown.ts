import type { Server, ServerResponse } from "node:http";
import { Server as NetServer } from "node:net";

/** Starts tracking responses now; the returned function closes the server, force-closing what is left after `graceMs`. */
export function trackGracefulClose(server: Server): (graceMs: number, onClosed?: () => void) => void {
  const openResponses = new Set<ServerResponse>();
  let closing = false;

  function closeIdleUnlessFlushing(): void {
    if (![...openResponses].some((response) => response.writableEnded)) server.closeIdleConnections();
  }

  server.on("request", (_request, response) => {
    openResponses.add(response);
    response.once("close", () => {
      openResponses.delete(response);
      if (closing) closeIdleUnlessFlushing();
    });
  });

  return (graceMs, onClosed) => {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => server.closeAllConnections(), graceMs);
    deadline.unref();
    // http.Server's close() also sweeps connections that are still flushing a response, so close only the listener.
    NetServer.prototype.close.call(server, () => {
      clearTimeout(deadline);
      onClosed?.();
    });
    closeIdleUnlessFlushing();
  };
}
