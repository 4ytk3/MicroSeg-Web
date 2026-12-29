import assert from 'node:assert/strict';
import test from 'node:test';
import { filmstripPageIndex } from '../src/navigation.ts';

test('filmstrip paging jumps by the number of full columns that fit', () => {
  assert.equal(filmstripPageIndex(4, 12, 'PageDown', 299, 100), 6);
  assert.equal(filmstripPageIndex(4, 12, 'PageDown', 300, 100), 7);
  assert.equal(filmstripPageIndex(7, 12, 'PageUp', 300, 100), 4);
});

test('filmstrip paging clamps to the first and last thumbnails', () => {
  assert.equal(filmstripPageIndex(1, 12, 'PageUp', 300, 100), 0);
  assert.equal(filmstripPageIndex(10, 12, 'PageDown', 300, 100), 11);
});

test('filmstrip paging advances at least one thumbnail in a tiny viewport', () => {
  assert.equal(filmstripPageIndex(4, 12, 'PageDown', 20, 100), 5);
  assert.equal(filmstripPageIndex(4, 12, 'PageUp', 0, 100), 3);
});

test('filmstrip paging stays on the only thumbnail in either direction', () => {
  assert.equal(filmstripPageIndex(0, 1, 'PageUp', 300, 100), 0);
  assert.equal(filmstripPageIndex(0, 1, 'PageDown', 300, 100), 0);
});
