/* ==========================================================================
   COMME des ARCHIVES — comportement « application »
   Utilisé par la page d'accueil, le catalogue ET le formulaire d'administration.
   Bloque le zoom au pincement (Safari ignore parfois le réglage « viewport »).
   Le zoom au double-tap est bloqué par « touch-action » dans theme.css.
   ========================================================================== */
(function () {
  var block = function (e) { e.preventDefault(); };
  // Pincement à deux doigts (Safari iPhone / iPad)
  document.addEventListener('gesturestart', block, { passive: false });
  document.addEventListener('gesturechange', block, { passive: false });
  document.addEventListener('gestureend', block, { passive: false });
  // Deux doigts sur l'écran (autres navigateurs)
  document.addEventListener('touchmove', function (e) {
    if (e.touches && e.touches.length > 1) e.preventDefault();
  }, { passive: false });
  // Ctrl + molette ou pincement du pavé tactile (ordinateur)
  document.addEventListener('wheel', function (e) { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
})();
