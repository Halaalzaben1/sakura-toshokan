// Decorations only: bookshelf spines and falling petals (no Firebase here).
(function () {
  var colors = ["#b8435a", "#3f6b8f", "#e0b04a", "#5f8f6b", "#8a5a9b", "#d9743c", "#2f4858", "#c85c7a"];

  var shelf = document.getElementById("shelf");
  var width = 0;
  while (width < window.screen.width + 40) {
    var w = 16 + Math.floor(Math.random() * 16);
    var s = document.createElement("i");
    s.style.width = w + "px";
    s.style.height = 62 + Math.floor(Math.random() * 40) + "px";
    s.style.background = colors[Math.floor(Math.random() * colors.length)];
    shelf.appendChild(s);
    width += w + 3;
  }

  var box = document.getElementById("petals");
  var count = window.innerWidth < 700 ? 18 : 38;
  for (var i = 0; i < count; i++) {
    var p = document.createElement("span");
    p.className = "petal";
    var size = 9 + Math.random() * 14;
    p.style.width = size + "px";
    p.style.height = size * 0.8 + "px";
    p.style.left = 20 + Math.random() * 95 + "vw";            // start on the right...
    p.style.setProperty("--drift", -(35 + Math.random() * 55) + "vw"); // ...drift to the left
    p.style.setProperty("--spin", 360 + Math.random() * 720 + "deg");
    p.style.animationDuration = 8 + Math.random() * 10 + "s";
    p.style.animationDelay = -Math.random() * 18 + "s";
    p.style.opacity = 0.55 + Math.random() * 0.4;
    box.appendChild(p);
  }
})();
