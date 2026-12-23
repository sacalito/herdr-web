import { expect, test } from "bun:test";
import { landing } from "./tab-drag.ts";

// three other tabs of 100, 60 and 140; the dragged one is 80 and starts first (slot 0)
const others = [100, 60, 140];
const at = (center: number, slot: number) => landing(others, 80, center, slot);

test("moves on past the middle of the neighbor, several at once too", () => {
  expect(at(130, 0)).toBe(0);
  expect(at(131, 0)).toBe(1);
  expect(at(211, 0)).toBe(2);
  expect(at(311, 0)).toBe(3);
});

test("going back takes as far again: no flicker at a boundary", () => {
  expect(at(131, 1)).toBe(1);
  expect(at(50, 1)).toBe(1);
  expect(at(49, 1)).toBe(0);
});

test("held against an end it lands there, also when wider than the end tab", () => {
  expect(at(40, 3)).toBe(0);
  expect(at(340, 0)).toBe(3);
  expect(landing([60, 40], 200, 200, 0)).toBe(2);
  expect(landing([40, 60], 200, 100, 2)).toBe(0);
});

test("a slot outside the list is clamped; a lone tab stays", () => {
  expect(at(190, 9)).toBe(2);
  expect(landing([], 80, 40, 0)).toBe(0);
});
