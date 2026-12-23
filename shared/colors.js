// Picks the color of a new note. Shared by the Windows app (main process) and the iPhone app.
// Copied into web/ and desktop/src/ by scripts/sync-config.mjs.
// The API has the same rule in supabase/functions/notes-api/handler.ts (pickColor).
(function (root) {
  'use strict';

  const COLORS = ['yellow', 'green', 'pink', 'purple', 'blue', 'gray', 'charcoal'];

  /** A color no active note uses; once all are taken, the least used one. Notes in the Trash don't count. */
  function pickColor(notes) {
    const used = Object.fromEntries(COLORS.map((c) => [c, 0]));
    for (const n of notes) if (!n.deleted_at && n.color in used) used[n.color]++;
    return COLORS.reduce((best, c) => (used[c] < used[best] ? c : best));
  }

  const api = { COLORS, pickColor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DriftColors = api;
})(typeof window !== 'undefined' ? window : globalThis);
