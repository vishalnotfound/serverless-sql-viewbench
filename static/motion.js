/* Viewbench - motion and window chrome: pane transitions, navigation links,
 * sidebar, theme, alerts and the drop overlay. No dependencies.
 *
 * Everything decelerates and nothing overshoots. */
window.Motion = (function () {
  "use strict";

  var root = document.documentElement;
  var calm = matchMedia("(prefers-reduced-motion: reduce)");
  var narrow = matchMedia("(max-width: 760px)");

  var $ = function (id) { return document.getElementById(id); };

  function reduced() { return calm.matches; }

  function store(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* private mode */ }
  }

  // ---------------------------------------------------------------- springs

  /* Calls update(p) every frame with p easing from 0 to 1 as a critically damped
   * spring. Returns a function that stops it, so a new gesture can take over. */
  function spring(options, update, done) {
    if (reduced()) { update(1); if (done) done(); return function () {}; }
    var omega = 2 * Math.PI / options.duration;
    var settle = options.duration * 1.5;
    var start = null, frame;
    function tick(now) {
      if (start === null) start = now;
      var t = (now - start) / 1000;
      if (t >= settle) { update(1); if (done) done(); return; }
      update(1 - (1 + omega * t) * Math.exp(-omega * t));
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return function () { cancelAnimationFrame(frame); };
  }

  function countUp(el, value, format) {
    if (reduced() || document.hidden) return;
    el.textContent = format(0);
    spring({ duration: 0.75 }, function (p) { el.textContent = format(Math.round(value * p)); });
  }

  function animate(el, frames, ms) {
    var easing = getComputedStyle(root).getPropertyValue("--ease").trim() || "ease-out";
    return el.animate(frames, { duration: ms, easing: easing });
  }

  // ---------------------------------------------------------------- panes

  function settlePane(pane) {
    pane.getAnimations().forEach(function (animation) { animation.cancel(); });
    pane.classList.remove("leaving");
  }

  /* Drilling into a table arrives from the right and going back from the left.
   * Sibling views (Tables / Diagram, Rows / Structure) just dissolve. */
  function swap(from, to, direction) {
    settlePane(from);
    settlePane(to);
    from.classList.remove("active");
    to.classList.add("active");
    if (reduced()) return;

    from.classList.add("leaving");
    var shift = direction * 28;
    var exit = animate(from, [
      { opacity: 1, transform: "none" },
      { opacity: 0, transform: "none" },
    ], 160);
    exit.onfinish = function () { from.classList.remove("leaving"); };

    animate(to, [
      { opacity: 0, transform: direction ? "translateX(" + shift + "px)" : "none" },
      { opacity: 1, transform: "none" },
    ], direction ? 520 : 380);
  }

  function fadeIn(el, ms) {
    if (!reduced()) animate(el, [{ opacity: 0.25 }, { opacity: 1 }], ms || 240);
  }

  function changeTitle(el, text) {
    if (el.textContent === text) return;
    el.textContent = text;
    if (reduced()) return;
    animate(el, [
      { opacity: 0, transform: "translateY(10px)" },
      { opacity: 1, transform: "none" },
    ], 560);
  }

  // Shrinks a list row away, then calls done. Timed, so it also ends in a hidden tab.
  function collapse(el, done) {
    if (!el || reduced()) { done(); return; }
    el.style.overflow = "hidden";
    var animation = animate(el, [
      { height: el.offsetHeight + "px", opacity: 1 },
      { height: "0px", paddingTop: "0px", paddingBottom: "0px", marginBottom: "0px", opacity: 0 },
    ], 260);
    animation.effect.updateTiming({ fill: "forwards" });
    setTimeout(done, 240);
  }

  // ---------------------------------------------------------------- navigation links

  // The mark sits under the current link and slides when it changes.
  function segment(links) {
    var active = links.querySelector(".tab.active");
    if (!active || !active.offsetWidth) return;
    links.style.setProperty("--x", active.offsetLeft + "px");
    links.style.setProperty("--w", active.offsetWidth + "px");
    // It only starts to slide once it has a first position.
    if (!links.classList.contains("ready")) {
      requestAnimationFrame(function () { links.classList.add("ready"); });
    }
  }

  // One grey plate follows the pointer from link to link.
  function bindGlide(links) {
    links.addEventListener("pointerover", function (event) {
      var tab = event.target.closest(".tab");
      if (!tab || tab.disabled || event.pointerType !== "mouse") return;
      var entering = !links.classList.contains("hovering");
      if (entering) links.classList.add("jump");
      links.style.setProperty("--hx", tab.offsetLeft + "px");
      links.style.setProperty("--hw", tab.offsetWidth + "px");
      if (entering) { links.offsetWidth; links.classList.remove("jump"); }
      links.classList.add("hovering");
    });
    links.addEventListener("pointerleave", function () { links.classList.remove("hovering"); });
  }

  function select(links, button) {
    Array.prototype.forEach.call(links.querySelectorAll(".tab"), function (tab) {
      tab.classList.toggle("active", tab === button);
      tab.setAttribute("aria-pressed", tab === button ? "true" : "false");
    });
    segment(links);
  }

  // ---------------------------------------------------------------- alert

  function confirm(options) {
    var dialog = $("alert");
    $("alert-title").textContent = options.title;
    $("alert-text").textContent = options.message;
    $("alert-ok").textContent = options.action;
    dialog.returnValue = "cancel";
    dialog.showModal();
    return new Promise(function (resolve) {
      dialog.addEventListener("close", function () {
        resolve(dialog.returnValue === "ok");
      }, { once: true });
    });
  }

  // ---------------------------------------------------------------- sidebar

  function setSidebar(open) {
    root.classList.toggle("side-closed", !open);
    $("sidebar").inert = !open;
    $("side-toggle").setAttribute("aria-expanded", open ? "true" : "false");
    if (!narrow.matches) store("viewbench-sidebar", open ? "open" : "closed");
  }

  // On a narrow window the sidebar is a drawer, so picking a file puts it away.
  function dismissSidebar() { if (narrow.matches) setSidebar(false); }

  // ---------------------------------------------------------------- theme

  function paintTheme() {
    var night = root.classList.contains("night");
    var button = $("night-toggle");
    button.title = night ? "Switch to light" : "Switch to dark";
    button.setAttribute("aria-label", button.title);
    document.querySelector('meta[name="theme-color"]').content = night ? "#0f1012" : "#ffffff";
  }

  function setTheme(night) {
    function apply() { root.classList.toggle("night", night); paintTheme(); }
    if (document.startViewTransition && !reduced()) document.startViewTransition(apply);
    else apply();
  }

  // ---------------------------------------------------------------- setup

  function bind() {
    $("side-toggle").addEventListener("click", function () {
      setSidebar(root.classList.contains("side-closed"));
    });
    $("side-scrim").addEventListener("click", function () { setSidebar(false); });
    $("sidebar").inert = root.classList.contains("side-closed");
    narrow.addEventListener("change", function (event) {
      var saved = null;
      try { saved = localStorage.getItem("viewbench-sidebar"); } catch (e) { /* private mode */ }
      var open = !event.matches && saved !== "closed";
      root.classList.toggle("side-closed", !open);
      $("sidebar").inert = !open;
    });

    paintTheme();
    $("night-toggle").addEventListener("click", function () {
      var night = !root.classList.contains("night");
      store("viewbench-night", night ? "1" : "0");
      setTheme(night);
    });
    // Follow the system until the user picks a side.
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function (event) {
      var saved = null;
      try { saved = localStorage.getItem("viewbench-night"); } catch (e) { /* private mode */ }
      if (saved === null) setTheme(event.matches);
    });

    var sizes = new ResizeObserver(function (entries) {
      entries.forEach(function (entry) { segment(entry.target); });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".links"), function (links) {
      sizes.observe(links);
      bindGlide(links);
    });

    // A hairline appears under the headline only once content scrolls beneath it.
    $("content").addEventListener("scroll", function (event) {
      var pane = event.target.closest && event.target.closest(".pane");
      if (pane) pane.classList.toggle("scrolled", event.target.scrollTop > 2);
    }, true);

    var veil = $("veil");
    function carriesFile(event) {
      return event.dataTransfer && Array.prototype.indexOf.call(event.dataTransfer.types, "Files") !== -1;
    }
    window.addEventListener("dragenter", function (event) {
      if (carriesFile(event)) veil.classList.add("on");
    });
    window.addEventListener("dragleave", function (event) {
      if (!event.relatedTarget) veil.classList.remove("on");
    });
    window.addEventListener("drop", function () { veil.classList.remove("on"); });
  }

  bind();

  return {
    reduced: reduced,
    spring: spring,
    swap: swap,
    fadeIn: fadeIn,
    countUp: countUp,
    changeTitle: changeTitle,
    collapse: collapse,
    select: select,
    confirm: confirm,
    dismissSidebar: dismissSidebar,
  };
})();
