// The one script, loaded in <head> before anything is painted: the saved theme applies at once, and the app
// starts when the whole document, its data included, is there.
import "./theme.js";

document.addEventListener("DOMContentLoaded", () => { import("./app.js").catch(reportError); });
