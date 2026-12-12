import { api } from "./api";
import { escapeHtml } from "./format";
import type { Page } from "./room";

const PASSWORD_KEY = "fw-room-password";

export async function renderHome(container: HTMLElement, navigate: (path: string) => void): Promise<Page> {
  let passwordRequired = false;
  try {
    passwordRequired = (await api.config()).password_required;
  } catch {
    /* the create call will report the problem */
  }
  const saved = localStorage.getItem(PASSWORD_KEY) ?? "";
  container.innerHTML = `
    <div class="home">
      <div class="home-card">
        <a class="logo" href="/">faraway<span>watch</span></a>
        <h1>Смотрите вместе, даже издалека</h1>
        <p class="muted">Создайте комнату, выберите фильм на своём компьютере и отправьте ссылку.
          Смотреть можно сразу: фильм загружается на сервер прямо во время просмотра,
          и перемотка работает в любое место.</p>
        <form class="home-form" data-ref="form">
          ${passwordRequired ? `<input class="text-input" data-ref="password" type="password" placeholder="Пароль сервера" value="${escapeHtml(saved)}" />` : ""}
          <button class="btn primary big" type="submit">Создать комнату</button>
        </form>
        <div class="notice is-error" data-ref="error"></div>
      </div>
    </div>`;

  const form = container.querySelector<HTMLFormElement>('[data-ref="form"]')!;
  const errorEl = container.querySelector<HTMLElement>('[data-ref="error"]')!;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const password = container.querySelector<HTMLInputElement>('[data-ref="password"]')?.value ?? "";
    errorEl.textContent = "";
    try {
      const { id } = await api.createRoom(password);
      if (password) localStorage.setItem(PASSWORD_KEY, password);
      navigate(`/r/${id}`);
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
    }
  });
  return { destroy() {} };
}
