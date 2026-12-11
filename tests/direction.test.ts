import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { directorNotes } from '../lib/direction.ts';

// Regie voor het gezicht van Nova: neutraal, ook tijdens stiltes, en een terughoudende expressiviteit.

describe('regie voor Nova', () => {
  it('neutraal bij spreken en bij stiltes, zonder vaste stijl ernaast', () => {
    const notes = directorNotes();
    assert.match(notes.customStylePrompt, /neutral/);
    assert.match(notes.customIdlingStylePrompt, /neutral/);
    // Anam weigert presetStyle naast een eigen prompt.
    assert.equal('presetStyle' in notes, false);
    assert.ok(notes.customStylePrompt.length <= 2000 && notes.customIdlingStylePrompt.length <= 2000);
  });

  it('expressiviteit: standaard terughoudend, instelbaar tussen 0 en 1', () => {
    assert.equal(directorNotes().expressivity, 0.4);
    assert.equal(directorNotes({ ANAM_EXPRESSIVITY: '0.25' }).expressivity, 0.25);
    assert.equal(directorNotes({ ANAM_EXPRESSIVITY: '0' }).expressivity, 0);
    for (const bad of ['', ' ', '1.5', '-1', 'veel']) {
      assert.equal(directorNotes({ ANAM_EXPRESSIVITY: bad }).expressivity, 0.4, bad);
    }
  });
});
