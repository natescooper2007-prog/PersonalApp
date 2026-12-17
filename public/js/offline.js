const retry = () => location.reload();
document.querySelector("[data-retry]").addEventListener("click", retry);
window.addEventListener("online", retry);
