(() => {
  "use strict";

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !("IntersectionObserver" in window)) return;
  const targets = document.querySelectorAll(
    ".lp-capability-strip > div, .feature-card, .landing-cta, .lp-flowline"
  );
  if (!targets.length) return;

  const observer = new IntersectionObserver((entries, currentObserver) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("is-in-view");
      currentObserver.unobserve(entry.target);
    }
  }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });

  targets.forEach((target) => {
    target.classList.add("motion-reveal");
    observer.observe(target);
  });
})();
