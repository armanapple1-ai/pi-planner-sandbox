if (window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/planner-recovery.js').catch(() => {});
}
