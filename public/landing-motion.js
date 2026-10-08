(() => {
  "use strict";

  const page = document.querySelector(".landing-page");
  if (!page) return;

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
  const hero = document.querySelector(".lp-hero");
  const product = document.querySelector(".lp-product");
  const viewportMotion = Array.from(document.querySelectorAll(
    ".lp-evidence-visual, .lp-quant-preview, .lp-library-preview"
  ));

  function setupLazyRendering() {
    document.querySelectorAll(
      ".lp-context-section, .lp-flow-section, .lp-quant-section, .lp-evidence-section, .lp-library-section, .lp-record-section, .lp-faq-section"
    ).forEach((section) => section.classList.add("lp-lazy-section"));
  }

  setupLazyRendering();
  if (reducedMotion.matches) return;

  page.classList.add("lp-motion-enabled");

  document.querySelectorAll(".lp-hero-copy h1, .lp-hero-copy .hero-lead, .lp-product")
    .forEach((element, index) => {
      element.style.setProperty("--lp-enter-delay", `${index * 90}ms`);
      element.classList.add("lp-hero-enter");
    });

  const revealGroups = [
    [".lp-capability-strip > div", 55],
    [".lp-context-copy, .lp-context-points article", 75],
    [".lp-flow-section .section-heading, .lp-stage-card", 80],
    [".lp-quant-copy, .lp-quant-preview", 90],
    [".lp-evidence-visual, .lp-evidence-copy", 90],
    [".lp-library-copy, .lp-library-preview", 90],
    [".lp-record-section > *", 75],
    [".lp-faq-section .section-heading, .lp-faq-grid article", 75],
    [".lp-final-cta > *", 100]
  ];

  const revealTargets = [];
  for (const [selector, stagger] of revealGroups) {
    const elements = document.querySelectorAll(selector);
    elements.forEach((element, index) => {
      element.style.setProperty("--lp-reveal-delay", `${index * stagger}ms`);
      element.classList.add("lp-motion-reveal");
      revealTargets.push(element);
    });
  }

  if ("IntersectionObserver" in window) {
    const revealObserver = new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-in-view");
        observer.unobserve(entry.target);
      }
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
    revealTargets.forEach((element) => revealObserver.observe(element));

    if (hero) {
      const heroObserver = new IntersectionObserver(([entry]) => {
        hero.classList.toggle("is-visible", entry.isIntersecting);
      }, { threshold: 0.05 });
      heroObserver.observe(hero);
    }
  } else {
    revealTargets.forEach((element) => element.classList.add("is-in-view"));
    hero?.classList.add("is-visible");
  }

  if (product && finePointer.matches) {
    const layers = product.querySelectorAll(".lp-plan-pin, .lp-plan-label, .lp-motion-chip");
    let pointerFrame = 0;
    let pointerX = 0;
    let pointerY = 0;

    product.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "mouse") return;
      product.classList.add("is-pointer-active");
      const bounds = product.getBoundingClientRect();
      pointerX = (event.clientX - bounds.left) / bounds.width - 0.5;
      pointerY = (event.clientY - bounds.top) / bounds.height - 0.5;
      if (pointerFrame) return;
      pointerFrame = window.requestAnimationFrame(() => {
        pointerFrame = 0;
        product.style.setProperty("--lp-tilt-x", `${pointerY * -2.2}deg`);
        product.style.setProperty("--lp-tilt-y", `${pointerX * 2.8}deg`);
        layers.forEach((layer, index) => {
          const depth = 3 + (index % 3) * 2;
          layer.style.setProperty("--lp-pointer-x", `${pointerX * depth}px`);
          layer.style.setProperty("--lp-pointer-y", `${pointerY * depth}px`);
        });
      });
    }, { passive: true });

    product.addEventListener("pointerleave", () => {
      if (pointerFrame) window.cancelAnimationFrame(pointerFrame);
      pointerFrame = 0;
      product.classList.remove("is-pointer-active");
      product.style.setProperty("--lp-tilt-x", "0deg");
      product.style.setProperty("--lp-tilt-y", "0deg");
      layers.forEach((layer) => {
        layer.style.setProperty("--lp-pointer-x", "0px");
        layer.style.setProperty("--lp-pointer-y", "0px");
      });
    }, { passive: true });
  }

  if (viewportMotion.length) {
    let scrollFrame = 0;
    const updateScrollMotion = () => {
      scrollFrame = 0;
      const midpoint = window.innerHeight * 0.52;
      for (const element of viewportMotion) {
        const bounds = element.getBoundingClientRect();
        if (bounds.bottom < -80 || bounds.top > window.innerHeight + 80) continue;
        const distance = (bounds.top + bounds.height / 2 - midpoint) / window.innerHeight;
        const offset = Math.max(-9, Math.min(9, distance * -12));
        element.style.setProperty("--lp-scroll-offset", `${offset.toFixed(2)}px`);
      }
    };
    const requestScrollMotion = () => {
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(updateScrollMotion);
    };
    window.addEventListener("scroll", requestScrollMotion, { passive: true });
    window.addEventListener("resize", requestScrollMotion, { passive: true });
    requestScrollMotion();
  }
})();
