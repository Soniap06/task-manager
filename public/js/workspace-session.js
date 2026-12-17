(function () {
    const loginPage = location.pathname === "/login";
    const logoutKey = "task-manager.logout.v1";
    let leaving = false;

    function concealWorkspace() {
        leaving = true;
        // Hide the workspace before browsers can save a snapshot for Back/Forward.
        document.body.hidden = true;
    }

    function redirectToLogin() {
        if (loginPage || leaving) return;
        concealWorkspace();
        location.replace("/login");
    }

    function signedOut() {
        try { localStorage.setItem(logoutKey, String(Date.now())); } catch { /* Выход не зависит от хранилища. */ }
        if (loginPage) location.reload();
        else redirectToLogin();
    }

    if (!loginPage) {
        window.addEventListener("pagehide", concealWorkspace);
        window.addEventListener("pageshow", (event) => {
            if (event.persisted) location.reload();
        });
        window.addEventListener("storage", (event) => {
            if (event.key === logoutKey && event.newValue) redirectToLogin();
        });
    }
    globalThis.WorkspaceSession = { redirectToLogin, signedOut };
})();
