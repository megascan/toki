import React from "react";
import ReactDOM from "react-dom/client";
// Bundled, not fetched: no third-party font CDN (offline + no tracking).
// Variable weight + optical size axes.
import "@fontsource-variable/inter/opsz.css";
import App from "./App";

// iOS Safari only applies :active styles once the page has a touchstart listener.
document.addEventListener("touchstart", () => {}, { passive: true });

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
