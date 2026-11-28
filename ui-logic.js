'use strict';
// ui-logic.js: pure display logic for index.html (served at /ui-logic.js, also required by ui-tests.js). No DOM, no network.
(function (root) {
  const UI = {};

  // ---- 4) provisional grades ----
  // A win/loss is provisional when it came from the box score without proof the game was final (finalGame !== true).
  // Polymarket-resolved grades are never provisional. Old grades from before the final-game fix carry no finalGame flag, so they show as provisional.
  UI.isProvisional = p => !!p && (p.result === 'win' || p.result === 'loss') && (p.provisional === true || (p.gradeSource === 'boxscore' && p.finalGame !== true));
  UI.resultLabel = p => !p ? '' : !p.result ? 'open' : UI.isProvisional(p) ? p.result + ' (provisional)' : p.result;

  if (typeof module !== 'undefined' && module.exports) module.exports = UI; else root.UI = UI;
})(typeof window !== 'undefined' ? window : globalThis);
