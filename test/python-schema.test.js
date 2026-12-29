import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { connectMatterWebSocket } from "../src/matter-websocket.js";

test("Python Matter Server schema 11 contract for events, readback and reconnect", { timeout: 7000 }, async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  let adapter;
  t.after(async () => {
    await adapter?.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  const info = { fabric_id: 1, compressed_fabric_id: 123, schema_version: 11, min_supported_schema_version: 9 };
  const nodes = [
    { node_id: 4, attributes: { "0/40/15": "door-01", "1/69/0": true }, available: true },
    { node_id: 5, attributes: { "0/40/15": "plug-01", "1/6/0": true }, available: true },
    { node_id: 6, attributes: { "0/40/15": "temp-01", "1/1026/0": 2500, "1/47/12": 160 }, available: true },
  ];
  const trace = [];
  const history = [];
  let rawPlugState = true;
  server.on("connection", socket => {
    socket.send(JSON.stringify(info));
    socket.on("message", message => {
      const { message_id, command, args } = JSON.parse(message);
      trace.push({ command, args });
      const result = {
        start_listening: nodes,
        diagnostics: { info, nodes, events: history },
        device_command: null,
        read_attribute: { "1/6/0": rawPlugState },
      }[command];
      socket.send(JSON.stringify({ message_id, result }));
    });
  });

  adapter = await connectMatterWebSocket({ url: `ws://127.0.0.1:${server.address().port}/ws`, env: {} });
  const received = [];
  await adapter.controller.subscribeDoor(event => received.push(event));
  const initial = { node_id: 4, endpoint_id: 1, cluster_id: 69, event_id: 0, event_number: 9,
    timestamp: Date.now(), timestamp_type: 1, data: { stateValue: false } };
  for (const socket of server.clients) socket.send(JSON.stringify({ event: "node_event", data: initial }));
  for (let attempt = 0; attempt < 50 && received.length === 0; attempt++) await delay(20);
  assert.equal(received[0].closed, false);
  assert.equal(received[0].resourceName, "ev-123-4-9");
  assert.equal((await adapter.controller.confirmPlugOff()).reason, "readback-not-off");
  assert.deepEqual(trace.at(-2).args.command_name, "Off");
  assert.equal(trace.at(-1).args.attribute_path, "1/6/0");
  rawPlugState = false;
  assert.equal((await adapter.controller.confirmPlugOff()).phase, "confirmed");

  for (const socket of server.clients) socket.terminate();
  history.push({ ...initial, event_number: 10, data: { stateValue: true } });
  for (let attempt = 0; attempt < 100 && received.length < 2; attempt++) await delay(20);
  assert.deepEqual(received.map(event => [event.eventNumber, event.closed]), [["9", false], ["10", true]]);
  assert.equal(trace.filter(change => change.command === "diagnostics").length, 2);
  assert.ok(trace.every(change => change.command !== "read"));
});
