import "./styles.css";
import { renderHome } from "./home";
import { renderRoom, type Page } from "./room";

const app = document.getElementById("app")!;
let page: Page | null = null;
let routeVersion = 0;

async function route(): Promise<void> {
  const version = ++routeVersion;
  page?.destroy();
  page = null;
  const match = location.pathname.match(/^\/r\/([A-Za-z0-9_-]+)\/?$/);
  // Navigation inside the app keeps the user's click as "activation", so the
  // room can start playback (with sound) without an extra join click.
  const activated = navigator.userActivation?.hasBeenActive ?? false;
  const next = match ? await renderRoom(app, match[1], activated) : await renderHome(app, navigate);
  if (version !== routeVersion) next.destroy();
  else page = next;
}

function navigate(path: string): void {
  history.pushState(null, "", path);
  void route();
}

document.addEventListener("click", (e) => {
  const link = (e.target as HTMLElement).closest<HTMLAnchorElement>("a[href^='/']");
  if (!link || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(link.getAttribute("href")!);
});
window.addEventListener("popstate", () => void route());
void route();
