import type { Server } from "node:http";

interface Listenable {
  listen(port: number, host: string, callback?: () => void): Server;
}

/** Resolve só depois do evento "listening"; qualquer erro de bind antes disso rejeita. */
export function listenHttp(app: Listenable, port: number, host: string): Promise<Server> {
  return new Promise<Server>((resolve, reject) => {
    const server = app.listen(port, host);
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.once("listening", () => {
      server.removeListener("error", onError);
      resolve(server);
    });
  });
}
