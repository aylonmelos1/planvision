(() => {
  "use strict";

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  document.querySelectorAll(".lp-hero-copy h1, .lp-hero-copy .hero-lead")
    .forEach((element) => element.classList.add("lp-hero-enter"));

  if (!("IntersectionObserver" in window)) return;

  const cards = document.querySelectorAll(".lp-stage-grid > .lp-stage-card");
  if (!cards.length) return;

  const observer = new IntersectionObserver((entries, currentObserver) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("is-in-view");
      currentObserver.unobserve(entry.target);
    }
  }, { rootMargin: "0px 0px -8% 0px", threshold: 0.12 });

  cards.forEach((card, index) => {
    card.style.setProperty("--lp-reveal-delay", `${index * 80}ms`);
    card.classList.add("lp-motion-reveal");
    observer.observe(card);
  });
})();
