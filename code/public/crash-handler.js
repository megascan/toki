// Last resort, before the bundle loads: if Toki crashes or its script
// never arrives (flaky network to the server), say so instead of a blank page.
(function () {
  function show(message) {
    var root = document.getElementById("root");
    if (!root || root.childElementCount || document.getElementById("toki-crash")) return;
    var box = document.createElement("div");
    box.id = "toki-crash";
    box.setAttribute("role", "alert");
    box.style.cssText =
      "position:fixed;inset:0;display:flex;flex-direction:column;justify-content:center;gap:12px;padding:24px;background:#111016;color:#f4f1f5;font:15px/1.5 system-ui,sans-serif";
    var title = document.createElement("strong");
    title.textContent = "Toki couldn't start";
    title.style.fontSize = "20px";
    var detail = document.createElement("code");
    detail.textContent = message;
    detail.style.cssText = "color:#e95c73;font-size:12px;white-space:pre-wrap;word-break:break-word";
    var reload = document.createElement("button");
    reload.textContent = "Reload";
    reload.style.cssText =
      "align-self:flex-start;padding:8px 16px;border:0;border-radius:8px;background:#f84982;color:#1a0710;font:inherit;font-weight:600";
    reload.onclick = function () {
      location.reload();
    };
    box.append(title, detail, reload);
    document.body.appendChild(box);
  }
  window.addEventListener(
    "error",
    function (e) {
      var t = e.target;
      if (t && t !== window && (t.src || t.href)) {
        if (t.tagName === "SCRIPT") show("Couldn't load " + (t.src || t.href) + ". Check the connection to your computer.");
        return;
      }
      // React unmounts the whole tree on an uncaught render error; check once it has.
      var msg = (e.error && e.error.message) || e.message || "Unknown error";
      setTimeout(function () {
        show(msg);
      }, 0);
    },
    true,
  );
})();
