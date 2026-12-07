/**
 * A peer reaching the client by either path (it connected to us, or the server asked us to connect to it)
 * is forwarded while open and gone from the client once it closes. The server and listen connections are
 * stand-in emitters; the peer sockets are real loopback sockets.
 */
import { EventEmitter } from "events";
import net from "net";
import { PassThrough } from "stream";

import { ConnectionType } from "../messages/common";
import { toPeerMessage } from "../messages/to/peer";
import { PeerFaultError } from "../errors";
import { IntegrationError } from "../../../utils/errors";
import { SlskClient } from "../p2p-client";
import { logger } from "../../../utils/logger";

jest.mock("../server", () => {
  const { EventEmitter } = require("events");
  return {
    SlskServer: class extends EventEmitter {
      send = jest.fn();
      destroy = jest.fn();
    },
  };
});
jest.mock("../listen", () => {
  const { EventEmitter } = require("events");
  return {
    SlskListen: class extends EventEmitter {
      destroy = jest.fn();
    },
  };
});

const MSG = { kind: "placeInQueueResponse", filename: "a.flac", place: 2 } as const;

let remote: net.Server;
let remoteSockets: net.Socket[];
let nextRemote: Array<(socket: net.Socket) => void>;
let client: SlskClient;

beforeEach(async () => {
  remoteSockets = [];
  nextRemote = [];
  remote = net.createServer((socket) => {
    remoteSockets.push(socket);
    nextRemote.shift()?.(socket);
  });
  await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
  client = new SlskClient();
});

afterEach(() => {
  client.destroy();
  remoteSockets.forEach((s) => s.destroy());
  remote.close();
});

const remotePort = () => (remote.address() as net.AddressInfo).port;

const nextRemoteSocket = () =>
  new Promise<net.Socket>((resolve) => nextRemote.push(resolve));

