import { el } from "./dom.js";

function instructions() {
  if (!window.isSecureContext) {
    return "Some browsers require HTTPS to install Bucketeer. You can keep using it in this browser over HTTP.";
  }
  const agent = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) {
    return "In Safari, tap Share in the Page Menu or toolbar. Choose Add to Home Screen (under View More if needed), turn on Open as Web App if shown, then tap Add.";
  }
  if (/Android/.test(agent)) {
    return "In Chrome, open the menu and tap Add to Home screen, then Install if available.";
  }
  if (/Macintosh/.test(agent)) {
    return "In Safari, choose File → Add to Dock if available. In other browsers, look for Install in the menu or address bar.";
  }
  return "Look for Install in your browser’s menu or address bar. If it’s missing, you can keep using Bucketeer in this browser.";
}

// The browser can offer installation before Settings opens or while it is on screen.
const action = el("div", {}, instructions());
export const installCard = el("section", { class: "card install" }, el("h2", {}, "Install Bucketeer"), action);
const standalone = window.matchMedia("(display-mode: standalone)");
function updateDisplay() {
  installCard.hidden = standalone.matches || ("standalone" in navigator && navigator.standalone === true);
}
updateDisplay();
standalone.addEventListener("change", updateDisplay);
window.addEventListener("appinstalled", () => {
  installCard.hidden = true;
  action.replaceChildren(instructions());
});

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  const offer = event as Event & { prompt(): Promise<unknown> };
  const button = el("button", { class: "btn btn-secondary", type: "button" }, "Install Bucketeer");
  button.addEventListener("click", () => {
    action.replaceChildren(instructions());
    void offer.prompt().catch(() => {
      // A browser can withdraw its offer. The manual steps remain available.
    });
  });
  action.replaceChildren(button);
});
