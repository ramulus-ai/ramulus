import { afterEach, expect, it, vi } from "vitest";
import { DeviceContacts } from "./device-contacts.ts";

const target = {
  kind: "contact",
  id: "android:7:emulator-5556",
  contact: crypto.randomUUID(),
  phase: "down",
  x: 20,
  y: 140,
} as const;

afterEach(() => {
  vi.useRealTimers();
});

it("releases an uncertain down but never cancels a rejected preflight", async () => {
  const contacts = new DeviceContacts();
  const send = vi.fn(async () => {});
  send.mockRejectedValueOnce(new Error("unavailable"));
  await expect(contacts.send(target, send)).rejects.toThrow("unavailable");
  expect(send).toHaveBeenCalledTimes(1);
  expect(contacts.active(target.id)).toBe(false);
  send.mockRejectedValueOnce(new Error("interrupted"));
  await expect(contacts.send(target, send)).rejects.toThrow("interrupted");
  expect(send).toHaveBeenLastCalledWith("cancel", 20, 140);
  expect(contacts.active(target.id)).toBe(false);
});

it("serializes one contact per transport, rejects another gesture and releases a missing client", async () => {
  vi.useFakeTimers();
  const contacts = new DeviceContacts();
  const send = vi.fn(async () => {});
  await contacts.send(target, send);
  expect(contacts.active(target.id)).toBe(true);
  await expect(contacts.send({ ...target, contact: crypto.randomUUID(), phase: "move" }, send)).rejects.toThrow(
    "unavailable",
  );
  await expect(contacts.send({ ...target, id: "android:8:emulator-5556", phase: "up" }, send)).rejects.toThrow(
    "unavailable",
  );
  await vi.advanceTimersByTimeAsync(2100);
  await contacts.send({ ...target, phase: "move", x: 49 }, send);
  await vi.advanceTimersByTimeAsync(2000);
  expect(send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1100);
  expect(send).toHaveBeenLastCalledWith("cancel", 49, 140);
  expect(contacts.active(target.id)).toBe(false);
  await expect(contacts.send({ ...target, phase: "up" }, send)).rejects.toThrow("unavailable");
});

it("cancels a failed move once and never follows a release with a timeout cancel", async () => {
  vi.useFakeTimers();
  const contacts = new DeviceContacts();
  const send = vi.fn(async () => {});
  await contacts.send(target, send);
  send.mockRejectedValueOnce(new Error("interrupted"));
  await expect(contacts.send({ ...target, phase: "move" }, send)).rejects.toThrow("interrupted");
  expect(send).toHaveBeenLastCalledWith("cancel", 20, 140);
  const next = { ...target, contact: crypto.randomUUID() };
  await contacts.send(next, send);
  await contacts.send({ ...next, phase: "up" }, send);
  await vi.advanceTimersByTimeAsync(4000);
  expect(send).toHaveBeenLastCalledWith("up", 20, 140);
  expect(contacts.active(target.id)).toBe(false);
});
