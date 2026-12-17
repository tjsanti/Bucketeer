import { el } from "./dom.js";

function instructions() {
  const security = window.isSecureContext ? "" :
    "Some browsers require HTTPS to install Bucketeer. You can keep using it in this browser over HTTP. ";
  const agent = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) {
    return security + "In Safari, tap Share in the Page Menu or toolbar. Choose Add to Home Screen (under View More if needed), turn on Open as Web App if shown, then tap Add.";
  }
  if (/Android/.test(agent)) {
    return security + "In Chrome, open the menu, choose Install and create shortcut or Add to Home screen, then tap Install if available.";
  }
  if (/Macintosh/.test(agent)) {
    return security + "In Safari, choose File → Add to Dock if available. In other browsers, look for Install in the menu or address bar.";
  }
  return security + "Look for Install in your browser’s menu or address bar. If it’s missing, you can keep using Bucketeer in this browser.";
}

// The browser can offer installation before Settings opens or while it is on screen.
const action = el("div", { tabindex: "-1" }, instructions());
export const installCard = el("section", { class: "card install" }, el("h2", {}, "Install Bucketeer"), action);
const browser = window.matchMedia("(display-mode: browser)");
const fullscreen = window.matchMedia("(display-mode: fullscreen)");
let installed = false;
// Full screen can be either a browser or an installed window. Keep the last known mode.
let inBrowser = browser.matches;
function updateDisplay() {
  if (!fullscreen.matches) inBrowser = browser.matches;
  installCard.hidden = installed || !inBrowser || ("standalone" in navigator && navigator.standalone === true);
}
updateDisplay();
browser.addEventListener("change", updateDisplay);
fullscreen.addEventListener("change", updateDisplay);
window.addEventListener("appinstalled", () => {
  installed = true;
  updateDisplay();
  action.replaceChildren(instructions());
});

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  if (fullscreen.matches) inBrowser = true;
  updateDisplay();
  const offer = event as Event & { prompt(): Promise<{ outcome: string }> };
  const button = el("button", { class: "btn btn-secondary", type: "button" }, "Install Bucketeer");
  function manualSteps() {
    if (!action.contains(button)) return;
    action.replaceChildren(instructions());
    action.focus();
  }
  button.addEventListener("click", () => {
    button.disabled = true;
    void offer.prompt().then(result => {
      if (result.outcome === "accepted") {
        installed = true;
        updateDisplay();
      } else manualSteps();
    }, manualSteps);
  });
  action.replaceChildren(button);
});
