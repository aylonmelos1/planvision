import express from "express";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { listenHttp } from "../src/runtime/listen";

describe("listenHttp", () => {
  it("rejeita com EADDRINUSE quando a porta já está ocupada", async () => {
    const occupant = createServer();
    await new Promise<void>((resolve) => occupant.listen(0, "127.0.0.1", resolve));
    const address = occupant.address();
    if (!address || typeof address === "string") throw new Error("porta local indisponível");
    try {
      await expect(listenHttp(express(), address.port, "127.0.0.1")).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await new Promise<void>((resolve) => occupant.close(() => resolve()));
    }
  });

  it("resolve depois de escutar em porta livre", async () => {
    const server = await listenHttp(express(), 0, "127.0.0.1");
    try {
      expect(server.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
