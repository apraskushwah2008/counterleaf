const byId = (id) => document.getElementById(id);
const notice = byId("notice"),
  credentials = byId("credentials"),
  dashboard = byId("dashboard"),
  logout = byId("logout");
async function api(path, data) {
  const r = await fetch(
    "/platform/" + path,
    data
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        }
      : {},
  );
  const value = await r.json();
  if (!r.ok) {
    if (r.status === 401) show(false);
    throw Error(value.error);
  }
  return value;
}
function show(on) {
  credentials.hidden = on;
  dashboard.hidden = logout.hidden = !on;
}
function handle(element, action) {
  const form = element.tagName === "FORM";
  element.addEventListener(form ? "submit" : "click", async (e) => {
    e.preventDefault();
    notice.textContent = "";
    const button = form ? element.querySelector("button") : element;
    button.disabled = true;
    try {
      await action(form ? Object.fromEntries(new FormData(element)) : null);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}
function node(parent, tag, text) {
  const child = document.createElement(tag);
  child.textContent = text;
  parent.append(child);
  return child;
}
async function refresh() {
  const rows = await api("restaurants");
  show(true);
  const list = byId("restaurants");
  list.replaceChildren();
  if (!rows.length) node(list, "p", "Add the first restaurant to begin.");
  for (const r of rows) {
    const path = "restaurants/" + r.slug,
      card = node(list, "article", "");
    node(card, "h2", r.name);
    node(
      card,
      "p",
      [
        r.slug,
        r.contact,
        r.zone,
        r.status,
        r.accounts + " accounts",
        r.owner ? "Admin configured" : "Setup pending",
      ]
        .filter(Boolean)
        .join(" · "),
    );
    const active = r.status === "active";
    const button = node(card, "button", active ? "Suspend" : "Reactivate");
    handle(button, async () => {
      if (!confirm(button.textContent + " " + r.name + "?")) return;
      await api(path + "/status", { active: !active });
      await refresh();
    });
    if (!active || r.owner) continue;
    if (r.invite)
      node(
        card,
        "p",
        (r.invite.delivery === "cli"
          ? "Terminal setup required. No email sent."
          : r.invite.delivery === "sent"
            ? "Invitation submitted to email provider."
            : "Delivery unconfirmed.") +
          " Expires " +
          new Date(r.invite.expires).toLocaleString(),
      );
    const form = node(card, "form", ""),
      label = node(form, "label", "First admin email"),
      input = node(label, "input", "");
    input.type = "email";
    input.name = "email";
    input.required = true;
    node(form, "button", r.invite ? "Replace invitation" : "Invite admin");
    handle(form, async (data) => {
      await api(path + "/invite", data);
      await refresh();
    });
  }
}
if (location.pathname === "/activate") {
  const [slug, code] = location.hash.slice(1).split("/");
  history.replaceState(null, "", "/activate");
  credentials.querySelector("h1").textContent = "Create admin account";
  credentials.querySelector("button").textContent = "Set password";
  credentials.elements.password.autocomplete = "new-password";
  credentials.hidden = false;
  handle(credentials, async (data) => {
    await api("accept", { ...data, slug, code });
    credentials.reset();
    credentials.hidden = true;
    notice.textContent =
      "Account created. Sign in at your restaurant’s staff page.";
  });
} else {
  handle(credentials, async (data) => {
    await api("login", data);
    credentials.reset();
    await refresh();
  });
  handle(logout, async () => {
    await api("logout", {});
    location.reload();
  });
  handle(byId("create"), async (data) => {
    await api("restaurants", data);
    byId("create").reset();
    byId("create").parentElement.open = false;
    await refresh();
  });
  refresh().catch(() => show(false));
}
