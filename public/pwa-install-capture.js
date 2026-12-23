window.__sreenidhiInstallPrompt = null;
window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  window.__sreenidhiInstallPrompt = e;
  window.dispatchEvent(new Event('sreenidhi-install-prompt-ready'));
});
window.addEventListener('appinstalled', function () {
  window.__sreenidhiInstallPrompt = null;
});
