(function () {
  var THEMES = { dark: "dark", light: "light" };
  var hasOwn = Object.prototype.hasOwnProperty;
  var root = document.documentElement;
  var sys = "dark";
  try {
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
      sys = "light";
    }
  } catch (_) {}
  var themeId = sys;
  var appearance = sys;
  try {
    var raw = window.localStorage && window.localStorage.getItem("hydra.theme.v1");
    if (raw) {
      var pref = JSON.parse(raw);
      if (pref && typeof pref === "object") {
        if (pref.mode === "fixed" && typeof pref.themeId === "string" && hasOwn.call(THEMES, pref.themeId)) {
          themeId = pref.themeId;
          appearance = THEMES[themeId];
        } else if (pref.mode !== "fixed") {
          var key = sys === "light" ? "lightThemeId" : "darkThemeId";
          var pair = pref[key];
          if (typeof pair === "string" && hasOwn.call(THEMES, pair) && THEMES[pair] === sys) {
            themeId = pair;
            appearance = sys;
          }
        }
      }
    }
  } catch (_) {}
  root.dataset.theme = themeId;
  root.dataset.appearance = appearance;
  root.style.colorScheme = appearance;
})();
