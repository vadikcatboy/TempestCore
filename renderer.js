const pageContent = {
  home: null,
  builds: ["Сборки", "Подборки билдов и варианты прокачки героев."],
  balagan: ["Балаган", "Инструменты и материалы для режима «Балаган»."],
  optimization: ["Оптимизация", "Настройки и пакеты для повышения производительности Dota 2."],
  items: ["Предметы", "Справочник предметов, их эффектов и ситуаций применения."],
  heroes: ["Персонажи", "Герои Dota 2, способности, роли и актуальная информация."]
};
const navItems = [...document.querySelectorAll(".nav-item")];
const homePage = document.getElementById("homePage");
const placeholderPage = document.getElementById("placeholderPage");
const placeholderTitle = document.getElementById("placeholderTitle");
const placeholderDescription = document.getElementById("placeholderDescription");

function openPage(page) {
  navItems.forEach(item => item.classList.toggle("active", item.dataset.page === page));
  if (page === "home") {
    homePage.classList.remove("hidden");
    placeholderPage.classList.add("hidden");
    return;
  }
  const details = pageContent[page] || ["Раздел", "Этот раздел будет добавлен позже."];
  placeholderTitle.textContent = details[0];
  placeholderDescription.textContent = details[1];
  homePage.classList.add("hidden");
  placeholderPage.classList.remove("hidden");
}
navItems.forEach(item => item.addEventListener("click", () => openPage(item.dataset.page)));
document.getElementById("settingsButton").addEventListener("click", () => {
  placeholderTitle.textContent = "Настройки";
  placeholderDescription.textContent = "Настройки приложения появятся здесь.";
  homePage.classList.add("hidden");
  placeholderPage.classList.remove("hidden");
  navItems.forEach(item => item.classList.remove("active"));
});
document.getElementById("startButton").addEventListener("click", () => {
  // Dota 2 launch integration will be connected later.
});
document.getElementById("versionText").textContent = window.tempestCore?.appVersion || "1.0.0";
