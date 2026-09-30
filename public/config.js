/* ============================================================
   PayLink config — একই ডোমেইনে frontend + backend, তাই proxy লাগছে না
   (InfinityFree-র bot protection, PHP, api.php — কিছুই নেই)
   ============================================================ */
window.PL_CONFIG = {
  apiBase:    location.origin,
  directBase: location.origin
};
