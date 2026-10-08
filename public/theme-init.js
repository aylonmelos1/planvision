(() => {
  try {
    const saved = localStorage.getItem("planvision-theme");
    const systemPrefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = saved === "light" || saved === "dark"
      ? saved
      : systemPrefersDark ? "dark" : "light";
  } catch {
    document.documentElement.dataset.theme = "light";
  }
})();