// Waits, bounded, for a condition the client reaches on its own.
async function until(condition: () => boolean) {
  for (let ticks = 0; !condition(); ticks++) {
    if (ticks > 800) throw new Error("the condition was never met");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const askToConnect = (username: string, port = remotePort()) =>
  client.server.emit("message", {
    kind: "connectToPeer",
    type: ConnectionType.PeerToPeer,
    username,
    host: "127.0.0.1",
    port,
    token: "abcd1234",
  });

// The peer the server asked us to connect to; resolves with its far-end socket once the client holds it.
async function connectOutbound(username: string) {
  const accepted = nextRemoteSocket();
  askToConnect(username);
  const far = await accepted;
  await until(() => client.peers.has(username));
  return far;
}

// A port nothing listens on.
async function closedPort() {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

// A peer that connected to us; resolves with its far-end socket.
async function connectInbound(username: string) {
  const far = new net.Socket();
  const accepted = nextRemoteSocket();
  far.connect(remotePort(), "127.0.0.1");
  const near = await accepted;
  client.listen.emit(
    "message",
    { kind: "peerInit", username } as never,
    { host: "127.0.0.1", port: 1 },
    near
  );
  return far;
}

const paths = [
  ["it connected to us", connectInbound],
  ["we connected to it", connectOutbound],
] as const;

describe.each(paths)("a peer %s", (_label, connect) => {
  it("is held by username, and its messages reach the client's message listeners", async () => {
    const far = await connect("peer");
    const peer = client.peers.get("peer");
    expect(peer).toBeDefined();
    const seen: unknown[] = [];
    client.peerMessages.on("message", (msg, from) => seen.push([msg, from]));

    peer!.emit("message", MSG);

    expect(seen).toEqual([[MSG, peer]]);
    far.destroy();
  });

  it("has its errors reported as peer errors", async () => {
    const far = await connect("peer");
    const peer = client.peers.get("peer")!;
    const errors: unknown[] = [];
    client.on("peer-error", (error, from) => errors.push([error, from]));
    const failure = new Error("reset");

    peer.emit("error", failure);

    expect(errors).toEqual([[failure, peer]]);
    far.destroy();
  });

  it("is gone from the client when it closes, and its socket is destroyed", async () => {
    const far = await connect("peer");
    const peer = client.peers.get("peer")!;

    far.destroy();
    await new Promise<void>((resolve) => peer.once("close", () => resolve()));

    expect(client.peers.has("peer")).toBe(false);
    expect(peer.conn.destroyed).toBe(true);
  });

  it("can connect again after it closed", async () => {
    const far = await connect("peer");
    const first = client.peers.get("peer")!;
    far.destroy();
    await new Promise<void>((resolve) => first.once("close", () => resolve()));

    const again = await connect("peer");

    expect(client.peers.get("peer")).toBeDefined();
    expect(client.peers.get("peer")).not.toBe(first);
    again.destroy();
  });
});

describe("a peer the server asked us to connect to", () => {
  it("is sent the pierce-firewall token once connected", async () => {
    const received = new Promise<Buffer>((resolve) =>
      nextRemote.push((socket) => socket.once("data", resolve))
    );
    client.server.emit("message", {
      kind: "connectToPeer",
      type: ConnectionType.PeerToPeer,
      username: "peer",
      host: "127.0.0.1",
      port: remotePort(),
      token: "abcd1234",
    });

    expect(await received).toEqual(
      toPeerMessage.pierceFirewall({ token: "abcd1234" }).getBuffer()
    );
  });

  it("makes the server hear we cannot reach it when it fails, before the error is reported", async () => {
    const order: string[] = [];
    (client.server.send as jest.Mock).mockImplementation((kind: string, args: unknown) => {
      order.push(kind);
      expect(args).toEqual({ token: "abcd1234", username: "peer" });
    });
    client.on("peer-error", () => order.push("peer-error"));

    askToConnect("peer", await closedPort());
    await until(() => order.length === 2);

    expect(order).toEqual(["cantConnectToPeer", "peer-error"]);
    expect(client.peers.has("peer")).toBe(false);
  });

  it("is not held until it has connected", async () => {
    const accepted = nextRemoteSocket();
    askToConnect("peer");

    expect(client.peers.has("peer")).toBe(false);

    await until(() => client.peers.has("peer"));
    (await accepted).destroy();
  });

  it("is not connected to twice while the first is still connecting", async () => {
    const created = jest.spyOn(net, "createConnection");
    askToConnect("peer");
    askToConnect("peer");
    expect(created).toHaveBeenCalledTimes(1);
    created.mockRestore();

    await until(() => client.peers.has("peer"));
    const createdAfter = jest.spyOn(net, "createConnection");
    askToConnect("peer");

    expect(createdAfter).not.toHaveBeenCalled();
    createdAfter.mockRestore();
  });

  describe("that never answers", () => {
    let stalled: net.Socket;

    beforeEach(() => {
      jest.useFakeTimers();
      // A socket that never connects, and never fails.
      stalled = new net.Socket();
      jest.spyOn(net, "createConnection").mockReturnValue(stalled);
      askToConnect("peer");
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
      stalled.destroy();
    });

    it("is given up on after a while: destroyed, and the server hears we cannot reach it", () => {
      jest.advanceTimersByTime(9_000);
      expect(stalled.destroyed).toBe(false);
      expect(client.server.send).not.toHaveBeenCalled();

      jest.advanceTimersByTime(2_000);

      expect(stalled.destroyed).toBe(true);
      expect(client.server.send).toHaveBeenCalledWith("cantConnectToPeer", {
        token: "abcd1234",
        username: "peer",
      });
      expect(client.peers.has("peer")).toBe(false);
    });

    it("is not given up on once it has connected", () => {
      stalled.emit("connect");
      expect(client.peers.has("peer")).toBe(true);

      jest.advanceTimersByTime(30_000);

      expect(stalled.destroyed).toBe(false);
      expect(client.server.send).not.toHaveBeenCalledWith("cantConnectToPeer", expect.anything());
    });

    it("is told to the server once when its socket closes before it connected, with no error", () => {
      stalled.emit("close", false);

      expect(client.server.send).toHaveBeenCalledTimes(1);
      expect(client.server.send).toHaveBeenCalledWith("cantConnectToPeer", {
        token: "abcd1234",
        username: "peer",
      });
      expect(client.peers.has("peer")).toBe(false);

      jest.advanceTimersByTime(30_000);

      expect(client.server.send).toHaveBeenCalledTimes(1);
    });

    it("is told to the server once, not again at the timeout, when it failed first", () => {
      stalled.emit("error", new Error("refused"));
      expect(client.server.send).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(30_000);

      expect(client.server.send).toHaveBeenCalledTimes(1);
    });

    it("is asked about again once given up on", () => {
      jest.advanceTimersByTime(11_000);
      const created = net.createConnection as jest.Mock;
      created.mockClear();

      askToConnect("peer");

      expect(created).toHaveBeenCalledTimes(1);
    });
  });

  describe("a file transfer connection", () => {
    let stalled: net.Socket;

    beforeEach(() => {
      stalled = new net.Socket();
      jest.spyOn(net, "createConnection").mockReturnValue(stalled);
      client.server.emit("message", {
        kind: "connectToPeer",
        type: ConnectionType.FileTransfer,
        username: "peer",
        host: "127.0.0.1",
        port: 1,
        token: "abcd1234",
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      stalled.destroy();
    });

    it("tells the server once when it fails before it connected", () => {
      stalled.on("error", () => undefined);
      stalled.emit("error", new Error("refused"));
      stalled.emit("close", true);

      expect(client.server.send).toHaveBeenCalledTimes(1);
      expect(client.server.send).toHaveBeenCalledWith("cantConnectToPeer", {
        token: "abcd1234",
        username: "peer",
      });
    });

    it("tells the server once when it closes before it connected, with no error", () => {
      stalled.emit("close", false);

      expect(client.server.send).toHaveBeenCalledTimes(1);
    });

    it("does not tell the server when it fails after it connected", () => {
      stalled.emit("connect");
      stalled.on("error", () => undefined);
      stalled.emit("error", new Error("reset"));
      stalled.emit("close", true);

      expect(client.server.send).not.toHaveBeenCalledWith("cantConnectToPeer", expect.anything());
    });
  });

  it("has its socket closed when the client is destroyed before it connected", async () => {
    const created = jest.spyOn(net, "createConnection");
    askToConnect("peer");
    const socket = created.mock.results[0].value as net.Socket;
    created.mockRestore();
    expect(socket.connecting).toBe(true);

    client.destroy();

    expect(socket.destroyed).toBe(true);
  });

  it("does not make the server hear we cannot reach it when it fails after it connected", async () => {
    const far = await connectOutbound("peer");
    const peer = client.peers.get("peer")!;
    const errors: unknown[] = [];
    client.on("peer-error", (error) => errors.push(error));
    const failure = new Error("reset");

    peer.emit("error", failure);

    expect(client.server.send).not.toHaveBeenCalledWith("cantConnectToPeer", expect.anything());
    expect(errors).toEqual([failure]);
    far.destroy();
  });
});

describe("a file transfer connection the server asked for", () => {
  const TOKEN = "deadbeef";

  const askForFile = (port = 1) =>
    client.server.emit("message", {
      kind: "connectToPeer",
      type: ConnectionType.FileTransfer,
      username: "peer",
      host: "127.0.0.1",
      port,
      token: "abcd1234",
    });

  // A download the peer has offered, waiting for its file connection to bring `TOKEN`.
  function awaitingDownload() {
    const download = {
      username: "peer",
      filename: "a.flac",
      status: "connected",
      token: TOKEN,
      receivedBytes: 0n,
      totalBytes: 100n,
      stream: new PassThrough(),
      events: new EventEmitter(),
    };
    download.events.on("error", () => undefined);
    client.downloads.push(download as never);
    return download;
  }

  afterEach(() => jest.restoreAllMocks());

  describe("on a socket that stalls", () => {
    let stalled: net.Socket;

    beforeEach(() => {
      jest.useFakeTimers();
      stalled = new net.Socket();
      jest.spyOn(stalled, "write").mockReturnValue(true);
      jest.spyOn(net, "createConnection").mockReturnValue(stalled);
      askForFile();
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
      stalled.destroy();
    });

    it("is dropped after a while when it never connected, and the server hears once we cannot reach it", async () => {
      jest.advanceTimersByTime(9_000);
      expect(stalled.destroyed).toBe(false);
      const closed = new Promise((resolve) => stalled.once("close", resolve));

      jest.advanceTimersByTime(2_000);
      await closed;

      expect(stalled.destroyed).toBe(true);
      expect(client.server.send).toHaveBeenCalledTimes(1);
      expect(client.server.send).toHaveBeenCalledWith("cantConnectToPeer", { token: "abcd1234", username: "peer" });
    });

    it("is dropped after a while when it connected", () => {
      stalled.emit("connect");

      jest.advanceTimersByTime(11_000);

      expect(stalled.destroyed).toBe(true);
    });

    it("is dropped after a while when its token matches no download and the peer never closes", () => {
      const error = jest.spyOn(logger, "error");
      const debug = jest.spyOn(logger, "debug");
      stalled.emit("connect");
      jest.spyOn(stalled, "end").mockReturnValue(stalled);
      stalled.emit("data", Buffer.from(TOKEN, "hex"));
      expect(stalled.end).toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(expect.stringContaining("token matches no download"));

      jest.advanceTimersByTime(11_000);

      expect(stalled.destroyed).toBe(true);
    });

    it("is kept once its token has matched a download", () => {
      awaitingDownload();
      stalled.emit("connect");
      stalled.emit("data", Buffer.from(TOKEN, "hex"));

      jest.advanceTimersByTime(60_000);

      expect(stalled.destroyed).toBe(false);
    });
  });

  it("drops its socket at once when the download is let go of mid-transfer", async () => {
    const created = jest.spyOn(net, "createConnection");
    const accepted = nextRemoteSocket();
    askForFile(remotePort());
    const near = created.mock.results[0].value as net.Socket;
    created.mockRestore();
    const far = await accepted;
    far.on("error", () => undefined);
    const download = awaitingDownload();

    far.write(Buffer.from(TOKEN, "hex"));
    await until(() => download.status === "downloading");
    far.write(Buffer.from("abc"));
    await until(() => download.receivedBytes === 3n);

    let destroyedAtClose: boolean | undefined;
    download.stream.once("close", () => (destroyedAtClose = near.destroyed));
    download.stream.destroy();
    await until(() => destroyedAtClose !== undefined);

    expect(destroyedAtClose).toBe(true);
    expect(client.downloads).not.toContain(download);
  });
});

describe("a peer looked up by username", () => {
  // The client asks the server for the peer's address, then connects to it.
  async function lookUp() {
    client.username = "me";
    (client.server.send as jest.Mock).mockImplementation((kind: string) => {
      if (kind !== "getPeerAddress") return;
      client.server.emit("message", {
        kind: "getPeerAddress",
        username: "peer",
        host: "127.0.0.1",
        port: remotePort(),
      });
    });
    const accepted = nextRemoteSocket();
    const peer = await client.getPeerByUsername("peer", 3000);
    return { peer, far: await accepted };
  }

  it("is held by username, forwarded, and gone from the client when it closes", async () => {
    const { peer, far } = await lookUp();
    expect(client.peers.get("peer")).toBe(peer);
    const seen: unknown[] = [];
    client.peerMessages.on("message", (msg, from) => seen.push([msg, from]));

    peer.emit("message", MSG);
    far.destroy();
    await new Promise<void>((resolve) => peer.once("close", () => resolve()));

    expect(seen).toEqual([[MSG, peer]]);
    expect(client.peers.has("peer")).toBe(false);
    expect(peer.conn.destroyed).toBe(true);
  });
});

describe("peers looked up by username, racing", () => {
  const token = () =>
    (client.server.send as jest.Mock).mock.calls.find(([kind]) => kind === "connectToPeer")![1]
      .token as string;

  function answerAddressLookups() {
    client.username = "me";
    (client.server.send as jest.Mock).mockImplementation((kind: string) => {
      if (kind !== "getPeerAddress") return;
      client.server.emit("message", {
        kind: "getPeerAddress",
        username: "peer",
        host: "127.0.0.1",
        port: remotePort(),
      });
    });
  }

  it("shares one connection between lookups made at the same time", async () => {
    answerAddressLookups();
    const created = jest.spyOn(net, "createConnection");

    const [first, second] = await Promise.all([
      client.getPeerByUsername("peer", 3000),
      client.getPeerByUsername("peer", 3000),
    ]);

    expect(second).toBe(first);
    expect(client.peers.get("peer")).toBe(first);
    expect(created).toHaveBeenCalledTimes(1);
    created.mockRestore();
    const asked = (kind: string) =>
      (client.server.send as jest.Mock).mock.calls.filter(([sent]) => sent === kind).length;
    expect(asked("getPeerAddress")).toBe(1);
    expect(asked("connectToPeer")).toBe(1);
  });

  it("does not hold the process open waiting for the peer to reach us once connecting out has won", async () => {
    answerAddressLookups();
    const timers = () => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
    const before = timers();

    await client.getPeerByUsername("peer", 3000);

    expect(timers()).toBeLessThanOrEqual(before);
  });

  it("lets every caller of a shared lookup hear it fail, and tries again afterwards", async () => {
    client.username = "me";
    const port = await closedPort();
    (client.server.send as jest.Mock).mockImplementation((kind: string) => {
      if (kind !== "getPeerAddress") return;
      client.server.emit("message", {
        kind: "getPeerAddress",
        username: "peer",
        host: "127.0.0.1",
        port,
      });
    });
    const both = await Promise.allSettled([
      client.getPeerByUsername("peer", 100),
      client.getPeerByUsername("peer", 100),
    ]);
    expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);

    answerAddressLookups();
    const peer = await client.getPeerByUsername("peer", 3000);

    expect(client.peers.get("peer")).toBe(peer);
  });

  it("does not replace a peer that is already held", async () => {
    answerAddressLookups();
    const held = await client.getPeerByUsername("peer", 3000);

    expect(await client.getPeerByUsername("peer", 3000)).toBe(held);
    expect(client.peers.get("peer")).toBe(held);
    expect(held.conn.destroyed).toBe(false);
  });

  it("drops a held peer whose socket is destroyed and connects fresh", async () => {
    answerAddressLookups();
    const held = await client.getPeerByUsername("peer", 3000);
    held.conn.destroy();

    const fresh = await client.getPeerByUsername("peer", 3000);

    expect(fresh).not.toBe(held);
    expect(fresh.conn.destroyed).toBe(false);
    expect(client.peers.get("peer")).toBe(fresh);
  });

  it("lets a peer that connected to us replace a held peer that is already destroyed", async () => {
    const first = await connectInbound("peer");
    const held = client.peers.get("peer")!;
    // The newcomer is ready before the held peer's close is heard.
    const accepted = nextRemoteSocket();
    const farB = new net.Socket();
    farB.connect(remotePort(), "127.0.0.1");
    const nearB = await accepted;
    held.conn.destroy();

    client.listen.emit(
      "message",
      { kind: "peerInit", username: "peer" } as never,
      { host: "127.0.0.1", port: 1 },
      nearB
    );
    await new Promise<void>((resolve) => held.once("close", () => resolve()));

    const now = client.peers.get("peer");
    expect(now).toBeDefined();
    expect(now).not.toBe(held);
    expect(nearB.destroyed).toBe(false);
    first.destroy();
    farB.destroy();
  });

  it("still refuses a peer that connected to us while a live peer is held", async () => {
    const first = await connectInbound("peer");
    const held = client.peers.get("peer")!;
    const accepted = nextRemoteSocket();
    const farB = new net.Socket();
    farB.connect(remotePort(), "127.0.0.1");
    const nearB = await accepted;

    client.listen.emit(
      "message",
      { kind: "peerInit", username: "peer" } as never,
      { host: "127.0.0.1", port: 1 },
      nearB
    );

    expect(nearB.destroyed).toBe(true);
    expect(client.peers.get("peer")).toBe(held);
    first.destroy();
    farB.destroy();
  });

  it("gives the address lookup the caller's timeout", async () => {
    jest.useFakeTimers();
    try {
      client.username = "me";
      // The address is never answered; the lookup must give up at the caller's timeout.
      const lookup = client.getPeerByUsername("peer", 150);
      const outcome = expect(lookup).rejects.toThrow("Could not connect to peer");

      await jest.advanceTimersByTimeAsync(200);

      await outcome;
    } finally {
      jest.useRealTimers();
    }
  });

  describe("a peer that cannot be connected to", () => {
    const answerAddress = (host: string, port: number) =>
      (client.server.send as jest.Mock).mockImplementation((kind: string) => {
        if (kind !== "getPeerAddress") return;
        client.server.emit("message", { kind: "getPeerAddress", username: "peer", host, port });
      });
    const failure = (lookup: Promise<unknown>) => lookup.then(() => undefined, (error: unknown) => error);

    it("is offline when the server answers its address as 0.0.0.0, whatever the port", async () => {
      client.username = "me";
      answerAddress("0.0.0.0", 2234);

      const error = await failure(client.getPeerByUsername("peer", 100));

      expect(error).toBeInstanceOf(PeerFaultError);
      expect((error as PeerFaultError).kind).toBe("offline");
      expect(client.peers.has("peer")).toBe(false);
    });

    it("is not offline for a real address that merely has no port", async () => {
      client.username = "me";
      answerAddress("127.0.0.1", 0);

      const error = await failure(client.getPeerByUsername("peer", 150));

      expect((error as PeerFaultError).kind).not.toBe("offline");
    });

    it("is a timeout when nothing answers in time", async () => {
      client.username = "me";

      const error = await failure(client.getPeerByUsername("peer", 100));

      expect(error).toBeInstanceOf(PeerFaultError);
      expect((error as PeerFaultError).kind).toBe("timeout");
      expect((error as Error).message).toBe("Could not connect to peer");
    });

    it("is a refused connection, not a timeout, when its address refuses us and the other way never answers", async () => {
      client.username = "me";
      answerAddress("127.0.0.1", await closedPort());

      const error = await failure(client.getPeerByUsername("peer", 150));

      expect(error).toBeInstanceOf(PeerFaultError);
      expect((error as PeerFaultError).kind).toBe("connection");
    });

    it("answers offline at once, without waiting out the other way's timeout", async () => {
      client.username = "me";
      answerAddress("0.0.0.0", 0);
      const began = Date.now();

      const error = await failure(client.getPeerByUsername("peer", 5000));

      expect((error as PeerFaultError).kind).toBe("offline");
      expect(Date.now() - began).toBeLessThan(1000);
    });

    it("closes a socket the other way delivers after the offline answer", async () => {
      client.username = "me";
      answerAddress("0.0.0.0", 0);
      const error = await failure(client.getPeerByUsername("peer", 5000));
      expect((error as PeerFaultError).kind).toBe("offline");
      const sent = (client.server.send as jest.Mock).mock.calls.find(([kind]) => kind === "connectToPeer")![1];
      const accepted = nextRemoteSocket();
      const far = net.connect(remotePort(), "127.0.0.1");
      const near = await accepted;

      client.listen.emit(
        "message",
        { kind: "pierceFirewall", token: sent.token } as never,
        { host: "127.0.0.1", port: 1 },
        near
      );
      await new Promise<void>((resolve) => far.once("close", () => resolve()));

      expect(near.destroyed).toBe(true);
      expect(client.peers.has("peer")).toBe(false);
    });

    it("stays a plain could-not-connect when a failure is not the peer's", async () => {
      answerAddress("127.0.0.1", remotePort());

      const error = await failure(client.getPeerByUsername("peer", 150));

      expect(error).toBeInstanceOf(IntegrationError);
      expect(error).not.toBeInstanceOf(PeerFaultError);
      expect((error as Error).message).toBe("Could not connect to peer");
    });
  });

  it("closes the socket of a connection it refuses because we are not logged in", async () => {
    (client.server.send as jest.Mock).mockImplementation((kind: string) => {
      if (kind !== "getPeerAddress") return;
      client.server.emit("message", {
        kind: "getPeerAddress",
        username: "peer",
        host: "127.0.0.1",
        port: remotePort(),
      });
    });
    const farClosed = nextRemoteSocket().then(
      (far) => new Promise<void>((resolve) => far.once("close", () => resolve()))
    );

    await expect(client.getPeerByUsername("peer", 200)).rejects.toThrow(
      "Could not connect to peer"
    );

    await farClosed;
    expect(client.peers.has("peer")).toBe(false);
  });

  it("does not hold a peer that was already closed when it won the race", async () => {
    client.username = "me";
    // The address lookup is never answered, so the only candidate is the one that reached us.
    const lookup = client.getPeerByUsername("peer", 200);
    const dead = new net.Socket();
    dead.destroy();
    await new Promise<void>((resolve) => dead.once("close", () => resolve()));
    client.listen.emit(
      "message",
      { kind: "pierceFirewall", token: token() } as never,
      { host: "127.0.0.1", port: 1 },
      dead
    );

    await expect(lookup).rejects.toThrow("Could not connect to peer");
    expect(client.peers.has("peer")).toBe(false);
  });

  it("handles a socket error that arrives before the peer is held", async () => {
    client.username = "me";
    const lookup = client.getPeerByUsername("peer", 200);
    const accepted = nextRemoteSocket();
    const near = new net.Socket();
    near.connect(remotePort(), "127.0.0.1");
    const far = await accepted;
    client.listen.emit(
      "message",
      { kind: "pierceFirewall", token: token() } as never,
      { host: "127.0.0.1", port: 1 },
      near
    );
    // Wait for the peer to be built around the socket, then fail it before it is adopted.
    for (let ticks = 0; near.listenerCount("data") === 0; ticks++) {
      if (ticks > 100) throw new Error("the peer was never built around the socket");
      await Promise.resolve();
    }

    expect(() => near.emit("error", new Error("reset"))).not.toThrow();

    await lookup.catch(() => undefined);
    far.destroy();
  });
});
