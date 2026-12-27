import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { studioAudio } from "@ramulus/core";
import { expect, it } from "vitest";

type Settings = typeof studioAudio.gate | typeof studioAudio.duck;
type Processor = new (options: {
  processorOptions: Settings;
}) => {
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

function dynamics(processorOptions: Settings) {
  let processor: Processor | undefined;
  runInNewContext(readFileSync(resolve(import.meta.dirname, "studio-dynamics.js"), "utf8"), {
    sampleRate: studioAudio.sampleRate,
    AudioWorkletProcessor: class {},
    registerProcessor: (name: string, ctor: Processor) => {
      expect(name).toBe("ramulus-studio-dynamics");
      processor = ctor;
    },
  });
  if (!processor) throw Error("Missing processor");
  const instance = new processor({ processorOptions });
  return (level: number, key?: number, blocks = 120) => {
    const signal = new Float32Array(128).fill(level);
    const side = new Float32Array(128).fill(key ?? 0);
    const output = [new Float32Array(128), new Float32Array(128)];
    for (let i = 0; i < blocks; i++) {
      if (!instance.process([[signal], [new Float32Array(128), side]], [output])) throw Error("Processor stopped");
    }
    return output.map((channel) => channel[127]);
  };
}

it("attenuates the noise floor, preserves voiced levels and releases across worklet blocks", () => {
  const gate = dynamics(studioAudio.gate);
  const floor = 0.0001;
  expect(gate(floor)[0]).toBeCloseTo(floor * studioAudio.gate.range, 7);
  expect(gate(0.125)).toEqual([0.125, 0.125]);
  expect(gate(floor, undefined, 1)[0]).toBeCloseTo(floor, 7);
  expect(gate(floor)[0]).toBeCloseTo(floor * studioAudio.gate.range, 7);
});

it("links both speakers to the louder sidechain channel and releases when narration stops", () => {
  const lower = dynamics(studioAudio.duck);
  expect(lower(0.25, 0)).toEqual([0.25, 0.25]);
  const key = 0.125;
  const expected = 0.25 * (studioAudio.duck.threshold / key) ** (1 - 1 / studioAudio.duck.ratio);
  for (const value of lower(0.25, key)) expect(value).toBeCloseTo(expected, 6);
  expect(lower(0.25, 0, 1)[0]).toBeLessThan(0.12);
  expect(lower(0.25, 0)).toEqual([0.25, 0.25]);
});
