// Puts the chosen theme on the document before the first paint.
//
// A file of its own, loaded by a classic script tag in <head>: the module
// entry runs after the page may already have painted, and the installed
// shells' CSP (script-src 'self') refuses an inline script. It repeats the
// little it needs from src/ui/theme.ts, which takes over once the app
// loads; src/ui/theme.test.ts runs this file to keep the two in step.
(function () {
  try {
    var choice = window.localStorage.getItem("messenger.theme");
    // Anything else is System, which needs nothing: the CSS follows the OS.
    if (choice !== "light" && choice !== "dark") return;
    document.documentElement.setAttribute("data-theme", choice);
    var color = choice === "dark" ? "#111111" : "#ffffff";
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) {
      metas[i].setAttribute("content", color);
    }
  } catch {
    // Storage blocked: System.
  }
})();
